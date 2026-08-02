import { Router } from 'express';
import db from './db.js';
import { hashPassword, randomAvatar } from './auth.js';

const VALID_ROLES = ['viewer', 'editor', 'admin'];

function adminCount(excludeId) {
  const row = excludeId
    ? db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND id != ?").get(excludeId)
    : db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").get();
  return row.n;
}

export const usersRouter = Router();

usersRouter.get('/', (req, res) => {
  res.json(db.prepare('SELECT id, email, role, first_name, last_name, avatar, created_at FROM users ORDER BY created_at ASC').all());
});

usersRouter.post('/', (req, res) => {
  const { email, password, role, first_name, last_name } = req.body;
  if (!email || !password || !role) return res.status(400).json({ error: 'email, password and role required' });
  if (!VALID_ROLES.includes(role)) return res.status(400).json({ error: 'Invalid role' });
  if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters.' });

  const normalizedEmail = email.trim().toLowerCase();
  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(normalizedEmail);
  if (existing) return res.status(409).json({ error: 'A user with that email already exists.' });

  const avatar = randomAvatar();
  const info = db.prepare('INSERT INTO users (email, password_hash, role, first_name, last_name, avatar) VALUES (?, ?, ?, ?, ?, ?)')
    .run(normalizedEmail, hashPassword(password), role, (first_name || '').trim(), (last_name || '').trim(), avatar);
  res.json({ id: info.lastInsertRowid, email: normalizedEmail, role, first_name: first_name || '', last_name: last_name || '', avatar });
});

usersRouter.patch('/:id', (req, res) => {
  const id = Number(req.params.id);
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!user) return res.status(404).json({ error: 'User not found' });

  const { role, password, first_name, last_name } = req.body;

  if (role !== undefined) {
    if (!VALID_ROLES.includes(role)) return res.status(400).json({ error: 'Invalid role' });
    if (user.role === 'admin' && role !== 'admin' && adminCount(id) === 0) {
      return res.status(400).json({ error: 'Cannot remove the last admin.' });
    }
    db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, id);
  }

  if (password !== undefined) {
    if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters.' });
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(password), id);
  }

  if (first_name !== undefined) db.prepare('UPDATE users SET first_name = ? WHERE id = ?').run(first_name.trim(), id);
  if (last_name !== undefined) db.prepare('UPDATE users SET last_name = ? WHERE id = ?').run(last_name.trim(), id);

  res.json({ ok: true });
});

usersRouter.delete('/:id', (req, res) => {
  const id = Number(req.params.id);
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!user) return res.status(404).json({ error: 'User not found' });

  if (req.user.id === id) return res.status(400).json({ error: 'Cannot delete your own account.' });
  if (user.role === 'admin' && adminCount(id) === 0) {
    return res.status(400).json({ error: 'Cannot remove the last admin.' });
  }

  db.prepare('DELETE FROM users WHERE id = ?').run(id);
  res.json({ ok: true });
});
