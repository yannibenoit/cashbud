import crypto from 'crypto';
import { Router } from 'express';
import multer from 'multer';
import cookie from 'cookie';
import db from './db.js';
import { emailAlertsEnabled } from './notify.js';

const COOKIE_NAME = 'cashbud_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

// ---------- Avatars ----------
// New accounts get a random default icon rather than a blank/initial avatar.
// Uploaded profile pictures are stored as small base64 data URLs — no file
// storage layer needed for a self-hosted app at this scale.
export const AVATAR_EMOJIS = [
  '🦊', '🐱', '🐶', '🐼', '🐨', '🦁', '🐸', '🐵', '🦉', '🐺',
  '🐯', '🐹', '🐙', '🦋', '🐢', '🦔', '🐧', '🦄', '🐝', '🦈',
];
export function randomAvatar() {
  return AVATAR_EMOJIS[crypto.randomInt(AVATAR_EMOJIS.length)];
}

const avatarUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(null, /^image\/(png|jpe?g|webp|gif)$/.test(file.mimetype)),
});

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
      SELECT u.id, u.email, u.role, u.first_name, u.last_name, u.avatar, u.notify_email FROM sessions s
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

// ---------- Google sign-in ----------
// Requires GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET / GOOGLE_REDIRECT_URI to be
// supplied via environment variables (create OAuth credentials in Google Cloud
// Console, "Web application" type, with GOOGLE_REDIRECT_URI added as an
// authorized redirect URI). The feature stays hidden on the frontend until
// all three are set. Sign-in only ever links to an existing cashbud account
// by verified email, or bootstraps the very first admin — it never lets a
// stranger self-register, matching the app's invite-only user model.
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;
const GOOGLE_REDIRECT_URI = process.env.GOOGLE_REDIRECT_URI;
const googleEnabled = !!(GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET && GOOGLE_REDIRECT_URI);
const OAUTH_STATE_COOKIE = 'cashbud_oauth_state';

// ---------- Router ----------
export const authRouter = Router();

authRouter.get('/me', (req, res) => {
  const needsSetup = db.prepare('SELECT COUNT(*) AS n FROM users').get().n === 0;
  if (needsSetup) return res.json({ authenticated: false, needsSetup: true, googleEnabled, emailAlertsEnabled });
  if (!req.user) return res.json({ authenticated: false, needsSetup: false, googleEnabled, emailAlertsEnabled });
  res.json({ authenticated: true, user: req.user, googleEnabled, emailAlertsEnabled });
});

authRouter.get('/auth/google/start', (req, res) => {
  if (!googleEnabled) return res.status(503).json({ error: 'Google sign-in is not configured.' });
  const state = crypto.randomBytes(16).toString('hex');
  res.setHeader('Set-Cookie', cookie.serialize(OAUTH_STATE_COOKIE, state, {
    httpOnly: true, sameSite: 'lax', path: '/', maxAge: 300, secure: process.env.COOKIE_SECURE === 'true',
  }));
  const params = new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID, redirect_uri: GOOGLE_REDIRECT_URI, response_type: 'code',
    scope: 'openid email profile', state, prompt: 'select_account',
  });
  res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params}`);
});

authRouter.get('/auth/google/callback', async (req, res) => {
  if (!googleEnabled) return res.status(503).send('Google sign-in is not configured.');
  const { code, state } = req.query;
  const cookies = cookie.parse(req.headers.cookie || '');
  const redirectWithError = (msg) => res.redirect('/?error=' + encodeURIComponent(msg));
  if (!code || !state || state !== cookies[OAUTH_STATE_COOKIE]) {
    return redirectWithError('Google sign-in failed (state mismatch). Please try again.');
  }
  try {
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code, client_id: GOOGLE_CLIENT_ID, client_secret: GOOGLE_CLIENT_SECRET,
        redirect_uri: GOOGLE_REDIRECT_URI, grant_type: 'authorization_code',
      }),
    });
    const tokens = await tokenRes.json();
    if (!tokenRes.ok || !tokens.access_token) throw new Error('token exchange failed');

    const profileRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    });
    const profile = await profileRes.json();
    if (!profileRes.ok || !profile.email) throw new Error('could not fetch Google profile');
    if (!profile.email_verified) throw new Error('Google email is not verified');

    const email = profile.email.trim().toLowerCase();
    let user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    const userCount = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;

    if (!user && userCount === 0) {
      // First-ever sign-in on a fresh install bootstraps the admin account.
      const placeholderHash = hashPassword(crypto.randomBytes(32).toString('hex'));
      const info = db.prepare(`INSERT INTO users (email, password_hash, role, first_name, last_name, avatar, google_id)
        VALUES (?, ?, 'admin', ?, ?, ?, ?)`).run(
        email, placeholderHash, profile.given_name || '', profile.family_name || '', randomAvatar(), profile.sub);
      user = db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);
    } else if (!user) {
      return redirectWithError('No cashbud account exists for this Google email. Ask an admin to add you first.');
    } else if (!user.google_id) {
      db.prepare('UPDATE users SET google_id = ? WHERE id = ?').run(profile.sub, user.id);
    }

    const sessionId = createSession(user.id);
    setSessionCookie(res, sessionId);
    res.redirect('/');
  } catch (err) {
    redirectWithError('Google sign-in failed: ' + err.message);
  }
});

authRouter.post('/auth/setup', (req, res) => {
  const count = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  if (count > 0) return res.status(409).json({ error: 'Setup already completed.' });

  const { email, password, first_name, last_name } = req.body;
  if (!email || !password) return res.status(400).json({ error: 'email and password required' });
  if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters.' });

  const passwordHash = hashPassword(password);
  const avatar = randomAvatar();
  const info = db.prepare('INSERT INTO users (email, password_hash, role, first_name, last_name, avatar) VALUES (?, ?, ?, ?, ?, ?)')
    .run(email.trim().toLowerCase(), passwordHash, 'admin', (first_name || '').trim(), (last_name || '').trim(), avatar);

  const sessionId = createSession(info.lastInsertRowid);
  setSessionCookie(res, sessionId);
  res.json({ ok: true, user: { id: info.lastInsertRowid, email: email.trim().toLowerCase(), role: 'admin',
    first_name: (first_name || '').trim(), last_name: (last_name || '').trim(), avatar } });
});

authRouter.post('/auth/login', (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(401).json({ error: 'Invalid email or password' });

  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email.trim().toLowerCase());
  if (!user || !user.password_hash || !verifyPassword(password, user.password_hash)) {
    return res.status(401).json({ error: 'Invalid email or password' });
  }

  const sessionId = createSession(user.id);
  setSessionCookie(res, sessionId);
  res.json({ ok: true, user: { id: user.id, email: user.email, role: user.role,
    first_name: user.first_name, last_name: user.last_name, avatar: user.avatar } });
});

// ---------- Self-service profile ----------
authRouter.patch('/me', (req, res) => {
  if (!req.user) return res.status(401).json({ error: 'Authentication required' });
  const { first_name, last_name, notify_email } = req.body;
  if (first_name !== undefined) db.prepare('UPDATE users SET first_name = ? WHERE id = ?').run(first_name.trim(), req.user.id);
  if (last_name !== undefined) db.prepare('UPDATE users SET last_name = ? WHERE id = ?').run(last_name.trim(), req.user.id);
  if (notify_email !== undefined) db.prepare('UPDATE users SET notify_email = ? WHERE id = ?').run(notify_email ? 1 : 0, req.user.id);
  res.json({ ok: true });
});

authRouter.patch('/me/password', (req, res) => {
  if (!req.user) return res.status(401).json({ error: 'Authentication required' });
  const { password } = req.body;
  if (!password || password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters.' });
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(password), req.user.id);
  res.json({ ok: true });
});

authRouter.post('/me/avatar', avatarUpload.single('avatar'), (req, res) => {
  if (!req.user) return res.status(401).json({ error: 'Authentication required' });
  if (!req.file) return res.status(400).json({ error: 'No image uploaded.' });
  const dataUrl = `data:${req.file.mimetype};base64,${req.file.buffer.toString('base64')}`;
  db.prepare('UPDATE users SET avatar = ? WHERE id = ?').run(dataUrl, req.user.id);
  res.json({ ok: true, avatar: dataUrl });
});

authRouter.delete('/me/avatar', (req, res) => {
  if (!req.user) return res.status(401).json({ error: 'Authentication required' });
  const avatar = randomAvatar();
  db.prepare('UPDATE users SET avatar = ? WHERE id = ?').run(avatar, req.user.id);
  res.json({ ok: true, avatar });
});

authRouter.post('/auth/logout', (req, res) => {
  destroySession(req.sessionId);
  clearSessionCookie(res);
  res.json({ ok: true });
});
