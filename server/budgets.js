import { Router } from 'express';
import db from './db.js';
import { requireRole } from './auth.js';
import { CATEGORIES } from './categorize.js';
import { sendBudgetAlertEmail } from './notify.js';

const PERIODS = ['weekly', 'monthly', 'yearly'];
const AMOUNT_TYPES = ['fixed', 'percent_income'];
const BUDGET_CATEGORIES = ['All', ...CATEGORIES];

const pad = (n) => String(n).padStart(2, '0');
const fmtDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

function isoWeek(date) {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((d - yearStart) / 86400000) + 1) / 7);
  return { isoYear: d.getUTCFullYear(), weekNo };
}

// Dedupe key for a budget's current period, e.g. '2026-08' (monthly),
// '2026-W32' (weekly, ISO week), '2026' (yearly).
export function periodKey(period, date = new Date()) {
  if (period === 'weekly') {
    const { isoYear, weekNo } = isoWeek(date);
    return `${isoYear}-W${pad(weekNo)}`;
  }
  if (period === 'yearly') return String(date.getFullYear());
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}`;
}

// Calendar-date bounds (YYYY-MM-DD, inclusive) for the period containing `date`.
export function periodRange(period, date = new Date()) {
  if (period === 'weekly') {
    const day = (date.getDay() + 6) % 7; // days since Monday
    const start = new Date(date); start.setDate(date.getDate() - day); start.setHours(0, 0, 0, 0);
    const end = new Date(start); end.setDate(start.getDate() + 6);
    return { start: fmtDate(start), end: fmtDate(end) };
  }
  if (period === 'yearly') {
    return { start: `${date.getFullYear()}-01-01`, end: `${date.getFullYear()}-12-31` };
  }
  const start = new Date(date.getFullYear(), date.getMonth(), 1);
  const end = new Date(date.getFullYear(), date.getMonth() + 1, 0);
  return { start: fmtDate(start), end: fmtDate(end) };
}

function spendFor(category, range) {
  const row = category === 'All'
    ? db.prepare('SELECT COALESCE(SUM(-amount),0) AS spend FROM transactions WHERE amount < 0 AND date >= ? AND date <= ?')
        .get(range.start, range.end)
    : db.prepare('SELECT COALESCE(SUM(-amount),0) AS spend FROM transactions WHERE amount < 0 AND category = ? AND date >= ? AND date <= ?')
        .get(category, range.start, range.end);
  return row.spend;
}

function incomeFor(range) {
  const row = db.prepare('SELECT COALESCE(SUM(amount),0) AS income FROM transactions WHERE amount > 0 AND date >= ? AND date <= ?')
    .get(range.start, range.end);
  return row.income;
}

// Resolves a budget's dollar threshold for the given period range. For
// percent_income budgets with no income yet in the period, the effective
// threshold is 0 — any spend at all trips it.
function effectiveAmount(budget, range) {
  if (budget.amount_type === 'percent_income') return incomeFor(range) * (budget.amount / 100);
  return budget.amount;
}

export function listBudgetsWithSpend(userId) {
  const budgets = db.prepare('SELECT * FROM budgets WHERE user_id = ? ORDER BY created_at DESC').all(userId);
  const now = new Date();
  return budgets.map((b) => {
    const range = periodRange(b.period, now);
    const spend = spendFor(b.category, range);
    const effective_amount = effectiveAmount(b, range);
    const pct = effective_amount > 0 ? spend / effective_amount : (spend > 0 ? 1 : 0);
    return { ...b, spend, effective_amount, pct };
  });
}

// Sweeps every user's budgets and emails whoever opted in the first time a
// budget crosses its threshold in a given period. budget_alerts' UNIQUE
// constraint is the dedupe mechanism, so a period only ever fires once.
export async function checkAndAlertBudgets() {
  const budgets = db.prepare('SELECT * FROM budgets').all();
  const now = new Date();
  const insertAlert = db.prepare('INSERT INTO budget_alerts (budget_id, period_key) VALUES (?, ?)');

  for (const budget of budgets) {
    const range = periodRange(budget.period, now);
    const spend = spendFor(budget.category, range);
    const effective_amount = effectiveAmount(budget, range);
    const tripped = effective_amount > 0 ? spend >= effective_amount : spend > 0;
    if (!tripped) continue;

    try {
      insertAlert.run(budget.id, periodKey(budget.period, now));
    } catch {
      continue; // already alerted for this budget/period
    }

    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(budget.user_id);
    if (user && user.notify_email) {
      await sendBudgetAlertEmail(user, budget, spend, effective_amount);
    }
  }
}

export const budgetsRouter = Router();

budgetsRouter.get('/', requireRole('viewer'), (req, res) => {
  res.json(listBudgetsWithSpend(req.user.id));
});

budgetsRouter.post('/', requireRole('viewer'), (req, res) => {
  const { category, period, amount_type = 'fixed', amount } = req.body;
  if (!BUDGET_CATEGORIES.includes(category)) return res.status(400).json({ error: 'Invalid category' });
  if (!PERIODS.includes(period)) return res.status(400).json({ error: 'Invalid period' });
  if (!AMOUNT_TYPES.includes(amount_type)) return res.status(400).json({ error: 'Invalid amount type' });
  const amt = Number(amount);
  if (!Number.isFinite(amt) || amt <= 0) return res.status(400).json({ error: 'amount must be a positive number' });
  if (amount_type === 'percent_income' && amt > 100) return res.status(400).json({ error: 'Percent of income must be 100 or less' });

  const existing = db.prepare('SELECT id FROM budgets WHERE user_id = ? AND category = ? AND period = ?')
    .get(req.user.id, category, period);
  if (existing) return res.status(409).json({ error: `You already have a ${period} budget for ${category}.` });

  const info = db.prepare('INSERT INTO budgets (user_id, category, period, amount_type, amount) VALUES (?, ?, ?, ?, ?)')
    .run(req.user.id, category, period, amount_type, amt);
  res.json({ id: info.lastInsertRowid });
});

budgetsRouter.patch('/:id', requireRole('viewer'), (req, res) => {
  const budget = db.prepare('SELECT * FROM budgets WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
  if (!budget) return res.status(404).json({ error: 'Budget not found' });

  const { amount_type, amount } = req.body;
  const nextType = amount_type !== undefined ? amount_type : budget.amount_type;
  if (!AMOUNT_TYPES.includes(nextType)) return res.status(400).json({ error: 'Invalid amount type' });

  if (amount !== undefined) {
    const amt = Number(amount);
    if (!Number.isFinite(amt) || amt <= 0) return res.status(400).json({ error: 'amount must be a positive number' });
    if (nextType === 'percent_income' && amt > 100) return res.status(400).json({ error: 'Percent of income must be 100 or less' });
    db.prepare('UPDATE budgets SET amount = ? WHERE id = ?').run(amt, budget.id);
  }
  if (amount_type !== undefined) db.prepare('UPDATE budgets SET amount_type = ? WHERE id = ?').run(amount_type, budget.id);

  res.json({ ok: true });
});

budgetsRouter.delete('/:id', requireRole('viewer'), (req, res) => {
  const budget = db.prepare('SELECT id FROM budgets WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
  if (!budget) return res.status(404).json({ error: 'Budget not found' });
  db.prepare('DELETE FROM budgets WHERE id = ?').run(budget.id);
  res.json({ ok: true });
});
