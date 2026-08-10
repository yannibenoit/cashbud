import { Router } from 'express';
import db from './db.js';
import { requireRole } from './auth.js';

// Every ingestion path — bank CSV (local or Drive) and receipts — writes here, so the
// Imports view is a single activity log. Kept in its own module so import.js, drive.js
// and purchases.js can all log without importing each other.

// Per-row failure detail is capped: a badly mapped 50k-row file would otherwise write
// 50k error rows to describe one mistake. The `failed` counter stays exact regardless.
export const MAX_ROW_ERRORS = 50;

export function logImport(fields) {
  const info = db.prepare(`
    INSERT INTO import_log
      (filename, account, total, imported, skipped, failed, status,
       kind, source, source_ref, user_id, error, mapping, duration_ms)
    VALUES
      (@filename, @account, @total, @imported, @skipped, @failed, @status,
       @kind, @source, @source_ref, @user_id, @error, @mapping, @duration_ms)
  `).run({
    filename: '', account: '', total: 0, imported: 0, skipped: 0, failed: 0, status: 'ok',
    kind: 'statement', source: 'local', source_ref: '', user_id: null,
    error: '', mapping: '', duration_ms: null,
    ...fields,
  });
  return info.lastInsertRowid;
}

export function logImportErrors(importId, errors) {
  if (!errors || !errors.length) return;
  const insert = db.prepare(`
    INSERT INTO import_errors (import_id, row_num, reason, raw) VALUES (?, ?, ?, ?)
  `);
  db.transaction(() => {
    for (const e of errors) insert.run(importId, e.row_num ?? null, e.reason, e.raw || '');
  })();
}

export const importsRouter = Router();

importsRouter.get('/', requireRole('viewer'), (req, res) => {
  const { kind, source, status, q } = req.query;
  const clauses = ['1=1'];
  const params = {};
  if (kind && kind !== 'all') { clauses.push('l.kind = @kind'); params.kind = kind; }
  if (source && source !== 'all') { clauses.push('l.source = @source'); params.source = source; }
  if (status && status !== 'all') { clauses.push('l.status = @status'); params.status = status; }
  if (q) { clauses.push('l.filename LIKE @q'); params.q = `%${q}%`; }
  params.limit = Math.min(parseInt(req.query.limit) || 100, 500);
  params.offset = parseInt(req.query.offset) || 0;

  const rows = db.prepare(`
    SELECT l.*, u.email AS user_email,
      (SELECT COUNT(*) FROM import_errors e WHERE e.import_id = l.id) AS error_count
    FROM import_log l
    LEFT JOIN users u ON u.id = l.user_id
    WHERE ${clauses.join(' AND ')}
    ORDER BY l.id DESC LIMIT @limit OFFSET @offset
  `).all(params);
  res.json(rows);
});

importsRouter.get('/:id', requireRole('viewer'), (req, res) => {
  const row = db.prepare(`
    SELECT l.*, u.email AS user_email FROM import_log l
    LEFT JOIN users u ON u.id = l.user_id WHERE l.id = ?
  `).get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Unknown import.' });
  const errors = db.prepare(
    'SELECT row_num, reason, raw FROM import_errors WHERE import_id = ? ORDER BY row_num ASC'
  ).all(row.id);
  res.json({ ...row, errors });
});
