import { Router } from 'express';
import multer from 'multer';
import db from './db.js';
import { extractReceiptText, parseReceipt } from './receipts.js';
import { PURCHASE_CATEGORIES } from './categorize.js';
import { requireRole } from './auth.js';
import { logImport } from './importlog.js';

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } });

export const purchasesRouter = Router();

// Review step: extract + parse a receipt without saving anything yet.
purchasesRouter.post('/extract', requireRole('editor'), upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded.' });
    const { text, sourceType } = await extractReceiptText(req.file.buffer, req.file.mimetype);
    const parsed = parseReceipt(text);
    res.json({ ...parsed, rawText: text, sourceType });
  } catch (err) {
    // Only failures are logged here: a successful extraction is still just a proposal the
    // user can discard in the review panel, so it is POST / below that logs the import.
    if (req.file) {
      logImport({
        kind: 'receipt', status: 'failed', filename: req.file.originalname,
        error: err.message, user_id: req.user.id,
      });
    }
    res.status(400).json({ error: err.message });
  }
});

purchasesRouter.get('/', requireRole('viewer'), (req, res) => {
  const rows = db.prepare(`
    SELECT p.*, COUNT(i.id) AS item_count, COALESCE(SUM(i.price * i.quantity), p.total) AS computed_total
    FROM purchases p LEFT JOIN purchase_items i ON i.purchase_id = p.id
    GROUP BY p.id ORDER BY COALESCE(p.date, p.created_at) DESC, p.id DESC
  `).all();
  res.json(rows);
});

purchasesRouter.get('/:id', requireRole('viewer'), (req, res) => {
  const purchase = db.prepare('SELECT * FROM purchases WHERE id = ?').get(req.params.id);
  if (!purchase) return res.status(404).json({ error: 'Purchase not found' });
  const items = db.prepare('SELECT * FROM purchase_items WHERE purchase_id = ? ORDER BY id ASC').all(req.params.id);
  res.json({ ...purchase, items });
});

// Save a (possibly hand-edited) reviewed extraction as a real purchase.
purchasesRouter.post('/', requireRole('editor'), (req, res) => {
  const { shop_name, date, total, items } = req.body;
  if (!shop_name || !shop_name.trim()) return res.status(400).json({ error: 'shop_name required' });
  if (!Array.isArray(items) || items.length === 0) return res.status(400).json({ error: 'At least one item is required.' });
  for (const it of items) {
    if (!it.description || !it.description.trim()) return res.status(400).json({ error: 'Each item needs a description.' });
    if (typeof it.price !== 'number' || Number.isNaN(it.price)) return res.status(400).json({ error: 'Each item needs a numeric price.' });
  }

  const insertPurchase = db.prepare('INSERT INTO purchases (shop_name, date, total, raw_text, source_type) VALUES (?, ?, ?, ?, ?)');
  const insertItem = db.prepare('INSERT INTO purchase_items (purchase_id, description, category, price, quantity) VALUES (?, ?, ?, ?, ?)');

  const run = db.transaction(() => {
    const info = insertPurchase.run(shop_name.trim(), date || null, typeof total === 'number' ? total : null,
      req.body.raw_text || '', req.body.source_type || '');
    for (const it of items) {
      insertItem.run(info.lastInsertRowid, it.description.trim(), it.category || 'Uncategorized', it.price, it.quantity || 1);
    }
    return info.lastInsertRowid;
  });

  const id = run();
  logImport({
    kind: 'receipt', status: 'ok',
    filename: req.body.filename || `${shop_name.trim()} receipt`,
    account: shop_name.trim(),
    total: items.length, imported: items.length,
    source_ref: `purchase:${id}`, user_id: req.user.id,
  });
  res.json({ id });
});

purchasesRouter.patch('/:id', requireRole('editor'), (req, res) => {
  const purchase = db.prepare('SELECT * FROM purchases WHERE id = ?').get(req.params.id);
  if (!purchase) return res.status(404).json({ error: 'Purchase not found' });
  const { shop_name, date, total } = req.body;
  if (shop_name !== undefined) db.prepare('UPDATE purchases SET shop_name = ? WHERE id = ?').run(shop_name.trim(), req.params.id);
  if (date !== undefined) db.prepare('UPDATE purchases SET date = ? WHERE id = ?').run(date || null, req.params.id);
  if (total !== undefined) db.prepare('UPDATE purchases SET total = ? WHERE id = ?').run(total, req.params.id);
  res.json({ ok: true });
});

purchasesRouter.delete('/:id', requireRole('editor'), (req, res) => {
  db.prepare('DELETE FROM purchases WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

purchasesRouter.patch('/:id/items/:itemId', requireRole('editor'), (req, res) => {
  const item = db.prepare('SELECT * FROM purchase_items WHERE id = ? AND purchase_id = ?').get(req.params.itemId, req.params.id);
  if (!item) return res.status(404).json({ error: 'Item not found' });
  const { description, category, price, quantity } = req.body;
  if (category !== undefined && !PURCHASE_CATEGORIES.includes(category)) return res.status(400).json({ error: 'Invalid category' });
  if (description !== undefined) db.prepare('UPDATE purchase_items SET description = ? WHERE id = ?').run(description.trim(), item.id);
  if (category !== undefined) db.prepare('UPDATE purchase_items SET category = ? WHERE id = ?').run(category, item.id);
  if (price !== undefined) db.prepare('UPDATE purchase_items SET price = ? WHERE id = ?').run(price, item.id);
  if (quantity !== undefined) db.prepare('UPDATE purchase_items SET quantity = ? WHERE id = ?').run(quantity, item.id);
  res.json({ ok: true });
});

purchasesRouter.post('/:id/items', requireRole('editor'), (req, res) => {
  const purchase = db.prepare('SELECT id FROM purchases WHERE id = ?').get(req.params.id);
  if (!purchase) return res.status(404).json({ error: 'Purchase not found' });
  const { description, category, price, quantity } = req.body;
  if (!description || !description.trim()) return res.status(400).json({ error: 'description required' });
  const info = db.prepare('INSERT INTO purchase_items (purchase_id, description, category, price, quantity) VALUES (?, ?, ?, ?, ?)')
    .run(req.params.id, description.trim(), category || 'Uncategorized', price || 0, quantity || 1);
  res.json({ id: info.lastInsertRowid });
});

purchasesRouter.delete('/:id/items/:itemId', requireRole('editor'), (req, res) => {
  db.prepare('DELETE FROM purchase_items WHERE id = ? AND purchase_id = ?').run(req.params.itemId, req.params.id);
  res.json({ ok: true });
});
