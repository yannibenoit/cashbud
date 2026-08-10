import Database from 'better-sqlite3';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const db = new Database(process.env.DB_PATH || join(__dirname, '..', 'cashbud.db'));

db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS transactions (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    date        TEXT NOT NULL,        -- ISO YYYY-MM-DD
    description TEXT NOT NULL,
    amount      REAL NOT NULL,        -- negative = expense, positive = income
    category    TEXT NOT NULL DEFAULT 'Uncategorized',
    account     TEXT DEFAULT '',
    hash        TEXT UNIQUE,          -- dedupe key
    created_at  TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS rules (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    keyword  TEXT NOT NULL,
    category TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_tx_date ON transactions(date);
  CREATE INDEX IF NOT EXISTS idx_tx_category ON transactions(category);

  CREATE TABLE IF NOT EXISTS import_log (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    filename    TEXT DEFAULT '',
    account     TEXT DEFAULT '',
    total       INTEGER NOT NULL DEFAULT 0,
    imported    INTEGER NOT NULL DEFAULT 0,
    skipped     INTEGER NOT NULL DEFAULT 0,
    failed      INTEGER NOT NULL DEFAULT 0,
    status      TEXT NOT NULL DEFAULT 'ok',        -- ok | partial | failed
    kind        TEXT NOT NULL DEFAULT 'statement', -- statement | receipt
    source      TEXT NOT NULL DEFAULT 'local',     -- local | gdrive | gdrive_link
    source_ref  TEXT DEFAULT '',                   -- Drive file id, share URL, or purchase:<id>
    user_id     INTEGER REFERENCES users(id),
    error       TEXT DEFAULT '',                   -- top-level failure message
    mapping     TEXT DEFAULT '',                   -- JSON of the column mapping used
    duration_ms INTEGER,
    created_at  TEXT DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_import_log_created ON import_log(created_at);

  -- Per-row rejections for an import, so the Imports view can show exactly which
  -- lines were dropped and why. Capped per import by MAX_ROW_ERRORS in importlog.js.
  CREATE TABLE IF NOT EXISTS import_errors (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    import_id INTEGER NOT NULL REFERENCES import_log(id) ON DELETE CASCADE,
    row_num   INTEGER,              -- 1-based line in the source file, header counted
    reason    TEXT NOT NULL,
    raw       TEXT DEFAULT ''       -- JSON of the offending row
  );
  CREATE INDEX IF NOT EXISTS idx_import_errors_import ON import_errors(import_id);

  -- Per-user Google Drive grant (separate from Google sign-in, which stores no tokens).
  CREATE TABLE IF NOT EXISTS google_tokens (
    user_id       INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    refresh_token TEXT NOT NULL,
    email         TEXT DEFAULT '',
    scope         TEXT DEFAULT '',
    connected_at  TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    role          TEXT NOT NULL CHECK(role IN ('viewer','editor','admin')),
    first_name    TEXT DEFAULT '',
    last_name     TEXT DEFAULT '',
    avatar        TEXT DEFAULT '',
    google_id     TEXT UNIQUE,
    created_at    TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS sessions (
    id         TEXT PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT DEFAULT (datetime('now')),
    expires_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

  CREATE TABLE IF NOT EXISTS app_settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS accounts (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    identifier TEXT NOT NULL UNIQUE,
    name       TEXT NOT NULL,
    bank       TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS purchases (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    shop_name   TEXT NOT NULL DEFAULT '',
    date        TEXT,
    total       REAL,
    raw_text    TEXT DEFAULT '',
    source_type TEXT DEFAULT '',
    created_at  TEXT DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS purchase_items (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    purchase_id INTEGER NOT NULL REFERENCES purchases(id) ON DELETE CASCADE,
    description TEXT NOT NULL,
    category    TEXT NOT NULL DEFAULT 'Uncategorized',
    price       REAL NOT NULL DEFAULT 0,
    quantity    REAL NOT NULL DEFAULT 1
  );
  CREATE INDEX IF NOT EXISTS idx_purchase_items_purchase ON purchase_items(purchase_id);

  CREATE TABLE IF NOT EXISTS budgets (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    category    TEXT NOT NULL,
    period      TEXT NOT NULL CHECK(period IN ('weekly','monthly','yearly')),
    amount_type TEXT NOT NULL DEFAULT 'fixed' CHECK(amount_type IN ('fixed','percent_income')),
    amount      REAL NOT NULL,
    created_at  TEXT DEFAULT (datetime('now')),
    UNIQUE(user_id, category, period)
  );
  CREATE INDEX IF NOT EXISTS idx_budgets_user ON budgets(user_id);

  CREATE TABLE IF NOT EXISTS budget_alerts (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    budget_id    INTEGER NOT NULL REFERENCES budgets(id) ON DELETE CASCADE,
    period_key   TEXT NOT NULL,
    triggered_at TEXT DEFAULT (datetime('now')),
    UNIQUE(budget_id, period_key)
  );
`);

// Migration: accounts.bank was added after the initial accounts table shipped.
try { db.exec("ALTER TABLE accounts ADD COLUMN bank TEXT DEFAULT ''"); } catch { /* column already exists */ }

// Migration: users profile fields + Google linkage, added after the initial users table shipped.
for (const stmt of [
  "ALTER TABLE users ADD COLUMN first_name TEXT DEFAULT ''",
  "ALTER TABLE users ADD COLUMN last_name TEXT DEFAULT ''",
  "ALTER TABLE users ADD COLUMN avatar TEXT DEFAULT ''",
  "ALTER TABLE users ADD COLUMN google_id TEXT UNIQUE",
]) {
  try { db.exec(stmt); } catch { /* column already exists */ }
}

// Migration: per-user budget email alert opt-in, added after the initial users table shipped.
try { db.exec("ALTER TABLE users ADD COLUMN notify_email INTEGER NOT NULL DEFAULT 0"); } catch { /* column already exists */ }

// Migration: import provenance + diagnostics, added when imports gained cloud sources and
// their own activity log. Pre-existing rows are all local bank statements, which is exactly
// what the defaults say. user_id must default to NULL — SQLite refuses ADD COLUMN with a
// foreign key and a non-NULL default.
for (const stmt of [
  "ALTER TABLE import_log ADD COLUMN kind TEXT NOT NULL DEFAULT 'statement'",
  "ALTER TABLE import_log ADD COLUMN source TEXT NOT NULL DEFAULT 'local'",
  "ALTER TABLE import_log ADD COLUMN source_ref TEXT DEFAULT ''",
  "ALTER TABLE import_log ADD COLUMN user_id INTEGER REFERENCES users(id)",
  "ALTER TABLE import_log ADD COLUMN error TEXT DEFAULT ''",
  "ALTER TABLE import_log ADD COLUMN mapping TEXT DEFAULT ''",
  "ALTER TABLE import_log ADD COLUMN duration_ms INTEGER",
]) {
  try { db.exec(stmt); } catch { /* column already exists */ }
}

export default db;
