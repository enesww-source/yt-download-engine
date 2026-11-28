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
  console.log(`yt-engine v3 starting (server.js bytes=${fs.statSync(__filename).size})`);
} catch (_) {
  console.log('yt-engine v3 starting');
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
