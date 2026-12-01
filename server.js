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
  console.log(`yt-engine v20 starting (server.js bytes=${fs.statSync(__filename).size})`);
} catch (_) {
  console.log('yt-engine v20 starting');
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

/**
 * Invidious (chocolatemoo53) akış adresini gerçek googlevideo adresine çevirir.
 * Invidious URL'sinde hedef sunucu `host=` parametresinde gelir; Worker yalnızca
 * *.googlevideo.com adreslerini kabul ettiği için bu dönüşüm olmadan medya
 * alınamıyor ve /compat 502 ("Medya alinamadi ERR/400/ERR") döndürüyordu.
 */
function normalizeMediaUrl(raw) {
  try {
    const s = String(raw || '');
    if (!s) return s;
    const x = new URL(s);
    if (x.protocol === 'https:' && /^(?:[\w-]+\.)?chocolatemoo53\.com$/.test(x.hostname)) {
      const host = String(x.searchParams.get('host') || '');
      if (/^[A-Za-z0-9.-]+\.googlevideo\.com$/.test(host)) {
        const out = new URL('https://' + host + (x.pathname || '/videoplayback'));
        x.searchParams.forEach((value, key) => {
          if (!['host', 'issuer', 'local', 'region'].includes(key)) out.searchParams.set(key, value);
        });
        return out.toString();
      }
    }
  } catch (_) {}
  return String(raw || '');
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
      console.error('yt-dlp exit', code, err.slice(-2000));
      const e = httpError(502, friendlyYtDlpError(err) || `yt-dlp ${code}`);
      e.raw = err.slice(-6000);
      reject(e);
    });
  });
}

function friendlyYtDlpError(raw) {
  const s = String(raw || '');
  // En spesifik hatalar once; "cookies" uyarisi tek basina bot hatasi degildir.
  if (/Requested format is not available|No video formats found|no suitable format/i.test(s)) {
    return 'Bu kalite bu video icin mevcut degil. Baska bir kalite sec.';
  }
  if (/Sign in to confirm|not a bot|LOGIN_REQUIRED|dogrulayamad/i.test(s)) {
    return 'YouTube bu istegi dogrulayamadi. Birkac dakika sonra tekrar dene.';
  }
  if (/Private video|Video unavailable|not available in your country|has been removed/i.test(s)) {
    return 'Video ozel, kaldirilmis veya bu ulkede kullanilamiyor.';
  }
  if (/HTTP Error 429|Too Many Requests/i.test(s)) {
    return 'YouTube hiz siniri uyguladi. Birkac dakika sonra tekrar dene.';
  }
  if (/ffmpeg|Postprocessing|audio conversion/i.test(s)) {
    return 'Ses donusturme basarisiz oldu. Video olarak indirmeyi dene.';
  }
  if (/Unable to download|HTTP Error 403|fragment/i.test(s)) {
    return 'YouTube akisi reddetti. Birkac dakika sonra tekrar dene.';
  }
  return '';
}

/* --------------------------------- sunucu -------------------------------- */

function cors(res, status = 200, headers = {}) {
  res.writeHead(status, {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers': 'Content-Disposition, Content-Length, X-Engine-Method',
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

/**
 * Medya dosyasını önce Cloudflare üzerinden paralel Range istekleriyle çeker.
 * İlk 1 baytlık istek gerçek boyutu verir; 4+ MB'lık parçalar aynı anda alınır.
 * Herhangi bir sorunda tek bağlantılı eski yola (doğrudan/worker/Invidious) düşer.
 */
async function fetchMediaFast(remote, file, fileItag, id, workerBase) {
  remote = normalizeMediaUrl(remote);
  if (workerBase) {
    try {
      const base = workerBase.replace(/\/+$/, '');
      const probeUrl = new URL(base + '/streamurl');
      probeUrl.searchParams.set('url', remote);
      const probe = await fetch(probeUrl.toString(), {
        headers: { 'User-Agent': 'Mozilla/5.0', Range: 'bytes=0-0' }
      });
      try { if (probe.body) await probe.body.cancel(); } catch (_) {}
      const cr = probe.headers.get('content-range') || '';
      const m = /\/(\d+)\s*$/.exec(cr);
      const total = m ? parseInt(m[1], 10) : 0;
      if ((probe.ok || probe.status === 206) && total > 1024 * 1024) {
        // Cloudflare/YouTube 4 MB+ aralıkları 502 ile reddediyor; 2 MB parça
        // ve en fazla 4 eşzamanlı istek en hızlı güvenli kombinasyon.
        const span = 2 * 1024 * 1024;
        const parts = Math.ceil(total / span);
        const fh = await fs.promises.open(file, 'w');
        try {
          let next = 0;
          await Promise.all(Array.from({ length: Math.min(4, parts) }, async () => {
            while (true) {
              const i = next++;
              if (i >= parts) return;
              const start = i * span;
              const end = Math.min(total - 1, start + span - 1);
              const ru = new URL(base + '/streamurl');
              ru.searchParams.set('url', remote);
              const r = await fetch(ru.toString(), {
                headers: { 'User-Agent': 'Mozilla/5.0', Range: `bytes=${start}-${end}` }
              });
              if (r.status !== 206 && r.status !== 200) throw new Error('range ' + r.status);
              const buf = Buffer.from(await r.arrayBuffer());
              if (!buf.length) throw new Error('empty range');
              await fh.write(buf, 0, buf.length, start);
            }
          }));
        } finally {
          await fh.close();
        }
        if (fs.statSync(file).size >= total - 64) return;
        throw new Error('range size mismatch');
      }
    } catch (e) {
      console.error('parallel range failed:', e.message);
      try { fs.unlinkSync(file); } catch (_) {}
    }
  }
  const { pipeline } = require('stream/promises');
  const { Readable } = require('stream');
  // Cloudflare Worker, Googlevideo akışını kendi IP'sinden aldığı için en
  // güvenilir aday. Doğrudan istek Render IP'sine bağlı olduğundan bazen
  // hiç yanıt vermeden asılı kalıyor; 20 sn zaman aşımı şart.
  const candidates = [
    'https://yt-media-proxy.sms-onay.workers.dev/streamurl?url=' + encodeURIComponent(remote),
    remote,
    `https://yt.chocolatemoo53.com/latest_version?id=${encodeURIComponent(id)}&itag=${Number(fileItag)}`,
  ];
  let r = null;
  const codes = [];
  for (const target of candidates) {
    try {
      const candidate = await fetch(target, {
        headers: { 'User-Agent': 'Mozilla/5.0', Range: 'bytes=0-' },
        signal: AbortSignal.timeout(20000),
      });
      codes.push(String(candidate.status));
      if (candidate.ok && candidate.body) { r = candidate; break; }
    } catch (e) {
      codes.push('ERR');
    }
  }
  if (!r || !r.body) throw httpError(502, 'Medya alinamadi (' + codes.join('/') + ').');
  await pipeline(Readable.fromWeb(r.body), fs.createWriteStream(file));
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
      version: 20,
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

  // TarayÄ±cÄ± medyayÄ± kendi aÄŸÄ±ndan indirip buraya POST eder; ffmpeg uyumlu MP4 Ã¼retir.
  if (u.pathname === '/compatupload' && req.method === 'POST') {
    const ip = clientIp(req);
    try {
      rateLimit(ip);
    } catch (e) {
      cors(res, e.status || 429, { 'Content-Type': 'application/json', 'Retry-After': String(e.retryAfter || 30) });
      return res.end(JSON.stringify({ error: e.message }));
    }
    const id = (u.searchParams.get('id') || '').trim();
    const itag = Number(u.searchParams.get('itag') || 0);
    const kind = u.searchParams.get('kind') === 'audio' ? 'audio' : 'video';
    const mp3Mode = u.searchParams.get('mode') === 'mp3';
    const job = (u.searchParams.get('job') || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
    const token = u.searchParams.get('token') || '';
    const title = safeName(u.searchParams.get('title') || 'video');
    if (!/^[A-Za-z0-9_-]{11}$/.test(id) || !itag || !job || !validToken(id, itag, token)) {
      cors(res, 400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Gecersiz istek.' }));
    }
    const prefix = path.join(TMP, `upl_${job}_${id}`);
    const inFile = prefix + '.' + kind + '.bin';
    let slot = false;
    try {
      const { pipeline } = require('stream/promises');
      await pipeline(req, fs.createWriteStream(inFile));
      if (kind === 'video') {
        cors(res, 200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true }));
      }
      await acquire();
      slot = true;
      const outFile = prefix + (mp3Mode ? '.mp3' : '.mp4');
      const runFfmpeg = (ffmpegArgs) => new Promise((resolve, reject) => {
        const p = spawn('ffmpeg', ffmpegArgs);
        let err = '';
        p.stderr.on('data', (d) => { if (err.length < 8000) err += d.toString(); });
        const timer = setTimeout(() => { try { p.kill('SIGKILL'); } catch (_) {} reject(httpError(504, 'Donusturme uzun surdu.')); }, JOB_TIMEOUT);
        p.on('error', (e) => { clearTimeout(timer); reject(e); });
        p.on('close', (code) => {
          clearTimeout(timer);
          if (code === 0) return resolve();
          reject(httpError(502, 'Donusturme basarisiz: ' + err.slice(-300)));
        });
      });
      if (mp3Mode) {
        await runFfmpeg(['-y', '-f', 'mp4', '-i', inFile, '-vn', '-c:a', 'libmp3lame', '-q:a', '2', outFile]);
      } else {
        // Önce kopyala: AVC+AAC akışlarda yeniden kodlama gerekmez, birleştirme
        // saniyeler sürer. Kodek uyuşmazsa eski yavaş yola düş.
        const copyArgs = [
          '-y', '-f', 'mp4', '-i', prefix + '.video.bin', '-f', 'mp4', '-i', inFile,
          '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy',
          '-movflags', '+faststart', '-shortest', outFile,
        ];
        try {
          await runFfmpeg(copyArgs);
        } catch (copyErr) {
          console.error('copy birleştirme başarısız, yeniden kodlanıyor:', copyErr.message);
          try { fs.unlinkSync(outFile); } catch (_) {}
          await runFfmpeg([
            '-y', '-f', 'mp4', '-i', prefix + '.video.bin', '-f', 'mp4', '-i', inFile,
            '-map', '0:v:0', '-map', '1:a:0',
            '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '0', '-crf', '26',
            '-profile:v', 'baseline', '-level', '3.1', '-pix_fmt', 'yuv420p',
            '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', '-shortest', outFile,
          ]);
        }
      }
      const size = fs.statSync(outFile).size;
      cors(res, 200, {
        'Content-Type': mp3Mode ? 'audio/mpeg' : 'video/mp4',
        'Content-Length': size,
        'Content-Disposition': `attachment; filename="${title}.${mp3Mode ? 'mp3' : 'mp4'}"`,
      });
      const stream = fs.createReadStream(outFile);
      stream.pipe(res);
      res.on('close', () => { try { stream.destroy(); } catch (_) {} cleanup(prefix); });
    } catch (e) {
      if (res.headersSent) {
        try { res.destroy(); } catch (_) {}
      } else {
        cors(res, e.status || 502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: String(e.message || e).slice(0, 300) }));
      }
      cleanup(prefix);
    } finally {
      if (slot) release();
    }
    return;
  }

  // Windows Media Player / Explorer iÃ§in uyumlu MP4: Baseline H.264 + AAC + faststart.
  // VarsayÄ±lan /download akÄ±ÅŸÄ±nÄ± etkilemez; sadece bu uÃ§ ffmpeg kullanÄ±r.
  if (u.pathname === '/compat') {
    const ip = clientIp(req);
    try {
      rateLimit(ip);
    } catch (e) {
      cors(res, e.status || 429, { 'Content-Type': 'application/json', 'Retry-After': String(e.retryAfter || 30) });
      return res.end(JSON.stringify({ error: e.message }));
    }
    const id = (u.searchParams.get('id') || '').trim();
    const itag = Number(u.searchParams.get('itag') || 0);
    const ai = Number(u.searchParams.get('ai') || 140) || 140;
    const token = u.searchParams.get('token') || '';
    const vu = normalizeMediaUrl(u.searchParams.get('vu') || '');
    const au = normalizeMediaUrl(u.searchParams.get('au') || '');
    const title = safeName(u.searchParams.get('title') || 'video');
    // Paralel Range yolu yalnızca istemci açıkça güvenli bir worker adresi
    // verdiğinde denenir; varsayılan olarak tek bağlantılı kesin yol kullanılır.
    const workerBase = (u.searchParams.get('w') || '').replace(/\/+$/, '');
    let workerOk = !workerBase;
    if (workerBase) {
      try {
        const wu = new URL(workerBase);
        workerOk = wu.protocol === 'https:' ? wu.hostname.endsWith('.workers.dev')
          : (wu.hostname === '127.0.0.1' || wu.hostname === 'localhost');
      } catch (_) {}
    }
    const mediaUrlOk = (s) => {
      try {
        const x = new URL(s);
        return x.protocol === 'https:' &&
          (x.hostname.endsWith('.googlevideo.com') || x.hostname === 'yt.chocolatemoo53.com');
      } catch (_) {
        return false;
      }
    };
    if (!/^[A-Za-z0-9_-]{11}$/.test(id) || !itag || !validToken(id, itag, token) ||
        !mediaUrlOk(vu) || !mediaUrlOk(au) || !workerOk) {
      cors(res, 400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Gecersiz istek.' }));
    }
    if (u.searchParams.get('probe') === '1') {
      cors(res, 200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true }));
    }
    const prefix = path.join(TMP, `cmp_${id}_${itag}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`);
    let slot = false;
    try {
      await acquire();
      slot = true;
      const { pipeline } = require('stream/promises');
      const { Readable } = require('stream');
      const cacheFile = path.join(TMP, `compatcache_${id}_${itag}_${ai}.mp4`);
      const cacheFresh = (() => {
        try {
          return fs.existsSync(cacheFile) && (Date.now() - fs.statSync(cacheFile).mtimeMs) < 6 * 60 * 60 * 1000;
        } catch (_) {
          return false;
        }
      })();
      if (!cacheFresh) {
        const pairs = [[vu, prefix + '.v.mp4', itag], [au, prefix + '.a.m4a', ai]];
        await Promise.all(pairs.map(([remote, file, fileItag]) =>
          fetchMediaFast(remote, file, fileItag, id, workerBase)));
      }
      const outFile = cacheFresh ? cacheFile : prefix + '.compat.mp4';
      if (!cacheFresh) {
        const runFfmpeg = (args) => new Promise((resolve, reject) => {
          const p = spawn('ffmpeg', args);
          let err = '';
          p.stderr.on('data', (d) => { if (err.length < 8000) err += d.toString(); });
          const timer = setTimeout(() => {
            try { p.kill('SIGKILL'); } catch (_) {}
            reject(httpError(504, 'Donusturme cok uzun surdu.'));
          }, JOB_TIMEOUT);
          p.on('error', (e) => { clearTimeout(timer); reject(e); });
          p.on('close', (code) => {
            clearTimeout(timer);
            if (code === 0) return resolve();
            reject(httpError(502, 'Donusturme basarisiz: ' + err.slice(-300)));
          });
        });
        // Önce kopyala (yeniden kodlama yok); uyumsuz kodeklerde eski yola düş.
        try {
          await runFfmpeg([
            '-y', '-i', prefix + '.v.mp4', '-i', prefix + '.a.m4a',
            '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy',
            '-movflags', '+faststart', '-shortest', outFile,
          ]);
        } catch (copyErr) {
          console.error('compat copy basarisiz, yeniden kodlaniyor:', copyErr.message);
          try { fs.unlinkSync(outFile); } catch (_) {}
          await runFfmpeg([
            '-y', '-i', prefix + '.v.mp4', '-i', prefix + '.a.m4a',
            '-map', '0:v:0', '-map', '1:a:0',
            '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '0', '-crf', '26',
            '-profile:v', 'baseline', '-level', '3.1',
            '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k',
            '-movflags', '+faststart', '-shortest', outFile,
          ]);
        }
        // Sonraki indirmeler iÃ§in Ã¶nbelleÄŸe al (6 saat).
        try {
          if (!fs.existsSync(cacheFile)) fs.renameSync(outFile, cacheFile);
        } catch (_) {}
      }
      const servedFile = fs.existsSync(cacheFile) ? cacheFile : outFile;
      const size = fs.statSync(servedFile).size;
      cors(res, 200, {
        'Content-Type': 'video/mp4',
        'Content-Length': size,
        'Content-Disposition': `attachment; filename="${title}.mp4"; filename*=UTF-8''${encodeURIComponent(title)}.mp4`,
      });
      const stream = fs.createReadStream(servedFile);
      stream.pipe(res);
      res.on('close', () => { try { stream.destroy(); } catch (_) {} cleanup(prefix); });
    } catch (e) {
      if (res.headersSent) {
        try { res.destroy(); } catch (_) {}
      } else {
        cors(res, e.status || 502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: String(e.message || e).slice(0, 300) }));
      }
      cleanup(prefix);
    } finally {
      if (slot) release();
    }
    return;
  }

  // Tek istekte MP3: imzali ses akisini motor kendi IP'sinden ceker, ffmpeg
  // ile cevirir ve dogrudan akir. Tarayicinin once blob indirip tekrar POST
  // etmesi (cift aktarim) ve yt-dlp calistirmasi gerekmez.
  if (u.pathname === '/tomp3') {
    const ip = clientIp(req);
    try {
      rateLimit(ip);
    } catch (e) {
      cors(res, e.status || 429, { 'Content-Type': 'application/json', 'Retry-After': String(e.retryAfter || 30) });
      return res.end(JSON.stringify({ error: e.message }));
    }
    const id = (u.searchParams.get('id') || '').trim();
    const token = u.searchParams.get('token') || '';
    const src = normalizeMediaUrl(u.searchParams.get('u') || '');
    const title = safeName(u.searchParams.get('title') || 'ses');
    const mediaUrlOk = (s) => {
      try {
        const x = new URL(s);
        return x.protocol === 'https:' &&
          (x.hostname.endsWith('.googlevideo.com') || x.hostname === 'yt.chocolatemoo53.com');
      } catch (_) {
        return false;
      }
    };
    if (!/^[A-Za-z0-9_-]{11}$/.test(id) || !validToken(id, -1, token) || !mediaUrlOk(src)) {
      cors(res, 400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Gecersiz istek.' }));
    }
    // Arayüzün 1 turda doğrulayıp doğrudan indirmeyi başlatması için hızlı kontrol.
    if (u.searchParams.get('probe') === '1') {
      cors(res, 200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true }));
    }
    const prefix = path.join(TMP, `mp3_${id}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`);
    let slot = false;
    try {
      await acquire();
      slot = true;
      const { pipeline } = require('stream/promises');
      const { Readable } = require('stream');
      const cacheFile = path.join(TMP, `mp3cache_${id}.mp3`);
      let fresh = false;
      try {
        fresh = fs.existsSync(cacheFile) && (Date.now() - fs.statSync(cacheFile).mtimeMs) < 6 * 60 * 60 * 1000;
      } catch (_) {}
      if (!fresh) {
        const inFile = prefix + '.m4a';
        const candidates = [
          'https://yt-media-proxy.sms-onay.workers.dev/streamurl?url=' + encodeURIComponent(src),
          src,
        ];
        let r = null;
        const codes = [];
        for (const target of candidates) {
          try {
            const candidate = await fetch(target, {
              headers: { 'User-Agent': 'Mozilla/5.0', Range: 'bytes=0-' },
              signal: AbortSignal.timeout(20000),
            });
            codes.push(String(candidate.status));
            if (candidate.ok && candidate.body) { r = candidate; break; }
          } catch (e) {
            codes.push('ERR');
          }
        }
        if (!r || !r.body) throw httpError(502, 'Ses akisi alinamadi (' + codes.join('/') + ').');
        await pipeline(Readable.fromWeb(r.body), fs.createWriteStream(inFile));
        await new Promise((resolve, reject) => {
          const p = spawn('ffmpeg', ['-y', '-i', inFile, '-vn', '-c:a', 'libmp3lame', '-q:a', '2', cacheFile]);
          let err = '';
          p.stderr.on('data', (d) => { if (err.length < 8000) err += d.toString(); });
          const timer = setTimeout(() => { try { p.kill('SIGKILL'); } catch (_) {} reject(httpError(504, 'MP3 donusturme uzun surdu.')); }, JOB_TIMEOUT);
          p.on('error', (e) => { clearTimeout(timer); reject(e); });
          p.on('close', (code) => {
            clearTimeout(timer);
            if (code === 0) return resolve();
            reject(httpError(502, 'MP3 donusturme basarisiz: ' + err.slice(-300)));
          });
        });
      }
      const size = fs.statSync(cacheFile).size;
      cors(res, 200, {
        'Content-Type': 'audio/mpeg',
        'Content-Length': size,
        'Content-Disposition': `attachment; filename="${title}.mp3"; filename*=UTF-8''${encodeURIComponent(title)}.mp3`,
      });
      const stream = fs.createReadStream(cacheFile);
      stream.pipe(res);
      res.on('close', () => { try { stream.destroy(); } catch (_) {} cleanup(prefix); });
    } catch (e) {
      if (res.headersSent) {
        try { res.destroy(); } catch (_) {}
      } else {
        cors(res, e.status || 502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: String(e.message || e).slice(0, 300) }));
      }
      cleanup(prefix);
    } finally {
      if (slot) release();
    }
    return;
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

    // YouTube cerezleri zaman zaman dondurur (rotasyon) ve tek basina yetmez.
    // Bu yuzden sirasiyla farkli kimlik dogrulama yollari denenir:
    // Render/AWS gibi veri merkezi IP'lerde oturum cerezi bot kontrolune takilabilir.
    // Bu yuzden once cerezsiz PO token (daha once calistigi bilinen yol), sonra cerez
    // kombinasyonlari denenir. Ilk basarili denemede durulur.
    const COMMON = [
      '--no-playlist', '--no-color', '--socket-timeout', '15', '--retries', '1',
      '--no-check-certificates', '--remote-components', 'ejs:github',
    ];
    const POT_ARGS = ['--extractor-args', `youtubepot-bgutilhttp:base_url=${process.env.POT_URL || 'http://127.0.0.1:4416'}`];
    const hasCookie = fs.existsSync(COOKIE_FILE);

    const authModes = [{ cookies: false, pot: true }];
    if (hasCookie) {
      authModes.push({ cookies: true, pot: true }, { cookies: true, pot: false });
      authModes.push({ cookies: false, pot: false });
    }

    // Ses format listesi istemciye gore degisebiliyor; video icin de istemci yedekleri var.
    const clientModes = ['', 'android,web', 'web,mweb'];

    const attempts = [];
    for (const a of authModes) for (const client of clientModes) attempts.push({ ...a, client });

    const out = ['-o', `${prefix}.%(ext)s`, `https://www.youtube.com/watch?v=${id}`];
    const formatArgs = mode === 'audio'
      // q:a 0 yerine 2: yaklaÅŸÄ±k 190 kbps VBR, kalite farkÄ± duyulmaz ama
      // kodlama belirgin ÅŸekilde hÄ±zlÄ± ve dosya daha kÃ¼Ã§Ã¼k olur.
      ? ['-f', 'bestaudio/best', '--extract-audio', '--audio-format', 'mp3', '--audio-quality', '2']
      : (() => {
          // Sesli tek dosya (progressive) formatlarda ikinci ses akÄ±ÅŸÄ±nÄ±
          // indirmeye gerek yok. DiÄŸerlerinde 140 yoksa bestaudio'ya dÃ¼ÅŸ.
          const progressive = [18, 22, 36, 43, 82, 83, 84, 85, 100, 101, 102].includes(itagRaw);
          const selector = progressive
            ? String(itagRaw)
            : `${itagRaw}+140/${itagRaw}+bestaudio/${itagRaw}/best`;
          return [
            '-f', selector,
            '--merge-output-format', 'mp4',
            '--postprocessor-args', 'ffmpeg:-c copy -movflags +faststart',
            '--concurrent-fragments', '8',
          ];
        })();

    const started = Date.now();
    let lastErr = null;
    let bestErr = null;
    let successMethod = '';
    for (const a of attempts) {
      if (Date.now() - started > 90 * 1000) break;
      const args = [...COMMON];
      if (a.pot) args.push(...POT_ARGS);
      if (a.client) args.push('--extractor-args', `youtube:player_client=${a.client}`);
      if (a.cookies) args.push('--cookies', COOKIE_FILE);
      if (debug) args.push('--verbose');
      args.push(...formatArgs, ...out);
      try {
        await runYtDlp(args);
        // Hangi yontemin calistigini gorunur kilmaz; sadece yanit basligina yazar.
        successMethod = `pot=${a.pot ? 1 : 0};cookie=${a.cookies ? 1 : 0};client=${a.client || 'default'}`;
        lastErr = null;
        break;
      } catch (e) {
        lastErr = e;
        // Bot doÄŸrulamasÄ± ilk (Ã§erezsiz) denemede gelebilir; Ã§erezli
        // kombinasyonlarÄ±n hÃ¢lÃ¢ denenebilmesi iÃ§in burada Ã§Ä±kÄ±lmaz.
        // Sadece kesin hatalarda erkenden dÃ¶n.
        if (/hiz siniri|Video ozel|mevcut degil/i.test(String(e.message))) {
          bestErr = e;
          break;
        }
        // 429 / video yok gibi kalici hatalarda diger denemelerin anlami yok.
        if (e.status === 429 || /Video ozel, kaldirilmis/.test(String(e.message))) break;
        if (mode === 'video' && /mevcut degil/.test(String(e.message))) break;
        if (!bestErr || (e.status && e.status !== 502)) bestErr = e;
        cleanup(prefix);
      }
    }
    if (lastErr) throw bestErr || lastErr;

    const files = fs.readdirSync(TMP).filter((f) => f.startsWith(path.basename(prefix) + '.'));
    if (!files.length) throw httpError(502, 'Dosya olusturulamadi.');
    const file = path.join(TMP, files
      .sort((a, b) => fs.statSync(path.join(TMP, b)).size - fs.statSync(path.join(TMP, a)).size)[0]);
    const ext = (path.extname(file).slice(1) || (mode === 'audio' ? 'mp3' : 'mp4')).toLowerCase();
    const size = fs.statSync(file).size;
    if (!size) throw httpError(502, 'Dosya bos olustu.');

    const asciiName = title.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '') || 'video';
    const utfName = encodeURIComponent(title)
      .replace(/['()]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
    const contentType = mode === 'audio'
      ? 'audio/mpeg'
      : (ext === 'm4a' ? 'audio/mp4' : ext === 'webm' ? 'video/webm' : 'video/mp4');

    cors(res, 200, {
      'Content-Type': contentType,
      'Content-Length': size,
      'X-Engine-Method': successMethod || 'unknown',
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
      const body = { error: String(e.message || e).slice(0, debug ? 8000 : 300) };
      if (debug && e.raw) body.raw = String(e.raw).slice(0, 6000);
      cors(res, e.status || 502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    }
    cleanup(prefix);
  } finally {
    if (slot) release();
  }
});

server.listen(PORT, '0.0.0.0', () => console.log('download engine v20 ready on ' + PORT));
