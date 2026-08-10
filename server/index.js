import express from 'express';
import multer from 'multer';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import db from './db.js';
import { importCsv, previewCsv } from './import.js';
import { categorize, CATEGORIES, PURCHASE_CATEGORIES } from './categorize.js';
import { attachUser, requireRole, authRouter } from './auth.js';
import { usersRouter } from './users.js';
import { purchasesRouter } from './purchases.js';
import { budgetsRouter, checkAndAlertBudgets } from './budgets.js';
import { importsRouter } from './importlog.js';
import { driveRouter } from './drive.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = express();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

const FR_BANKS = [
  'BNP Paribas', 'Société Générale', 'Crédit Agricole', 'LCL', 'Banque Populaire',
  "Caisse d'Épargne", 'Crédit Mutuel', 'La Banque Postale', 'CIC', 'Boursorama Banque',
  'Hello bank!', 'Fortuneo', 'ING France', 'Revolut', 'N26', 'Monabanq', 'Autre',
];

app.use(express.json());
app.use(attachUser);
app.use(express.static(join(__dirname, '..', 'public')));

app.use('/api', authRouter);
app.use('/api/users', requireRole('admin'), usersRouter);
app.use('/api/purchases', purchasesRouter);
app.use('/api/budgets', budgetsRouter);
app.use('/api/imports', importsRouter);
app.use('/api/drive', driveRouter);

// --- Import a bank statement CSV ---

// Wizard step 1: parse the file and return headers, a data preview, and an
// auto-detected column mapping — nothing is imported yet.
app.post('/api/import/preview', requireRole('editor'), upload.single('file'), (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded.' });
    res.json(previewCsv(req.file.buffer));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Wizard step 2: import using the mapping the user confirmed (or adjusted).
app.post('/api/import', requireRole('editor'), upload.single('file'), (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded.' });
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
    const result = importCsv(req.file.buffer, {
      account, mapping, filename: req.file.originalname, source: 'local', userId: req.user.id,
    });
    res.json(result);
    checkAndAlertBudgets().catch((err) => console.error('[budgets] alert sweep failed:', err));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// --- Accounts ---
app.get('/api/banks', requireRole('viewer'), (req, res) => res.json(FR_BANKS));

app.get('/api/accounts', requireRole('viewer'), (req, res) => {
  res.json(db.prepare('SELECT * FROM accounts ORDER BY name ASC').all());
});
app.post('/api/accounts', requireRole('editor'), (req, res) => {
  const { name, bank } = req.body;
  if (!name || !name.trim()) return res.status(400).json({ error: 'name required' });
  if (bank && !FR_BANKS.includes(bank)) return res.status(400).json({ error: 'Invalid bank.' });
  const identifier = (req.body.identifier || name).trim().toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (!identifier) return res.status(400).json({ error: 'identifier required' });
  const existing = db.prepare('SELECT id FROM accounts WHERE identifier = ?').get(identifier);
  if (existing) return res.status(409).json({ error: 'An account with that identifier already exists.' });
  const info = db.prepare('INSERT INTO accounts (identifier, name, bank) VALUES (?, ?, ?)')
    .run(identifier, name.trim(), (bank || '').trim());
  res.json({ id: info.lastInsertRowid, identifier, name: name.trim(), bank: (bank || '').trim() });
});
app.delete('/api/accounts/:id', requireRole('editor'), (req, res) => {
  db.prepare('DELETE FROM accounts WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

// --- List available months (YYYY-MM) ---
app.get('/api/months', requireRole('viewer'), (req, res) => {
  const rows = db.prepare(`
    SELECT substr(date,1,7) AS month, COUNT(*) AS count
    FROM transactions GROUP BY month ORDER BY month DESC
  `).all();
  res.json(rows);
});

// --- Dashboard summary for a given month (or 'all') ---
app.get('/api/summary', requireRole('viewer'), (req, res) => {
  const month = req.query.month || 'all';
  const where = month === 'all' ? '1=1' : `substr(date,1,7) = @month`;
  const params = month === 'all' ? {} : { month };

  const totals = db.prepare(`
    SELECT
      COALESCE(SUM(CASE WHEN amount > 0 THEN amount END), 0) AS income,
      COALESCE(SUM(CASE WHEN amount < 0 THEN -amount END), 0) AS expenses,
      COUNT(*) AS count
    FROM transactions WHERE ${where}
  `).get(params);

  const byCategory = db.prepare(`
    SELECT category, SUM(-amount) AS total, COUNT(*) AS count
    FROM transactions
    WHERE ${where} AND amount < 0
    GROUP BY category ORDER BY total DESC
  `).all(params);

  const trend = db.prepare(`
    SELECT substr(date,1,7) AS month,
      COALESCE(SUM(CASE WHEN amount > 0 THEN amount END), 0) AS income,
      COALESCE(SUM(CASE WHEN amount < 0 THEN -amount END), 0) AS expenses
    FROM transactions GROUP BY month ORDER BY month ASC
  `).all();

  const topMerchants = db.prepare(`
    SELECT description, SUM(-amount) AS total, COUNT(*) AS count
    FROM transactions
    WHERE ${where} AND amount < 0
    GROUP BY description ORDER BY total DESC LIMIT 8
  `).all(params);

  res.json({
    month,
    income: totals.income,
    expenses: totals.expenses,
    net: totals.income - totals.expenses,
    count: totals.count,
    byCategory,
    trend,
    topMerchants,
  });
});

// --- List transactions (filterable) ---
app.get('/api/transactions', requireRole('viewer'), (req, res) => {
  const { month, category, search, limit = 200 } = req.query;
  const clauses = ['1=1'];
  const params = {};
  if (month && month !== 'all') { clauses.push('substr(date,1,7) = @month'); params.month = month; }
  if (category && category !== 'all') { clauses.push('category = @category'); params.category = category; }
  if (search) { clauses.push('description LIKE @search'); params.search = `%${search}%`; }
  params.limit = Math.min(parseInt(limit) || 200, 1000);

  const rows = db.prepare(`
    SELECT * FROM transactions WHERE ${clauses.join(' AND ')}
    ORDER BY date DESC, id DESC LIMIT @limit
  `).all(params);
  res.json(rows);
});

// --- Update a transaction's category ---
app.patch('/api/transactions/:id', requireRole('editor'), (req, res) => {
  const { category } = req.body;
  if (!category) return res.status(400).json({ error: 'category required' });
  db.prepare('UPDATE transactions SET category = ? WHERE id = ?').run(category, req.params.id);
  res.json({ ok: true });
  checkAndAlertBudgets().catch((err) => console.error('[budgets] alert sweep failed:', err));
});

// --- Delete a transaction ---
app.delete('/api/transactions/:id', requireRole('editor'), (req, res) => {
  db.prepare('DELETE FROM transactions WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
  checkAndAlertBudgets().catch((err) => console.error('[budgets] alert sweep failed:', err));
});

// --- Categories list ---
app.get('/api/categories', requireRole('viewer'), (req, res) => res.json(CATEGORIES));
app.get('/api/purchase-categories', requireRole('viewer'), (req, res) => res.json(PURCHASE_CATEGORIES));

// --- Rules: create a keyword->category rule and reapply ---
app.get('/api/rules', requireRole('viewer'), (req, res) => {
  res.json(db.prepare('SELECT * FROM rules ORDER BY id DESC').all());
});
app.post('/api/rules', requireRole('editor'), (req, res) => {
  const { keyword, category, apply } = req.body;
  if (!keyword || !category) return res.status(400).json({ error: 'keyword and category required' });
  db.prepare('INSERT INTO rules (keyword, category) VALUES (?, ?)').run(keyword.trim(), category);
  let updated = 0;
  if (apply) {
    const rows = db.prepare("SELECT id, description FROM transactions WHERE description LIKE ?")
      .all(`%${keyword.trim()}%`);
    const upd = db.prepare('UPDATE transactions SET category = ? WHERE id = ?');
    const tx = db.transaction(() => { for (const r of rows) { upd.run(category, r.id); updated++; } });
    tx();
  }
  res.json({ ok: true, updated });
  if (updated > 0) checkAndAlertBudgets().catch((err) => console.error('[budgets] alert sweep failed:', err));
});
app.delete('/api/rules/:id', requireRole('editor'), (req, res) => {
  db.prepare('DELETE FROM rules WHERE id = ?').run(req.params.id);
  res.json({ ok: true });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`\n  💰 cashbud running at http://localhost:${PORT}\n`));
