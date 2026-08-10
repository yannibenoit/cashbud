import { parse } from 'csv-parse/sync';
import crypto from 'crypto';
import db from './db.js';
import { categorize } from './categorize.js';
import { logImport, logImportErrors, MAX_ROW_ERRORS } from './importlog.js';

// Candidate header names for each logical field (lowercased, accent-stripped).
// Includes French aliases since cashbud lists French banks as import sources.
const FIELD_ALIASES = {
  date:        ['date', 'transaction date', 'posted date', 'posting date', 'trans date', 'value date',
                 'date operation', "date d'operation", 'date valeur'],
  description: ['description', 'details', 'memo', 'narrative', 'payee', 'name', 'transaction', 'reference',
                 'libelle', 'designation', 'communication'],
  // Single signed amount column only — no separate debit/credit columns.
  // Expenses are negative, income is positive.
  amount:      ['amount', 'value', 'transaction amount', 'montant'],
};

function stripAccents(s) {
  return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function findColumn(headers, aliases) {
  const lower = headers.map((h) => stripAccents((h || '').toLowerCase().trim()));
  const norm = aliases.map(stripAccents);
  for (const alias of norm) {
    const idx = lower.findIndex((h) => h === alias);
    if (idx !== -1) return headers[idx];
  }
  // loose contains match
  for (const alias of norm) {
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

export function importCsv(buffer, {
  account = '',
  mapping = null,
  filename = '',
  source = 'local',
  sourceRef = '',
  userId = null,
} = {}) {
  const startedAt = Date.now();
  const provenance = { filename, account, kind: 'statement', source, source_ref: sourceRef, user_id: userId };

  let records, headers, dateCol, descCol, amountCol;
  try {
    records = parseRecords(buffer);
    headers = Object.keys(records[0]);

    const detected = detectMapping(headers);
    const overrides = mapping
      ? Object.fromEntries(Object.entries(mapping).filter(([, v]) => v !== undefined))
      : {};
    ({ dateCol, descCol, amountCol } = { ...detected, ...overrides });

    for (const [label, col] of Object.entries({ dateCol, descCol, amountCol })) {
      if (col && !headers.includes(col)) throw new Error(`Mapped ${label} "${col}" is not a column in this file.`);
    }

    if (!dateCol) throw new Error(`Could not find a date column. Headers: ${headers.join(', ')}`);
    if (!amountCol) throw new Error(`Could not find an amount column. Headers: ${headers.join(', ')}`);
  } catch (err) {
    logImport({ ...provenance, status: 'failed', error: err.message, duration_ms: Date.now() - startedAt });
    throw err;
  }

  const insert = db.prepare(`
    INSERT OR IGNORE INTO transactions (date, description, amount, category, account, hash)
    VALUES (@date, @description, @amount, @category, @account, @hash)
  `);

  let imported = 0, skipped = 0, failed = 0;
  const errors = [];

  const run = db.transaction((rows) => {
    rows.forEach((row, i) => {
      const date = parseDate(row[dateCol]);
      const description = descCol ? String(row[descCol] || '').trim() : '(no description)';
      const amount = parseAmount(row[amountCol]);

      if (!date || Number.isNaN(amount)) {
        failed++;
        if (errors.length < MAX_ROW_ERRORS) {
          errors.push({
            row_num: i + 2, // +1 for the header line, +1 because line numbers are 1-based
            reason: !date
              ? `Could not read a date from "${dateCol}": ${JSON.stringify(row[dateCol] ?? '')}`
              : `Could not read an amount from "${amountCol}": ${JSON.stringify(row[amountCol] ?? '')}`,
            raw: JSON.stringify(row),
          });
        }
        return;
      }

      const hash = crypto.createHash('sha1')
        .update(`${date}|${description}|${amount}|${account}`)
        .digest('hex');
      const category = categorize(description, amount);

      const res = insert.run({ date, description, amount, category, account, hash });
      if (res.changes > 0) imported++; else skipped++;
    });
  });

  run(records);

  const status = failed === records.length ? 'failed' : (failed > 0 ? 'partial' : 'ok');
  const importId = logImport({
    ...provenance,
    total: records.length, imported, skipped, failed, status,
    mapping: JSON.stringify({ dateCol, descCol, amountCol }),
    duration_ms: Date.now() - startedAt,
  });
  logImportErrors(importId, errors);

  return { importId, total: records.length, imported, skipped, failed,
           mapping: { dateCol, descCol, amountCol } };
}
