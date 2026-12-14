// App-password authentication for internal staff (APP_PASSWORD).
// All Meta Marketing API calls use a System User Access Token (FB_ACCESS_TOKEN)
// configured in Business Manager — no end-user Facebook Login flow exists.

import { Router } from 'express';
import crypto from 'crypto';

const router = Router();

// One-way, so the token kept in the browser doesn't reveal the password.
// Changing APP_PASSWORD signs every browser out.
function makeToken(password) {
  return crypto.createHmac('sha256', password).update('scalecases-login').digest('hex');
}

// Read-only key for home-screen widgets (Claude app, Scriptable) that cannot send headers.
// Derived from the password with a different label, so it never equals the login token.
export function widgetKey() {
  const password = process.env.APP_PASSWORD;
  return password ? crypto.createHmac('sha256', password).update('scalecases-widget').digest('hex').slice(0, 32) : 'open';
}

function tokenOk(req) {
  const expected = process.env.APP_PASSWORD;
  if (!expected) return true; // no password set = open access
  // <img>/<video> can't send headers: Drive library previews may carry the token in the URL
  const supplied = (req.headers.authorization || '').replace('Bearer ', '')
    || ((req.baseUrl + req.path).startsWith('/api/drive/preview/') ? String(req.query.token || '') : '');
  const got = crypto.createHash('sha256').update(supplied).digest();
  return crypto.timingSafeEqual(got, crypto.createHash('sha256').update(makeToken(expected)).digest());
}

// For the server's calls to its own /api (the Telegram digest reads /api/facebook/* this way)
export function internalAuthHeaders() {
  const pw = process.env.APP_PASSWORD;
  return pw ? { Authorization: `Bearer ${makeToken(pw)}` } : {};
}

// Calls from outside a browser can't log in; they keep working without the token
const PUBLIC = ['/auth/', '/digest/telegram', '/hyros/webhook', '/widget/'];   // /widget/* checks its own key

// Mounted on /api: every route needs the login token once APP_PASSWORD is set
export function requireLogin(req, res, next) {
  if (PUBLIC.some(p => req.path === p || req.path.startsWith(p))) return next();
  if (tokenOk(req)) return next();
  res.status(401).json({ error: 'Not logged in', login: true });
}

// POST /api/auth/login  { password }
router.post('/login', (req, res) => {
  const expected = process.env.APP_PASSWORD;
  if (!expected) return res.json({ ok: true, token: 'open' }); // no password set = open access
  const { password } = req.body;
  if (!password || password !== expected) {
    return res.status(401).json({ error: 'Incorrect password' });
  }
  res.json({ ok: true, token: makeToken(expected) });
});

// GET /api/auth/verify  Authorization: Bearer <token>
router.get('/verify', (req, res) => {
  res.json({ ok: tokenOk(req) });
});

export default router;
