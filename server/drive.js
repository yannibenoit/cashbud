import crypto from 'crypto';
import { Router } from 'express';
import cookie from 'cookie';
import db from './db.js';
import { requireRole } from './auth.js';
import { importCsv, previewCsv } from './import.js';
import { checkAndAlertBudgets } from './budgets.js';

// Two ways to pull a statement out of Google Drive:
//
//   1. Connected account — a per-user OAuth grant (drive.readonly) lets cashbud list and
//      download the user's own CSVs. Needs GOOGLE_CLIENT_ID/SECRET (shared with sign-in)
//      plus GOOGLE_DRIVE_REDIRECT_URI; the UI stays hidden until all three are set.
//      Note that drive.readonly is a *restricted* scope: an unverified self-hosted client
//      works for its owner and up to 100 test users, but publishing it would require
//      Google's verification review.
//   2. Share link — paste a "anyone with the link" URL. No configuration, no tokens, and
//      no restricted scope, so it always works. This is why both modes exist.
//
// Both feed the same two-step mapping wizard as a local upload, and like the local path
// they are stateless: step 2 re-fetches the file rather than caching a buffer server-side.

const CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;
const REDIRECT_URI = process.env.GOOGLE_DRIVE_REDIRECT_URI;
export const driveEnabled = !!(CLIENT_ID && CLIENT_SECRET && REDIRECT_URI);

const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
const STATE_COOKIE = 'cashbud_drive_state';
const MAX_FILE_BYTES = 10 * 1024 * 1024; // matches the multer ceiling for local uploads

// Access tokens live ~1h; keep them in memory so a browse+preview+import burst is one refresh.
const tokenCache = new Map(); // userId -> { token, expiresAt }

async function accessTokenFor(userId) {
  const cached = tokenCache.get(userId);
  if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token;

  const row = db.prepare('SELECT refresh_token FROM google_tokens WHERE user_id = ?').get(userId);
  if (!row) throw new Error('Google Drive is not connected for this account.');

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: CLIENT_ID, client_secret: CLIENT_SECRET,
      refresh_token: row.refresh_token, grant_type: 'refresh_token',
    }),
  });
  const tokens = await res.json();
  if (!res.ok || !tokens.access_token) {
    // A revoked or expired grant can only be fixed by reconnecting, so drop it.
    db.prepare('DELETE FROM google_tokens WHERE user_id = ?').run(userId);
    tokenCache.delete(userId);
    throw new Error('Google Drive access expired. Please reconnect your account.');
  }
  tokenCache.set(userId, { token: tokens.access_token, expiresAt: Date.now() + (tokens.expires_in || 3600) * 1000 });
  return tokens.access_token;
}

async function driveFetch(userId, url) {
  const token = await accessTokenFor(userId);
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Google Drive request failed (${res.status}): ${body.slice(0, 200)}`);
  }
  return res;
}

// Reject anything too big *before* buffering it, when the server tells us the size.
async function readCapped(res, what) {
  const declared = parseInt(res.headers.get('content-length') || '', 10);
  if (declared > MAX_FILE_BYTES) throw new Error(`${what} is larger than 10 MB.`);
  const buffer = Buffer.from(await res.arrayBuffer());
  if (buffer.length > MAX_FILE_BYTES) throw new Error(`${what} is larger than 10 MB.`);
  return buffer;
}

export function parseDriveId(url) {
  const m = String(url || '').match(/(?:\/d\/|[?&]id=)([-\w]{25,})/);
  return m ? m[1] : null;
}

// Resolves either request shape to a CSV buffer. Returns the provenance the import log needs.
async function resolveDriveFile(req) {
  const fileId = (req.body.file_id || '').trim();
  const url = (req.body.url || '').trim();

  if (fileId) {
    if (!driveEnabled) throw new Error('Google Drive is not configured on this server.');
    const metaRes = await driveFetch(req.user.id,
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=id,name,mimeType,size`);
    const meta = await metaRes.json();
    if (meta.size && parseInt(meta.size, 10) > MAX_FILE_BYTES) throw new Error('That file is larger than 10 MB.');

    // Google Sheets have no bytes of their own — they must be exported.
    const isSheet = meta.mimeType === 'application/vnd.google-apps.spreadsheet';
    const dlRes = await driveFetch(req.user.id, isSheet
      ? `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}/export?mimeType=text/csv`
      : `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`);

    const buffer = await readCapped(dlRes, 'That file');
    const filename = isSheet && !/\.csv$/i.test(meta.name) ? `${meta.name}.csv` : meta.name;
    return { buffer, filename, source: 'gdrive', sourceRef: fileId };
  }

  if (url) {
    const id = parseDriveId(url);
    if (!id) throw new Error('That does not look like a Google Drive file link.');
    const res = await fetch(`https://drive.google.com/uc?export=download&id=${encodeURIComponent(id)}`, {
      redirect: 'follow',
    });
    if (!res.ok) throw new Error(`Could not download that file (HTTP ${res.status}).`);
    const buffer = await readCapped(res, 'That file');

    // An unshared file returns Google's sign-in page (HTTP 200, text/html) rather than an
    // error, so catch it here instead of handing markup to the CSV parser.
    const head = buffer.subarray(0, 200).toString('utf8').trimStart().toLowerCase();
    if ((res.headers.get('content-type') || '').includes('text/html') || head.startsWith('<!doctype') || head.startsWith('<html')) {
      throw new Error('That file is not publicly shared. In Drive, set access to "Anyone with the link", or connect your Google account.');
    }
    return { buffer, filename: `drive-${id}.csv`, source: 'gdrive_link', sourceRef: url };
  }

  throw new Error('Provide a Drive file to import.');
}

export const driveRouter = Router();

driveRouter.get('/status', requireRole('viewer'), (req, res) => {
  const row = driveEnabled
    ? db.prepare('SELECT email, connected_at FROM google_tokens WHERE user_id = ?').get(req.user.id)
    : null;
  res.json({ enabled: driveEnabled, connected: !!row, email: row?.email || '', connected_at: row?.connected_at || null });
});

driveRouter.get('/connect', requireRole('editor'), (req, res) => {
  if (!driveEnabled) return res.status(503).json({ error: 'Google Drive is not configured.' });
  const state = crypto.randomBytes(16).toString('hex');
  res.setHeader('Set-Cookie', cookie.serialize(STATE_COOKIE, state, {
    httpOnly: true, sameSite: 'lax', path: '/', maxAge: 300, secure: process.env.COOKIE_SECURE === 'true',
  }));
  const params = new URLSearchParams({
    client_id: CLIENT_ID, redirect_uri: REDIRECT_URI, response_type: 'code',
    scope: `openid email ${DRIVE_SCOPE}`, state,
    // offline + consent are what actually produce a refresh_token on repeat grants.
    access_type: 'offline', prompt: 'consent',
  });
  res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params}`);
});

driveRouter.get('/callback', requireRole('editor'), async (req, res) => {
  if (!driveEnabled) return res.status(503).send('Google Drive is not configured.');
  const { code, state } = req.query;
  const cookies = cookie.parse(req.headers.cookie || '');
  const fail = (msg) => res.redirect('/?drive_error=' + encodeURIComponent(msg));
  if (!code || !state || state !== cookies[STATE_COOKIE]) {
    return fail('Google Drive connection failed (state mismatch). Please try again.');
  }
  try {
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code, client_id: CLIENT_ID, client_secret: CLIENT_SECRET,
        redirect_uri: REDIRECT_URI, grant_type: 'authorization_code',
      }),
    });
    const tokens = await tokenRes.json();
    if (!tokenRes.ok || !tokens.refresh_token) {
      throw new Error('Google did not return a refresh token. Remove cashbud from your Google account permissions and try again.');
    }

    let email = '';
    try {
      const profileRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
        headers: { Authorization: `Bearer ${tokens.access_token}` },
      });
      if (profileRes.ok) email = (await profileRes.json()).email || '';
    } catch { /* the label is cosmetic — a missing email must not fail the connection */ }

    db.prepare(`
      INSERT INTO google_tokens (user_id, refresh_token, email, scope, connected_at)
      VALUES (?, ?, ?, ?, datetime('now'))
      ON CONFLICT(user_id) DO UPDATE SET
        refresh_token = excluded.refresh_token, email = excluded.email,
        scope = excluded.scope, connected_at = excluded.connected_at
    `).run(req.user.id, tokens.refresh_token, email, tokens.scope || DRIVE_SCOPE);
    tokenCache.delete(req.user.id);

    res.redirect('/?drive=connected');
  } catch (err) {
    fail('Google Drive connection failed: ' + err.message);
  }
});

driveRouter.delete('/connection', requireRole('editor'), (req, res) => {
  db.prepare('DELETE FROM google_tokens WHERE user_id = ?').run(req.user.id);
  tokenCache.delete(req.user.id);
  res.json({ ok: true });
});

driveRouter.get('/files', requireRole('editor'), async (req, res) => {
  try {
    if (!driveEnabled) return res.status(503).json({ error: 'Google Drive is not configured.' });
    const clauses = [
      'trashed = false',
      "(mimeType = 'text/csv' or mimeType = 'application/vnd.google-apps.spreadsheet' or name contains '.csv')",
    ];
    if (req.query.q) clauses.push(`name contains '${String(req.query.q).replace(/['\\]/g, '')}'`);
    const params = new URLSearchParams({
      q: clauses.join(' and '),
      fields: 'files(id,name,size,modifiedTime,mimeType)',
      orderBy: 'modifiedTime desc',
      pageSize: '50',
    });
    const listRes = await driveFetch(req.user.id, `https://www.googleapis.com/drive/v3/files?${params}`);
    res.json((await listRes.json()).files || []);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Wizard step 1, Drive edition — mirrors POST /api/import/preview.
driveRouter.post('/preview', requireRole('editor'), async (req, res) => {
  try {
    const { buffer, filename, source } = await resolveDriveFile(req);
    res.json({ ...previewCsv(buffer), filename, source });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Wizard step 2, Drive edition — mirrors POST /api/import.
driveRouter.post('/import', requireRole('editor'), async (req, res) => {
  try {
    const { buffer, filename, source, sourceRef } = await resolveDriveFile(req);

    let account = '';
    if (req.body.account_id) {
      const acc = db.prepare('SELECT name FROM accounts WHERE id = ?').get(req.body.account_id);
      if (!acc) return res.status(400).json({ error: 'Unknown account.' });
      account = acc.name;
    }
    const mapping = req.body.date_col ? {
      dateCol: req.body.date_col || null,
      descCol: req.body.desc_col || null,
      amountCol: req.body.amount_col || null,
    } : null;

    const result = importCsv(buffer, { account, mapping, filename, source, sourceRef, userId: req.user.id });
    res.json(result);
    checkAndAlertBudgets().catch((err) => console.error('[budgets] alert sweep failed:', err));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});
