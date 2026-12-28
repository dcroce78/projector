// SQLite via Node's built-in node:sqlite (Node 22.5+): no native dependencies,
// so anyone can run their own copy with a plain node image.
// One database file per Plaid environment (projector-sandbox.db / projector-production.db).
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from './config.ts';

fs.mkdirSync(config.dataDir, { recursive: true });
export const db = new DatabaseSync(path.join(config.dataDir, `projector-${config.plaidEnv}.db`));

db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);

CREATE TABLE IF NOT EXISTS items (
  item_id          TEXT PRIMARY KEY,
  access_token_enc TEXT NOT NULL,
  institution_id   TEXT,
  institution_name TEXT,
  link_session_id  TEXT,
  cursor           TEXT,                -- /transactions/sync cursor, written only after a complete loop
  tx_status        TEXT,                -- transactions_update_status from the last sync
  error_code       TEXT,                -- e.g. ITEM_LOGIN_REQUIRED (needs reconnect)
  error_message    TEXT,
  product_notes    TEXT,                -- JSON: non-fatal per-product issues (liabilities/investments)
  created_at       TEXT NOT NULL,
  last_synced_at   TEXT
);

CREATE TABLE IF NOT EXISTS accounts (
  account_id            TEXT PRIMARY KEY,
  item_id               TEXT NOT NULL REFERENCES items(item_id) ON DELETE CASCADE,
  persistent_account_id TEXT,
  name                  TEXT,
  official_name         TEXT,
  mask                  TEXT,
  type                  TEXT,
  subtype               TEXT,
  current_balance       REAL,
  available_balance     REAL,
  credit_limit          REAL,
  currency              TEXT,
  updated_at            TEXT
);

CREATE TABLE IF NOT EXISTS transactions (
  transaction_id         TEXT PRIMARY KEY,
  item_id                TEXT NOT NULL REFERENCES items(item_id) ON DELETE CASCADE,
  account_id             TEXT NOT NULL,
  date                   TEXT NOT NULL,
  authorized_date        TEXT,
  amount                 REAL NOT NULL,  -- Plaid sign: positive = money out, negative = money in
  currency               TEXT,
  name                   TEXT,
  merchant_name          TEXT,
  pfc_primary            TEXT,
  pfc_detailed           TEXT,
  pfc_confidence         TEXT,
  pending                INTEGER NOT NULL DEFAULT 0,
  pending_transaction_id TEXT,
  payment_channel        TEXT,
  logo_url               TEXT
);
CREATE INDEX IF NOT EXISTS tx_date ON transactions(date);

CREATE TABLE IF NOT EXISTS liabilities (
  account_id TEXT PRIMARY KEY,
  item_id    TEXT NOT NULL REFERENCES items(item_id) ON DELETE CASCADE,
  kind       TEXT NOT NULL,              -- credit | student | mortgage | loan | line_of_credit
  data       TEXT NOT NULL               -- JSON of the Plaid liability object (fields are often null)
);

CREATE TABLE IF NOT EXISTS holdings (
  item_id     TEXT NOT NULL REFERENCES items(item_id) ON DELETE CASCADE,
  account_id  TEXT NOT NULL,
  security_id TEXT NOT NULL,
  name        TEXT,
  ticker      TEXT,
  type        TEXT,
  quantity    REAL,
  price       REAL,
  value       REAL,
  cost_basis  REAL,
  currency    TEXT,
  PRIMARY KEY (account_id, security_id)
);

-- User choices per account, kept apart from synced data so a sync never overwrites them.
-- hidden: 1 = hidden by the user, 0 = shown by the user, NULL = automatic
-- (automatic hides $0 accounts with no transactions).
CREATE TABLE IF NOT EXISTS account_prefs (
  account_id TEXT PRIMARY KEY,
  hidden     INTEGER
);

-- Real balances recorded on each sync (one row per account per day), so the net worth
-- chart becomes exact over time instead of reconstructed from transactions.
CREATE TABLE IF NOT EXISTS balance_snapshots (
  account_id TEXT NOT NULL,
  date       TEXT NOT NULL,
  balance    REAL,
  PRIMARY KEY (account_id, date)
);

-- Category fixes per merchant (Plaid leaves many as OTHER). key = normalized merchant name.
CREATE TABLE IF NOT EXISTS merchant_categories (
  merchant_key TEXT PRIMARY KEY,
  category     TEXT NOT NULL,           -- a Plaid personal_finance_category primary, e.g. FOOD_AND_DRINK
  source       TEXT NOT NULL,           -- 'reviewed' (bulk review) or 'user' (changed in the app)
  updated_at   TEXT NOT NULL
);

-- Asset class you chose for a ticker (stocks, bonds, cash, crypto, metals, other). Overrides the guess.
CREATE TABLE IF NOT EXISTS asset_classes (
  ticker     TEXT PRIMARY KEY,
  class      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Recurring bills: ones you add yourself, and detected ones you removed.
CREATE TABLE IF NOT EXISTS recurring_custom (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  label       TEXT NOT NULL,
  amount      REAL NOT NULL,             -- positive = bill (money out), negative = money in
  cadence     TEXT NOT NULL,             -- weekly | biweekly | monthly | quarterly | yearly
  anchor_date TEXT NOT NULL,             -- a date it happens (YYYY-MM-DD); repeats from there
  created_at  TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS recurring_dismissed (
  stream_key  TEXT PRIMARY KEY,
  label       TEXT,
  created_at  TEXT NOT NULL
);

-- Things you track by hand: a house, a car, or a loan that isn't connected.
CREATE TABLE IF NOT EXISTS manual_items (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  kind       TEXT NOT NULL,              -- home | car | other (assets) | loan (debt)
  name       TEXT NOT NULL,
  value      REAL NOT NULL,              -- always positive; kind decides asset vs debt
  updated_at TEXT NOT NULL
);

-- Link session telemetry: link_session_id / request_id are what Plaid support needs.
CREATE TABLE IF NOT EXISTS link_events (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  ts              TEXT NOT NULL,
  kind            TEXT NOT NULL,         -- success | exit | event
  event_name      TEXT,
  link_session_id TEXT,
  institution_id  TEXT,
  error_type      TEXT,
  error_code      TEXT,
  request_id      TEXT,
  data            TEXT
);
`);

// Columns added after the first release (ALTER TABLE has no IF NOT EXISTS in SQLite).
for (const [table, col, type] of [
  ['items', 'institution_color', 'TEXT'],
  ['items', 'institution_logo', 'TEXT'],
  ['items', 'institution_meta_at', 'TEXT'],
  ['account_prefs', 'credit_limit', 'REAL'], // your own limit when the bank doesn't share one
  ['account_prefs', 'loan_kind', 'TEXT'],
  ['account_prefs', 'nickname', 'TEXT'],
  // Debt plan: your interest rate / minimum payment when the lender doesn't share them
  ['account_prefs', 'apr_override', 'REAL'],
  ['account_prefs', 'min_override', 'REAL'],
  ['manual_items', 'rate', 'REAL'],
  ['manual_items', 'min_payment', 'REAL'],      // your name for the account (bank's name is kept)     // your loan category (mortgage, auto, ...); NULL = guess
  ['manual_items', 'loan_kind', 'TEXT'],
  // Metals and crypto: value = quantity × unit_price (prices entered by you for now; a live feed can fill unit_price later)
  ['manual_items', 'quantity', 'REAL'],
  ['manual_items', 'unit', 'TEXT'],          // oz (troy) | g | kg | coin
  ['manual_items', 'unit_price', 'REAL'],
  ['manual_items', 'symbol', 'TEXT'],        // gold | silver | platinum | palladium | BTC | ETH | ...
  // Per-kind extras as JSON: what you paid and when; for a home, the starting mortgage and the loan that pays it
  ['manual_items', 'details', 'TEXT'],
] as const) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!cols.some((c) => c.name === col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
}

export function getMeta(key: string): string | undefined {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined;
  return row?.value;
}
export function setMeta(key: string, value: string) {
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}

// Stable, non-PII id for this app's single user (Plaid's client_user_id).
export function clientUserId(): string {
  let id = getMeta('client_user_id');
  if (!id) {
    id = `projector-${crypto.randomUUID()}`;
    setMeta('client_user_id', id);
  }
  return id;
}

export function tx<T>(fn: () => T): T {
  db.exec('BEGIN');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export type ItemRow = {
  item_id: string;
  access_token_enc: string;
  institution_id: string | null;
  institution_name: string | null;
  cursor: string | null;
  tx_status: string | null;
  error_code: string | null;
  error_message: string | null;
  product_notes: string | null;
  created_at: string;
  last_synced_at: string | null;
  institution_meta_at?: string | null;
};
