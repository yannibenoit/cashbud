import crypto from 'crypto';
import { Router } from 'express';
import cookie from 'cookie';
import db from './db.js';

const COOKIE_NAME = 'cashbud_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

// ---------- Passwords ----------
export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

export function verifyPassword(password, stored) {
  const [salt, hash] = stored.split(':');
  const candidate = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(hash, 'hex');
  if (candidate.length !== expected.length) return false;
  return crypto.timingSafeEqual(candidate, expected);
}

// ---------- Cookie signing ----------
function getSessionSecret() {
  const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get('session_secret');
  if (row) return row.value;
  const secret = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?)').run('session_secret', secret);
  return secret;
}
const SESSION_SECRET = getSessionSecret();

function sign(value) {
  const mac = crypto.createHmac('sha256', SESSION_SECRET).update(value).digest('hex');
  return `${value}.${mac}`;
}

function unsign(signed) {
  if (!signed) return null;
  const i = signed.lastIndexOf('.');
  if (i === -1) return null;
  const value = signed.slice(0, i);
  const mac = signed.slice(i + 1);
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(value).digest('hex');
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return value;
}

// ---------- Sessions ----------
export function createSession(userId) {
  const id = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  db.prepare('DELETE FROM sessions WHERE expires_at < datetime(\'now\')').run();
  db.prepare('INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)').run(id, userId, expiresAt);
  return id;
}

export function destroySession(sessionId) {
  if (!sessionId) return;
  db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
}

export function setSessionCookie(res, rawSessionId) {
  res.setHeader('Set-Cookie', cookie.serialize(COOKIE_NAME, sign(rawSessionId), {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    maxAge: Math.floor(SESSION_TTL_MS / 1000),
    secure: process.env.COOKIE_SECURE === 'true',
  }));
}

export function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', cookie.serialize(COOKIE_NAME, '', {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    maxAge: 0,
    secure: process.env.COOKIE_SECURE === 'true',
  }));
}

function getRawSessionId(req) {
  const cookies = cookie.parse(req.headers.cookie || '');
  return unsign(cookies[COOKIE_NAME]);
}

// ---------- Middleware ----------
export function attachUser(req, res, next) {
  const sessionId = getRawSessionId(req);
  req.sessionId = sessionId;
  req.user = null;
  if (sessionId) {
    const row = db.prepare(`
      SELECT u.id, u.email, u.role FROM sessions s
      JOIN users u ON u.id = s.user_id
      WHERE s.id = ? AND s.expires_at > datetime('now')
    `).get(sessionId);
    if (row) req.user = row;
  }
  next();
}

const ROLE_RANK = { viewer: 0, editor: 1, admin: 2 };

export function requireRole(minRole) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Authentication required' });
    if (ROLE_RANK[req.user.role] < ROLE_RANK[minRole]) {
      return res.status(403).json({ error: 'Insufficient permissions' });
    }
    next();
  };
}

// ---------- Router ----------
export const authRouter = Router();

authRouter.get('/me', (req, res) => {
  const needsSetup = db.prepare('SELECT COUNT(*) AS n FROM users').get().n === 0;
  if (needsSetup) return res.json({ authenticated: false, needsSetup: true });
  if (!req.user) return res.json({ authenticated: false, needsSetup: false });
  res.json({ authenticated: true, user: req.user });
});

authRouter.post('/auth/setup', (req, res) => {
  const count = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  if (count > 0) return res.status(409).json({ error: 'Setup already completed.' });

  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ error: 'email and password required' });
  if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters.' });

  const passwordHash = hashPassword(password);
  const info = db.prepare('INSERT INTO users (email, password_hash, role) VALUES (?, ?, ?)')
    .run(email.trim().toLowerCase(), passwordHash, 'admin');

  const sessionId = createSession(info.lastInsertRowid);
  setSessionCookie(res, sessionId);
  res.json({ ok: true, user: { id: info.lastInsertRowid, email: email.trim().toLowerCase(), role: 'admin' } });
});

authRouter.post('/auth/login', (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(401).json({ error: 'Invalid email or password' });

  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email.trim().toLowerCase());
  if (!user || !verifyPassword(password, user.password_hash)) {
    return res.status(401).json({ error: 'Invalid email or password' });
  }

  const sessionId = createSession(user.id);
  setSessionCookie(res, sessionId);
  res.json({ ok: true, user: { id: user.id, email: user.email, role: user.role } });
});

authRouter.post('/auth/logout', (req, res) => {
  destroySession(req.sessionId);
  clearSessionCookie(res);
  res.json({ ok: true });
});
