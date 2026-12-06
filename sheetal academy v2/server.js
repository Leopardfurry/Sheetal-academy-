/**
 * Sheetal Academy backend
 * ------------------------------------------------------------
 * Dependency-free Node.js server that:
 *  - serves the built website from ../dist
 *  - exposes a small JSON API for course enquiries
 *  - stores enquiries in backend/data/enquiries.json
 *
 * Run:  node backend/server.js   (or: npm run server)
 * Env:  PORT, HOST, ADMIN_TOKEN, ALLOWED_ORIGINS
 */

import { createServer } from 'node:http';
import { readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import { extname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, timingSafeEqual } from 'node:crypto';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const ROOT = join(__dirname, '..');
const DIST_DIR = join(ROOT, 'dist');
const DATA_DIR = join(__dirname, 'data');
const ENQUIRIES_FILE = join(DATA_DIR, 'enquiries.json');

const PORT = Number(process.env.PORT || 4000);
const HOST = process.env.HOST || '0.0.0.0';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
const MAX_BODY_BYTES = 100 * 1024;

const RATE_LIMIT_MAX = 20;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const rateBuckets = new Map();

const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || 'http://localhost:5173,http://127.0.0.1:5173')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function baseHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
}

function applyCors(req, res) {
  const origin = req.headers.origin;
  if (!origin) return;
  const sameHost = origin.endsWith(`://${req.headers.host}`);
  if (sameHost || ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Admin-Token');
    res.setHeader('Access-Control-Max-Age', '86400');
  }
}

function clientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) {
    return forwarded.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

function isRateLimited(ip) {
  const now = Date.now();
  const bucket = rateBuckets.get(ip) || { count: 0, resetAt: now + RATE_LIMIT_WINDOW_MS };
  if (now > bucket.resetAt) {
    bucket.count = 0;
    bucket.resetAt = now + RATE_LIMIT_WINDOW_MS;
  }
  bucket.count += 1;
  rateBuckets.set(ip, bucket);
  return bucket.count > RATE_LIMIT_MAX;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Payload too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        const text = Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '');
        resolve(JSON.parse(text));
      } catch {
        reject(Object.assign(new Error('Invalid JSON body'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function cleanText(value, maxLength) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

function digitsOnly(value) {
  return String(value || '').replace(/\D/g, '');
}

function isAuthorizedAdmin(req) {
  if (!ADMIN_TOKEN) return false;
  const header = req.headers.authorization || '';
  const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  const provided = bearer || String(req.headers['x-admin-token'] || '');
  if (!provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(ADMIN_TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}

/* ------------------------------------------------------------------ */
/* Enquiry storage                                                     */
/* ------------------------------------------------------------------ */

async function readEnquiries() {
  try {
    const raw = await readFile(ENQUIRIES_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

let writeChain = Promise.resolve();
function saveEnquiries(list) {
  writeChain = writeChain.then(async () => {
    await mkdir(DATA_DIR, { recursive: true });
    await writeFile(ENQUIRIES_FILE, JSON.stringify(list, null, 2), 'utf8');
  });
  return writeChain;
}

/* ------------------------------------------------------------------ */
/* API handlers                                                        */
/* ------------------------------------------------------------------ */

async function handleEnquiries(req, res) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method === 'GET') {
    if (!ADMIN_TOKEN) {
      sendJson(res, 503, { ok: false, error: 'Admin access is not configured. Set ADMIN_TOKEN.' });
      return;
    }
    if (!isAuthorizedAdmin(req)) {
      sendJson(res, 401, { ok: false, error: 'Unauthorized.' });
      return;
    }
    const enquiries = await readEnquiries();
    enquiries.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    sendJson(res, 200, { ok: true, count: enquiries.length, enquiries });
    return;
  }

  if (req.method === 'POST') {
    if (isRateLimited(clientIp(req))) {
      sendJson(res, 429, { ok: false, error: 'Too many requests. Please try again later.' });
      return;
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      sendJson(res, error.statusCode || 400, { ok: false, error: error.message });
      return;
    }

    const name = cleanText(body.name, 80);
    const phone = cleanText(body.phone, 24);
    const email = cleanText(body.email, 120);
    const course = cleanText(body.course, 80);
    const message = cleanText(body.message, 1000);

    const phoneDigits = digitsOnly(phone);
    const errors = [];
    if (name.length < 2) errors.push('Please enter your name.');
    if (phoneDigits.length < 7 || phoneDigits.length > 15) errors.push('Please enter a valid phone number.');
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) errors.push('Please enter a valid email address.');

    if (errors.length > 0) {
      sendJson(res, 422, { ok: false, errors });
      return;
    }

    const enquiry = {
      id: randomUUID(),
      name,
      phone,
      email: email || null,
      course: course || null,
      message: message || null,
      createdAt: new Date().toISOString(),
      source: 'website',
    };

    const enquiries = await readEnquiries();
    enquiries.push(enquiry);
    await saveEnquiries(enquiries);

    console.log(`[enquiry] ${enquiry.createdAt} ${name} (${phone}) ${course || ''}`.trim());
    sendJson(res, 201, { ok: true, id: enquiry.id });
    return;
  }

  if (req.method === 'DELETE') {
    if (!isAuthorizedAdmin(req)) {
      sendJson(res, 401, { ok: false, error: 'Unauthorized.' });
      return;
    }
    const url = new URL(req.url, `http://${req.headers.host}`);
    const id = url.pathname.split('/').pop();
    const enquiries = await readEnquiries();
    const next = enquiries.filter((item) => item.id !== id);
    if (next.length === enquiries.length) {
      sendJson(res, 404, { ok: false, error: 'Enquiry not found.' });
      return;
    }
    await saveEnquiries(next);
    sendJson(res, 200, { ok: true, deleted: id });
    return;
  }

  sendJson(res, 405, { ok: false, error: 'Method not allowed.' }, { Allow: 'GET, POST, DELETE, OPTIONS' });
}

function handleHealth(req, res) {
  sendJson(res, 200, {
    ok: true,
    service: 'sheetal-academy-api',
    uptimeSeconds: Math.round(process.uptime()),
    time: new Date().toISOString(),
  });
}

/* ------------------------------------------------------------------ */
/* Static file serving (dist)                                          */
/* ------------------------------------------------------------------ */

async function serveStatic(req, res, pathname) {
  const decoded = decodeURIComponent(pathname);
  const relative = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
  let filePath = join(DIST_DIR, relative);

  // Prevent path traversal outside of dist.
  if (!filePath.startsWith(DIST_DIR + sep) && filePath !== join(DIST_DIR, 'index.html')) {
    sendJson(res, 403, { ok: false, error: 'Forbidden.' });
    return;
  }

  try {
    const info = await stat(filePath);
    if (info.isDirectory()) {
      filePath = join(filePath, 'index.html');
    }
  } catch {
    // SPA-style fallback for unknown routes.
    filePath = join(DIST_DIR, 'index.html');
  }

  try {
    const data = await readFile(filePath);
    const ext = extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Content-Length': data.length,
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600',
    });
    res.end(data);
  } catch {
    sendJson(res, 404, {
      ok: false,
      error: 'Not found. Run "npm run build" first to generate the dist folder.',
    });
  }
}

/* ------------------------------------------------------------------ */
/* Server                                                              */
/* ------------------------------------------------------------------ */

const server = createServer(async (req, res) => {
  baseHeaders(res);
  applyCors(req, res);

  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  try {
    if (req.method === 'OPTIONS' && pathname.startsWith('/api/')) {
      res.writeHead(204);
      res.end();
      return;
    }

    if (pathname === '/api/health') {
      handleHealth(req, res);
      return;
    }

    if (pathname === '/api/enquiries') {
      await handleEnquiries(req, res);
      return;
    }

    if (pathname.startsWith('/api/enquiries/') && req.method === 'DELETE') {
      await handleEnquiries(req, res);
      return;
    }

    if (pathname.startsWith('/api/')) {
      sendJson(res, 404, { ok: false, error: 'API route not found.' });
      return;
    }

    await serveStatic(req, res, pathname);
  } catch (error) {
    console.error('[error]', error);
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'Internal server error.' });
    else res.end();
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Sheetal Academy backend running at http://localhost:${PORT}`);
  console.log(`Health check:  GET  http://localhost:${PORT}/api/health`);
  console.log(`New enquiry:   POST http://localhost:${PORT}/api/enquiries`);
  console.log(ADMIN_TOKEN ? 'Admin listing: enabled (ADMIN_TOKEN set).' : 'Admin listing: disabled (set ADMIN_TOKEN to enable).');
});

function shutdown() {
  console.log('\nShutting down backend...');
  server.close(() => process.exit(0));
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
