import { parse } from 'csv-parse/sync';
import crypto from 'crypto';
import db from './db.js';
import { categorize } from './categorize.js';

// Candidate header names for each logical field (lowercased).
const FIELD_ALIASES = {
  date:        ['date', 'transaction date', 'posted date', 'posting date', 'trans date', 'value date'],
  description: ['description', 'details', 'memo', 'narrative', 'payee', 'name', 'transaction', 'reference'],
  amount:      ['amount', 'value', 'transaction amount'],
  debit:       ['debit', 'withdrawal', 'withdrawals', 'money out', 'paid out', 'outflow'],
  credit:      ['credit', 'deposit', 'deposits', 'money in', 'paid in', 'inflow'],
};

function findColumn(headers, aliases) {
  const lower = headers.map((h) => (h || '').toLowerCase().trim());
  for (const alias of aliases) {
    const idx = lower.findIndex((h) => h === alias);
    if (idx !== -1) return headers[idx];
  }
  // loose contains match
  for (const alias of aliases) {
    const idx = lower.findIndex((h) => h.includes(alias));
    if (idx !== -1) return headers[idx];
  }
  return null;
}

function parseAmount(raw) {
  if (raw == null) return NaN;
  let s = String(raw).trim();
  if (!s) return NaN;
  let negative = false;
  if (/^\(.*\)$/.test(s)) { negative = true; s = s.slice(1, -1); } // (123.45)
  s = s.replace(/[^0-9.,-]/g, '');       // strip currency symbols/spaces
  const lastComma = s.lastIndexOf(',');
  const lastDot = s.lastIndexOf('.');
  if (lastComma !== -1 && lastDot !== -1) {
    // Whichever separator appears last is the decimal separator.
    if (lastComma > lastDot) s = s.replace(/\./g, '').replace(',', '.'); // 2.500,00 (EU)
    else s = s.replace(/,/g, '');                                        // 1,234.56 (US)
  } else if (lastComma !== -1) {
    // Only commas: decimal if it looks like ,dd at the end, else thousands
    s = /,\d{1,2}$/.test(s) ? s.replace(',', '.') : s.replace(/,/g, '');
  }
  let n = parseFloat(s);
  if (Number.isNaN(n)) return NaN;
  if (negative) n = -Math.abs(n);
  return n;
}

function parseDate(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  // ISO already
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  // DD/MM/YYYY or MM/DD/YYYY or with -
  const m = s.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})/);
  if (m) {
    let [, a, b, y] = m;
    if (y.length === 2) y = '20' + y;
    // Heuristic: if first part > 12 it's a day (DD/MM), else assume MM/DD (US)
    let day, month;
    if (parseInt(a) > 12) { day = a; month = b; }
    else { month = a; day = b; }
    return `${y}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
  }
  const d = new Date(s);
  if (!Number.isNaN(d.getTime())) return d.toISOString().slice(0, 10);
  return null;
}

function detectDelimiter(text) {
  const firstLine = text.split(/\r?\n/)[0] || '';
  const counts = { ',': 0, ';': 0, '\t': 0, '|': 0 };
  for (const ch of firstLine) if (ch in counts) counts[ch]++;
  return Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0];
}

function parseRecords(buffer) {
  const text = buffer.toString('utf8').replace(/^\uFEFF/, '');
  const records = parse(text, {
    columns: true,
    skip_empty_lines: true,
    relax_column_count: true,
    trim: true,
    delimiter: detectDelimiter(text),
  });
  if (!records.length) throw new Error('No rows found in CSV.');
  return records;
}

function detectMapping(headers) {
  return {
    dateCol: findColumn(headers, FIELD_ALIASES.date),
    descCol: findColumn(headers, FIELD_ALIASES.description),
    amountCol: findColumn(headers, FIELD_ALIASES.amount),
    debitCol: findColumn(headers, FIELD_ALIASES.debit),
    creditCol: findColumn(headers, FIELD_ALIASES.credit),
  };
}

// Column-mapping wizard step: parse the file and return headers, a preview
// of the first rows, and an auto-detected mapping the user can confirm or
// override before anything is actually imported.
export function previewCsv(buffer) {
  const records = parseRecords(buffer);
  const headers = Object.keys(records[0]);
  return {
    headers,
    rows: records.slice(0, 8),
    total: records.length,
    suggested: detectMapping(headers),
  };
}

export function importCsv(buffer, account = '', mapping = null) {
  const records = parseRecords(buffer);
  const headers = Object.keys(records[0]);

  const detected = detectMapping(headers);
  const overrides = mapping
    ? Object.fromEntries(Object.entries(mapping).filter(([, v]) => v !== undefined))
    : {};
  const { dateCol, descCol, amountCol, debitCol, creditCol } = { ...detected, ...overrides };

  for (const [label, col] of Object.entries({ dateCol, descCol, amountCol, debitCol, creditCol })) {
    if (col && !headers.includes(col)) throw new Error(`Mapped ${label} "${col}" is not a column in this file.`);
  }

  if (!dateCol) throw new Error(`Could not find a date column. Headers: ${headers.join(', ')}`);
  if (!amountCol && !debitCol && !creditCol) {
    throw new Error(`Could not find amount/debit/credit columns. Headers: ${headers.join(', ')}`);
  }

  const insert = db.prepare(`
    INSERT OR IGNORE INTO transactions (date, description, amount, category, account, hash)
    VALUES (@date, @description, @amount, @category, @account, @hash)
  `);

  let imported = 0, skipped = 0, failed = 0;

  const run = db.transaction((rows) => {
    for (const row of rows) {
      const date = parseDate(row[dateCol]);
      const description = descCol ? String(row[descCol] || '').trim() : '(no description)';

      let amount;
      if (amountCol) {
        amount = parseAmount(row[amountCol]);
      } else {
        const debit = parseAmount(row[debitCol]) || 0;
        const credit = parseAmount(row[creditCol]) || 0;
        amount = credit - Math.abs(debit);
      }

      if (!date || Number.isNaN(amount)) { failed++; continue; }

      const hash = crypto.createHash('sha1')
        .update(`${date}|${description}|${amount}|${account}`)
        .digest('hex');
      const category = categorize(description, amount);

      const res = insert.run({ date, description, amount, category, account, hash });
      if (res.changes > 0) imported++; else skipped++;
    }
  });

  run(records);
  return { total: records.length, imported, skipped, failed,
           mapping: { dateCol, descCol, amountCol, debitCol, creditCol } };
}
