import http from 'node:http';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import nodemailer from 'nodemailer';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

await loadEnv(path.join(__dirname, '.env'));

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || 'change-this-admin-token';
const PUBLIC_DIR = path.join(__dirname, 'public');
const SMTP_HOST = process.env.SMTP_HOST || '';
const SMTP_PORT = Number(process.env.SMTP_PORT || 465);
const SMTP_USER = process.env.SMTP_USER || '';
const SMTP_PASS = process.env.SMTP_PASS || '';
const MAIL_TO = process.env.MAIL_TO || 'info@arvio.ge';
const MAIL_FROM = process.env.MAIL_FROM || SMTP_USER || 'info@arvio.ge';
const DATA_DIR = path.join(__dirname, 'data');
const LEADS_JSONL = path.join(DATA_DIR, 'leads.jsonl');
const LEADS_CSV = path.join(DATA_DIR, 'leads.csv');
const MAX_BODY_BYTES = 1024 * 1024;
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_LIMIT = 20;
const rateBucket = new Map();

const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8'
};

await fs.mkdir(DATA_DIR, { recursive: true });

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    applySecurityHeaders(res);

    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders(req));
      res.end();
      return;
    }

    if (url.pathname === '/api/health' && req.method === 'GET') {
      return sendJson(req, res, 200, {
        ok: true,
        service: 'arvio-landing-backend',
        time: new Date().toISOString()
      });
    }

    if (url.pathname === '/api/contact' && req.method === 'POST') {
      return handleContact(req, res);
    }

    if (url.pathname === '/api/leads' && req.method === 'GET') {
      return handleLeads(req, res, url);
    }

    if (url.pathname === '/api/leads.csv' && req.method === 'GET') {
      return handleLeadsCsv(req, res, url);
    }

    if (req.method === 'GET' || req.method === 'HEAD') {
      return serveStatic(req, res, url.pathname);
    }

    sendJson(req, res, 405, { ok: false, error: 'Method not allowed' });
  } catch (error) {
    const statusCode = error.statusCode && Number.isInteger(error.statusCode) ? error.statusCode : 500;
    if (statusCode >= 500) console.error(error);
    sendJson(req, res, statusCode, { ok: false, error: statusCode >= 500 ? 'Internal server error' : error.message });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Arvio landing is running: http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
});

async function loadEnv(envPath) {
  try {
    const raw = await fs.readFile(envPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq === -1) continue;
      const key = trimmed.slice(0, eq).trim();
      const value = trimmed.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '');
      if (key && process.env[key] === undefined) process.env[key] = value;
    }
  } catch {
    // .env is optional. Environment variables can be set by the process manager.
  }
}

async function handleContact(req, res) {
  const ip = getClientIp(req);
  if (!checkRateLimit(ip)) {
    return sendJson(req, res, 429, { ok: false, error: 'Too many requests. Please try again later.' });
  }

  const body = await readJson(req);
  const errors = validateContact(body);
  if (errors.length) {
    return sendJson(req, res, 400, { ok: false, errors });
  }

  const lead = {
    id: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
    ip,
    name: cleanText(body.name, 120),
    email: cleanText(body.email, 180).toLowerCase(),
    message: cleanText(body.message, 3000),
    consent: Boolean(body.consent),
    page: cleanText(body.page || '/', 300),
    userAgent: cleanText(req.headers['user-agent'] || '', 500)
  };

  await fs.appendFile(LEADS_JSONL, `${JSON.stringify(lead)}\n`, 'utf8');
  await appendCsv(lead);

  try {
    await sendLeadEmail(lead);
  } catch (error) {
    console.error('Lead email was not sent:', error);
  }

  sendJson(req, res, 201, {
    ok: true,
    id: lead.id,
    message: 'Request received. We will contact you shortly.'
  });
}

async function handleLeads(req, res, url) {
  if (!isAdmin(url)) return sendJson(req, res, 401, { ok: false, error: 'Unauthorized' });

  let rows = [];
  try {
    const raw = await fs.readFile(LEADS_JSONL, 'utf8');
    rows = raw.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  sendJson(req, res, 200, { ok: true, total: rows.length, rows });
}

async function handleLeadsCsv(req, res, url) {
  if (!isAdmin(url)) return sendJson(req, res, 401, { ok: false, error: 'Unauthorized' });

  let csv = 'id,createdAt,name,email,message,consent,page,ip,userAgent\n';
  try {
    csv = await fs.readFile(LEADS_CSV, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  res.writeHead(200, {
    ...corsHeaders(req),
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': 'attachment; filename="arvio-leads.csv"'
  });
  res.end(csv);
}

function isAdmin(url) {
  return url.searchParams.get('token') === ADMIN_TOKEN;
}

async function serveStatic(req, res, pathname) {
  const normalized = decodeURIComponent(pathname).replace(/\\/g, '/');
  let relativePath = normalized === '/' ? '/index.html' : normalized;

  if (!path.extname(relativePath)) {
    relativePath = `${relativePath.replace(/\/$/, '')}/index.html`;
  }

  const safePath = path.normalize(relativePath).replace(/^([.][.][/\\])+/, '');
  const filePath = path.join(PUBLIC_DIR, safePath);

  if (!filePath.startsWith(PUBLIC_DIR)) {
    return sendPlain(res, 403, 'Forbidden');
  }

  try {
    const file = await fs.readFile(filePath);
    const ext = path.extname(filePath).toLowerCase();
    const immutable = ['/assets/'].some(prefix => relativePath.startsWith(prefix));
    res.writeHead(200, {
      ...corsHeaders(req),
      'Content-Type': mimeTypes[ext] || 'application/octet-stream',
      'Cache-Control': immutable ? 'public, max-age=604800' : 'no-cache'
    });
    if (req.method === 'HEAD') return res.end();
    res.end(file);
  } catch (error) {
    if (error.code === 'ENOENT' && !pathname.startsWith('/api/')) {
      const index = await fs.readFile(path.join(PUBLIC_DIR, 'index.html'));
      res.writeHead(200, {
        ...corsHeaders(req),
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache'
      });
      return res.end(index);
    }
    throw error;
  }
}

function validateContact(body) {
  const errors = [];
  if (!body || typeof body !== 'object') return ['Invalid JSON body'];

  const name = String(body.name || '').trim();
  const email = String(body.email || '').trim();
  const message = String(body.message || '').trim();

  if (name.length < 2) errors.push('Name must contain at least 2 characters');
  if (name.length > 120) errors.push('Name is too long');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/i.test(email)) errors.push('Email is invalid');
  if (message.length < 5) errors.push('Message must contain at least 5 characters');
  if (message.length > 3000) errors.push('Message is too long');
  if (body.consent !== true) errors.push('Consent is required');
  return errors;
}

function cleanText(value, maxLength) {
  return String(value ?? '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

async function appendCsv(lead) {
  const header = 'id,createdAt,name,email,message,consent,page,ip,userAgent\n';
  try {
    await fs.access(LEADS_CSV);
  } catch {
    await fs.writeFile(LEADS_CSV, header, 'utf8');
  }
  const row = [lead.id, lead.createdAt, lead.name, lead.email, lead.message, lead.consent, lead.page, lead.ip, lead.userAgent]
    .map(csvCell)
    .join(',');
  await fs.appendFile(LEADS_CSV, `${row}\n`, 'utf8');
}
async function sendLeadEmail(lead) {
  if (!SMTP_HOST || !SMTP_USER || !SMTP_PASS) {
    console.warn('SMTP is not configured. Lead was saved locally only.');
    return;
  }

  const transporter = nodemailer.createTransport({
    host: SMTP_HOST,
    port: SMTP_PORT,
    secure: SMTP_PORT === 465,
    auth: {
      user: SMTP_USER,
      pass: SMTP_PASS
    }
  });

  const subject = `New request from Arvio website — ${lead.name}`;

  const text = [
    'New request from Arvio website',
    '',
    `Name: ${lead.name}`,
    `Email: ${lead.email}`,
    `Message: ${lead.message}`,
    `Page: ${lead.page}`,
    `Created at: ${lead.createdAt}`,
    `IP: ${lead.ip}`,
    `User-Agent: ${lead.userAgent}`
  ].join('\n');

  const html = `
    <h2>New request from Arvio website</h2>
    <p><b>Name:</b> ${escapeHtml(lead.name)}</p>
    <p><b>Email:</b> ${escapeHtml(lead.email)}</p>
    <p><b>Message:</b><br>${escapeHtml(lead.message).replace(/\n/g, '<br>')}</p>
    <hr>
    <p><b>Page:</b> ${escapeHtml(lead.page)}</p>
    <p><b>Created at:</b> ${escapeHtml(lead.createdAt)}</p>
    <p><b>IP:</b> ${escapeHtml(lead.ip)}</p>
  `;

  await transporter.sendMail({
    from: `"Arvio Website" <${MAIL_FROM}>`,
    to: MAIL_TO,
    replyTo: lead.email,
    subject,
    text,
    html
  });
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function csvCell(value) {
  const text = String(value ?? '');
  return `"${text.replace(/"/g, '""')}"`;
}

function checkRateLimit(ip) {
  const now = Date.now();
  const item = rateBucket.get(ip) || { count: 0, resetAt: now + RATE_WINDOW_MS };
  if (item.resetAt < now) {
    item.count = 0;
    item.resetAt = now + RATE_WINDOW_MS;
  }
  item.count += 1;
  rateBucket.set(ip, item);

  for (const [key, value] of rateBucket) {
    if (value.resetAt < now) rateBucket.delete(key);
  }

  return item.count <= RATE_LIMIT;
}

function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length) return forwarded.split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

async function readJson(req) {
  const chunks = [];
  let size = 0;

  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      const error = new Error('Request body is too large');
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }

  const raw = Buffer.concat(chunks).toString('utf8');
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    const error = new Error('Invalid JSON');
    error.statusCode = 400;
    throw error;
  }
}

function applySecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
}

function corsHeaders(req) {
  const origin = req.headers.origin;
  const allowed = process.env.SITE_ORIGIN || '';
  const headers = {
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization'
  };
  if (origin && (!allowed || allowed === origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Vary'] = 'Origin';
  }
  return headers;
}

function sendJson(req, res, statusCode, payload) {
  res.writeHead(statusCode, {
    ...corsHeaders(req),
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(payload));
}

function sendPlain(res, statusCode, text) {
  res.writeHead(statusCode, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(text);
}

process.on('SIGTERM', () => {
  server.close(() => process.exit(0));
});
