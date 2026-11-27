/**
 * Ucretsiz Render/Railway/HF Spaces için indirme motoru.
 * yt-dlp + ffmpeg + PO token provider aynı IP'de çalışır: 403 olmaz.
 *
 * GET /download?id=VIDEO_ID&itag=ITAG&title=...&token=...
 * GET /ping
 */
const http = require('http');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 10000;
const SECRET = process.env.PREMIUM_SECRET || '';
const TMP = os_tmp();
const PREMIUM = new Set([137, 248, 299, 303, 399, 400, 401, 402, 407, 408]);

// Render dashboard'da YT_COOKIES secret olarak eklenirse yt-dlp girişli oturumu kullanır.
const COOKIE_FILE = path.join('/app', 'cookies.txt');
try {
  if (process.env.YT_COOKIES) {
    fs.writeFileSync(COOKIE_FILE, process.env.YT_COOKIES.replace(/\\n/g, '\n'), { mode: 0o600 });
  }
} catch (e) {
  console.error('cookies yazilamadi:', e.message);
}

function os_tmp() {
  try { return require('os').tmpdir(); } catch (_) { return '/tmp'; }
}

function validToken(id, itag, token) {
  if (!SECRET) return true;
  const parts = String(token || '').split('.');
  if (parts.length !== 2) return false;
  const exp = Number(parts[0]);
  if (!exp || exp < Math.floor(Date.now() / 1000)) return false;
  const msg = `${id}|${itag}|${parts[0]}`;
  const sig = crypto.createHmac('sha256', SECRET).update(msg).digest('base64url');
  return sig === parts[1];
}

function runYtDlp(args) {
  return new Promise((resolve, reject) => {
    const p = spawn('yt-dlp', args, { env: { ...process.env } });
    let err = '';
    p.stderr.on('data', (d) => { err += d.toString(); });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(err.slice(-600) || `yt-dlp ${code}`))));
  });
}

function cors(res, status = 200, headers = {}) {
  res.writeHead(status, {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers': 'Content-Disposition, Content-Length',
    'Cache-Control': 'no-store',
    ...headers,
  });
}

function safeName(name) {
  return String(name || 'video').replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 80) || 'video';
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (req.method === 'OPTIONS') {
    cors(res, 204, {
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Range',
    });
    return res.end();
  }
  if (u.pathname === '/ping') {
    cors(res, 200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, uptime: process.uptime() }));
  }
  if (u.pathname === '/envcheck') {
    cors(res, 200, { 'Content-Type': 'application/json' });
    let lines = 0;
    try { lines = fs.readFileSync(COOKIE_FILE, 'utf8').split('\n').filter(Boolean).length; } catch (_) {}
    return res.end(JSON.stringify({
      ok: true,
      envSet: !!process.env.YT_COOKIES,
      envLen: (process.env.YT_COOKIES || '').length,
      cookieFile: fs.existsSync(COOKIE_FILE),
      cookieLines: lines,
    }));
  }
  if (u.pathname !== '/download') {
    cors(res, 404, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Not found' }));
  }

  const id = (u.searchParams.get('id') || '').trim();
  const itag = Number(u.searchParams.get('itag') || 0);
  const title = safeName(u.searchParams.get('title') || 'video');
  const height = Number(u.searchParams.get('height') || 0);
  const debug = u.searchParams.get('debug') === '1';
  if (!/^[A-Za-z0-9_-]{11}$/.test(id) || !itag) {
    cors(res, 400, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Gecersiz istek.' }));
  }
  if ((PREMIUM.has(itag) || height >= 1080) && !validToken(id, itag, u.searchParams.get('token'))) {
    cors(res, 403, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: '1080p icin uyelik gerekir.' }));
  }

  const prefix = path.join(TMP, `ytv_${id}_${itag}_${Date.now()}`);
  try {
    const args = ['--no-playlist'];
    if (!fs.existsSync(COOKIE_FILE)) {
      // Çerez yoksa POT gerekir; çerez varsa girişli oturum yeterli.
      args.push('--extractor-args', `youtubepot-bgutilhttp:base_url=${process.env.POT_URL || 'http://127.0.0.1:4416'}`);
    }
    args.push('--no-check-certificates', '--remote-components', 'ejs:github');
    if (fs.existsSync(COOKIE_FILE)) args.push('--cookies', COOKIE_FILE);
    if (debug) args.push('--verbose');
    args.push('-f', String(itag), '-o', `${prefix}.%(ext)s`, `https://www.youtube.com/watch?v=${id}`);
    await runYtDlp(args);
    const files = fs.readdirSync(TMP).filter((f) => f.startsWith(path.basename(prefix) + '.'));
    if (!files.length) throw new Error('Dosya olusturulamadi.');
    const file = path.join(TMP, files.sort((a, b) => fs.statSync(path.join(TMP, b)).size - fs.statSync(path.join(TMP, a)).size)[0]);
    const ext = path.extname(file).slice(1) || 'mp4';
    const size = fs.statSync(file).size;
    const stream = fs.createReadStream(file);
    cors(res, 200, {
      'Content-Type': ext === 'm4a' || ext === 'webm' ? `audio/${ext}` : 'video/mp4',
      'Content-Length': size,
      'Content-Disposition': `attachment; filename="${title}.${ext}"`,
    });
    stream.pipe(res);
    res.on('close', () => { try { fs.unlinkSync(file); } catch (_) {} });
  } catch (e) {
    cors(res, 502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: String((e && e.message) || e).slice(0, debug ? 8000 : 300) }));
    try { fs.readdirSync(TMP).filter((f) => f.startsWith(path.basename(prefix))).forEach((f) => fs.unlinkSync(path.join(TMP, f))); } catch (_) {}
  }
});

server.listen(PORT, '0.0.0.0', () => console.log('download engine ready on ' + PORT));
