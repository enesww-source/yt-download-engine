/**
 * Ucretsiz Render/Railway/HF Spaces icin indirme motoru.
 * yt-dlp + ffmpeg + PO token provider ayni IP'de calisir.
 *
 * GET /download?id=VIDEO_ID&itag=ITAG&title=...&token=...   (video)
 * GET /download?id=VIDEO_ID&mode=audio&title=...&token=...  (mp3)
 * GET /ping
 * GET /envcheck?key=SECRET
 *
 * Guvenlik: tum indirmeler kisa omurlu HMAC token ister (PREMIUM_SECRET),
 * IP basina hiz limiti + eszamanli is kuyrugu vardir.
 */
const http = require('http');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

// Hangi surumun calistigini logdan tek bakista anlamak icin.
try {
  console.log(`yt-engine v2 starting (server.js bytes=${fs.statSync(__filename).size})`);
} catch (_) {
  console.log('yt-engine v2 starting');
}
process.on('uncaughtException', (e) => console.error('UNCAUGHT', e && e.stack || e));
process.on('unhandledRejection', (e) => console.error('UNHANDLED', e && e.stack || e));

const PORT = process.env.PORT || 10000;
const SECRET = process.env.PREMIUM_SECRET || '';
const TMP = os.tmpdir();

// Ayni anda kac yt-dlp calissin? Render free 512 MB RAM icin 2 guvenli ust sinir.
const MAX_CONCURRENT = Math.max(1, Number(process.env.MAX_CONCURRENT || 2));
const QUEUE_LIMIT = Math.max(1, Number(process.env.QUEUE_LIMIT || 8));
const QUEUE_TIMEOUT = Number(process.env.QUEUE_TIMEOUT || 60000);
const JOB_TIMEOUT = Number(process.env.JOB_TIMEOUT || 900000); // 15 dk
const RATE_WINDOW = 10 * 60 * 1000;
const RATE_MAX = Math.max(5, Number(process.env.RATE_MAX || 40));

// Render dashboard'da YT_COOKIES secret olarak eklenirse yt-dlp girisli oturumu kullanir.
const COOKIE_FILE = path.join('/app', 'cookies.txt');
try {
  if (process.env.YT_COOKIES) {
    fs.writeFileSync(COOKIE_FILE, process.env.YT_COOKIES.replace(/\\n/g, '\n'), { mode: 0o600 });
  }
} catch (e) {
  console.error('cookies yazilamadi:', e.message);
}

/* ------------------------------- yardimcilar ------------------------------ */

function httpError(status, message, retryAfter) {
  const err = new Error(message);
  err.status = status;
  if (retryAfter) err.retryAfter = retryAfter;
  return err;
}

function validToken(id, itag, token) {
  if (!SECRET) return false;
  const parts = String(token || '').split('.');
  if (parts.length !== 2) return false;
  const exp = Number(parts[0]);
  if (!exp || exp < Math.floor(Date.now() / 1000)) return false;
  const msg = `${id}|${itag}|${parts[0]}`;
  const sig = crypto.createHmac('sha256', SECRET).update(msg).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(parts[1]);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Basliklar arasina satir enjeksiyonu ve dosya adi bozulmasini engeller. */
function safeName(name) {
  return String(name || 'video')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[\\/:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80) || 'video';
}

function clientIp(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || (req.socket && req.socket.remoteAddress) || 'unknown';
}

/* ------------------------------ hiz limiti ------------------------------- */

const hits = new Map(); // ip -> { n, reset }
setInterval(() => {
  const now = Date.now();
  for (const [ip, v] of hits) if (v.reset < now) hits.delete(ip);
}, 60000).unref();

function rateLimit(ip) {
  const now = Date.now();
  let v = hits.get(ip);
  if (!v || v.reset < now) {
    v = { n: 0, reset: now + RATE_WINDOW };
    hits.set(ip, v);
  }
  v.n++;
  if (v.n > RATE_MAX) {
    throw httpError(429, 'Cok fazla istek. Biraz sonra tekrar dene.', Math.ceil((v.reset - now) / 1000));
  }
}

/* --------------------------- eszamanli is kuyrugu ------------------------- */

let active = 0;
const queue = [];

function acquire() {
  return new Promise((resolve, reject) => {
    if (active < MAX_CONCURRENT) {
      active++;
      return resolve();
    }
    if (queue.length >= QUEUE_LIMIT) {
      return reject(httpError(429, 'Sunucu su an dolu. Birkac saniye sonra tekrar dene.', 15));
    }
    const entry = { resolve, reject, timer: null };
    entry.timer = setTimeout(() => {
      const i = queue.indexOf(entry);
      if (i >= 0) queue.splice(i, 1);
      reject(httpError(503, 'Sira zaman asimina ugradi. Tekrar dene.', 10));
    }, QUEUE_TIMEOUT);
    queue.push(entry);
  });
}

function release() {
  active = Math.max(0, active - 1);
  const next = queue.shift();
  if (next) {
    clearTimeout(next.timer);
    next.resolve();
  }
}

/* --------------------------------- yt-dlp -------------------------------- */

function runYtDlp(args) {
  return new Promise((resolve, reject) => {
    const p = spawn('yt-dlp', args, { env: { ...process.env } });
    let err = '';
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { p.kill('SIGKILL'); } catch (_) {}
      reject(httpError(504, 'Islem cok uzun surdu ve durduruldu. Daha kisa bir video veya daha dusuk kalite dene.'));
    }, JOB_TIMEOUT);

    p.stderr.on('data', (d) => { if (err.length < 20000) err += d.toString(); });
    p.stdout.on('data', () => {});
    p.on('error', (e) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(httpError(500, 'yt-dlp baslatilamadi: ' + e.message));
    });
    p.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (code === 0) return resolve();
      console.error('yt-dlp exit', code, err.slice(-1500));
      reject(httpError(502, friendlyYtDlpError(err) || `yt-dlp ${code}`));
    });
  });
}

function friendlyYtDlpError(raw) {
  const s = String(raw || '');
  if (/Sign in to confirm|not a bot|cookies/i.test(s)) {
    return 'YouTube bu istegi dogrulayamadi (oturum cerezi suresi dolmus olabilir).';
  }
  if (/429|Too Many Requests/i.test(s)) {
    return 'YouTube hiz siniri uyguladi. Birkac dakika sonra tekrar dene.';
  }
  if (/Private video|Video unavailable|not available|removed/i.test(s)) {
    return 'Video ozel, kaldirilmis veya bu ulkede kullanilamiyor.';
  }
  if (/ffmpeg|audio conversion|Postprocessing/i.test(s)) {
    return 'Ses donusturme basarisiz oldu. Video olarak indirmeyi dene.';
  }
  if (/Requested format is not available/i.test(s)) {
    return 'Bu kalite bu video icin mevcut degil. Baska bir kalite sec.';
  }
  return '';
}

/* --------------------------------- sunucu -------------------------------- */

function cors(res, status = 200, headers = {}) {
  res.writeHead(status, {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers': 'Content-Disposition, Content-Length',
    'Cache-Control': 'no-store',
    ...headers,
  });
}

function cleanup(prefix) {
  try {
    const base = path.basename(prefix);
    fs.readdirSync(TMP)
      .filter((f) => f.startsWith(base))
      .forEach((f) => { try { fs.unlinkSync(path.join(TMP, f)); } catch (_) {} });
  } catch (_) {}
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
    return res.end(JSON.stringify({
      ok: true,
      uptime: process.uptime(),
      secret: !!SECRET,
      cookie: fs.existsSync(COOKIE_FILE),
      active,
      queued: queue.length,
    }));
  }

  // Tani ucu: sadece SECRET ile acilir, aksi halde 404 (varligini sizdirmayiz).
  if (u.pathname === '/envcheck') {
    if (!SECRET || u.searchParams.get('key') !== SECRET) {
      cors(res, 404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Not found' }));
    }
    let lines = 0;
    try { lines = fs.readFileSync(COOKIE_FILE, 'utf8').split('\n').filter(Boolean).length; } catch (_) {}
    cors(res, 200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      ok: true,
      envSet: !!process.env.YT_COOKIES,
      envLen: (process.env.YT_COOKIES || '').length,
      cookieFile: fs.existsSync(COOKIE_FILE),
      cookieLines: lines,
      active,
      queued: queue.length,
    }));
  }

  if (u.pathname !== '/download') {
    cors(res, 404, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Not found' }));
  }

  const ip = clientIp(req);
  try {
    rateLimit(ip);
  } catch (e) {
    cors(res, e.status || 429, { 'Content-Type': 'application/json', 'Retry-After': String(e.retryAfter || 30) });
    return res.end(JSON.stringify({ error: e.message }));
  }

  const id = (u.searchParams.get('id') || '').trim();
  const mode = u.searchParams.get('mode') === 'audio' ? 'audio' : 'video';
  const itagRaw = Number(u.searchParams.get('itag') || 0);
  const itag = mode === 'audio' ? -1 : itagRaw;
  const title = safeName(u.searchParams.get('title') || (mode === 'audio' ? 'ses' : 'video'));
  const debug = u.searchParams.get('debug') === '1' && !!SECRET && u.searchParams.get('debugkey') === SECRET;

  if (!/^[A-Za-z0-9_-]{11}$/.test(id) || (mode === 'video' && !itagRaw)) {
    cors(res, 400, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Gecersiz istek.' }));
  }
  if (!SECRET) {
    cors(res, 500, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Sunucu yapilandirmasi eksik.' }));
  }
  if (!validToken(id, itag, u.searchParams.get('token'))) {
    cors(res, 403, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'Indirme izni gecersiz veya suresi dolmus.' }));
  }
  const prefix = path.join(TMP, `ytv_${id}_${itag}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`);
  let slot = false;
  try {
    await acquire();
    slot = true;

    const args = ['--no-playlist', '--no-color', '--socket-timeout', '20', '--retries', '3'];
    if (!fs.existsSync(COOKIE_FILE)) {
      // Cerez yoksa POT gerekir; cerez varsa girisli oturum yeterli.
      args.push('--extractor-args', `youtubepot-bgutilhttp:base_url=${process.env.POT_URL || 'http://127.0.0.1:4416'}`);
    }
    args.push('--no-check-certificates', '--remote-components', 'ejs:github');
    if (fs.existsSync(COOKIE_FILE)) args.push('--cookies', COOKIE_FILE);
    if (debug) args.push('--verbose');

    if (mode === 'audio') {
      args.push(
        '-f', 'bestaudio/best',
        '--extract-audio',
        '--audio-format', 'mp3',
        '--audio-quality', '0',
      );
    } else {
      args.push('-f', String(itag), '--concurrent-fragments', '4');
    }
    args.push('-o', `${prefix}.%(ext)s`, `https://www.youtube.com/watch?v=${id}`);

    await runYtDlp(args);

    const files = fs.readdirSync(TMP).filter((f) => f.startsWith(path.basename(prefix) + '.'));
    if (!files.length) throw httpError(502, 'Dosya olusturulamadi.');
    const file = path.join(TMP, files
      .sort((a, b) => fs.statSync(path.join(TMP, b)).size - fs.statSync(path.join(TMP, a)).size)[0]);
    const ext = (path.extname(file).slice(1) || (mode === 'audio' ? 'mp3' : 'mp4')).toLowerCase();
    const size = fs.statSync(file).size;
    if (!size) throw httpError(502, 'Dosya bos olustu.');

    const asciiName = title.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '') || 'video';
    const utfName = encodeURIComponent(title).replace(/['()]/g, escape);
    const contentType = mode === 'audio'
      ? 'audio/mpeg'
      : (ext === 'm4a' ? 'audio/mp4' : ext === 'webm' ? 'video/webm' : 'video/mp4');

    cors(res, 200, {
      'Content-Type': contentType,
      'Content-Length': size,
      'Content-Disposition': `attachment; filename="${asciiName}.${ext}"; filename*=UTF-8''${utfName}.${ext}`,
    });

    const stream = fs.createReadStream(file);
    stream.on('error', () => { try { res.destroy(); } catch (_) {} });
    stream.pipe(res);
    res.on('close', () => {
      try { stream.destroy(); } catch (_) {}
      cleanup(prefix);
    });
  } catch (e) {
    if (res.headersSent) {
      try { res.destroy(); } catch (_) {}
    } else {
      cors(res, e.status || 502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: String(e.message || e).slice(0, debug ? 8000 : 300) }));
    }
    cleanup(prefix);
  } finally {
    if (slot) release();
  }
});

server.listen(PORT, '0.0.0.0', () => console.log('download engine v2 ready on ' + PORT));
