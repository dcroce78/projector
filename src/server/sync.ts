// Pulls data for each linked Item, one Item at a time and one call at a time
// (Plaid rate limits are per Item and per endpoint).
//
// No webhooks yet (the app is LAN-only, with no public HTTPS address), so syncing runs when
// the dashboard is opened (throttled) and from the Refresh button. Recorded in PLAID_PLAN.md
// as a task to move to webhooks.
import type { Transaction, AccountBase } from 'plaid/legacy';
import { PersonalFinanceCategoryVersion } from 'plaid/legacy';
import { db, tx, type ItemRow } from './db.ts';
import { decrypt } from './crypto.ts';
import { plaid, plaidError, describeError, withRetry } from './plaid.ts';

const now = () => new Date().toISOString();

// Errors that mean the bank connection needs the user (shown as "Reconnect").
const NEEDS_USER = new Set([
  'ITEM_LOGIN_REQUIRED',
  'INVALID_CREDENTIALS',
  'ITEM_LOCKED',
  'ACCESS_NOT_GRANTED',
  'PENDING_EXPIRATION',
  'PENDING_DISCONNECT',
  'USER_PERMISSION_REVOKED',
]);

let running: Promise<SyncResult[]> | null = null;

export type SyncResult = { item_id: string; ok: boolean; added: number; modified: number; removed: number; error?: string };

// Live progress of the current (or last) sync, for the top bar: per connection
// waiting -> syncing -> ok | error, plus how many new transactions came in.
export type SyncProgress = {
  running: boolean;
  startedAt: string | null;
  order: string[];
  state: Record<string, { status: 'waiting' | 'syncing' | 'ok' | 'error'; added?: number; error?: string }>;
};
export const progress: SyncProgress = { running: false, startedAt: null, order: [], state: {} };

// Only one sync at a time across the whole app; concurrent callers share the same run.
export function syncAll(itemIds?: string[]): Promise<SyncResult[]> {
  if (running) return running;
  running = (async () => {
    const items = (db.prepare('SELECT * FROM items ORDER BY created_at').all() as ItemRow[])
      .filter((i) => !itemIds || itemIds.includes(i.item_id));
    progress.running = true;
    progress.startedAt = new Date().toISOString();
    progress.order = items.map((i) => i.item_id);
    progress.state = Object.fromEntries(items.map((i) => [i.item_id, { status: 'waiting' as const }]));
    const out: SyncResult[] = [];
    for (const item of items) {
      progress.state[item.item_id] = { status: 'syncing' };
      const r = await syncItem(item);
      progress.state[item.item_id] = r.ok ? { status: 'ok', added: r.added } : { status: 'error', error: r.error };
      out.push(r);
    }
    return out;
  })().finally(() => {
    running = null;
    progress.running = false;
  });
  return running;
}

export function isSyncing() {
  return running !== null;
}

async function syncItem(item: ItemRow): Promise<SyncResult> {
  const result: SyncResult = { item_id: item.item_id, ok: true, added: 0, modified: 0, removed: 0 };
  const access_token = decrypt(item.access_token_enc);
  const notes: Record<string, string> = {};
  try {
    // 1. Accounts + cached balances (free with Transactions; /accounts/get is the authoritative list).
    const accounts = (await withRetry('accounts/get', () => plaid.accountsGet({ access_token }))).data.accounts;
    saveAccounts(item.item_id, accounts);

    // 2. Transactions via /transactions/sync.
    const t = await syncTransactions(item, access_token);
    Object.assign(result, t);

    // 3. Liabilities: consented at link time, billed on first call, so only call it when the
    //    Item actually has credit or loan accounts.
    if (accounts.some((a) => a.type === 'credit' || a.type === 'loan')) {
      try {
        await syncLiabilities(item.item_id, access_token);
      } catch (e) {
        notes.liabilities = productNote(e);
      }
    }

    // 4. Investments: same pattern, only for Items with investment accounts.
    if (accounts.some((a) => a.type === 'investment')) {
      try {
        await syncHoldings(item.item_id, access_token);
      } catch (e) {
        notes.investments = productNote(e);
      }
    }

    db.prepare(
      'UPDATE items SET error_code = NULL, error_message = NULL, product_notes = ?, last_synced_at = ? WHERE item_id = ?',
    ).run(Object.keys(notes).length ? JSON.stringify(notes) : null, now(), item.item_id);
  } catch (e) {
    const p = plaidError(e);
    console.error(`[sync] item ${item.item_id}: ${describeError(e)}`);
    result.ok = false;
    result.error = p?.error_code ?? 'SYNC_FAILED';
    if (p?.error_code === 'ITEM_NOT_FOUND') {
      // Removed or revoked at Plaid: unrecoverable, purge it; the user links again.
      db.prepare('DELETE FROM items WHERE item_id = ?').run(item.item_id);
    } else {
      db.prepare('UPDATE items SET error_code = ?, error_message = ?, last_synced_at = ? WHERE item_id = ?').run(
        p?.error_code ?? 'SYNC_FAILED',
        p?.display_message ?? (p && NEEDS_USER.has(p.error_code) ? null : p?.error_message ?? 'Sync failed'),
        now(),
        item.item_id,
      );
    }
  }
  return result;
}

function productNote(e: unknown): string {
  const p = plaidError(e);
  console.warn(`[sync] optional product: ${describeError(e)}`);
  return p?.error_code ?? 'ERROR';
}

function saveAccounts(itemId: string, accounts: AccountBase[]) {
  const up = db.prepare(`
    INSERT INTO accounts (account_id, item_id, persistent_account_id, name, official_name, mask, type, subtype,
                          current_balance, available_balance, credit_limit, currency, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(account_id) DO UPDATE SET
      persistent_account_id = excluded.persistent_account_id, name = excluded.name, official_name = excluded.official_name,
      mask = excluded.mask, type = excluded.type, subtype = excluded.subtype, current_balance = excluded.current_balance,
      available_balance = excluded.available_balance, credit_limit = excluded.credit_limit,
      currency = excluded.currency, updated_at = excluded.updated_at`);
  const today = new Date().toLocaleDateString('en-CA'); // YYYY-MM-DD in the server's time zone
  const snap = db.prepare('INSERT OR REPLACE INTO balance_snapshots (account_id, date, balance) VALUES (?, ?, ?)');
  tx(() => {
    for (const a of accounts) snap.run(a.account_id, today, a.balances.current ?? null);
    const ids = accounts.map((a) => a.account_id);
    // account_ids can change (rename, token rotation): drop ones this Item no longer reports.
    const existing = db.prepare('SELECT account_id FROM accounts WHERE item_id = ?').all(itemId) as { account_id: string }[];
    for (const r of existing) if (!ids.includes(r.account_id)) db.prepare('DELETE FROM accounts WHERE account_id = ?').run(r.account_id);
    for (const a of accounts) {
      up.run(
        a.account_id, itemId, a.persistent_account_id ?? null, a.name, a.official_name ?? null, a.mask ?? null,
        String(a.type), a.subtype ? String(a.subtype) : null, a.balances.current ?? null, a.balances.available ?? null,
        a.balances.limit ?? null, a.balances.iso_currency_code ?? a.balances.unofficial_currency_code ?? null, now(),
      );
    }
  });
}

async function syncTransactions(item: ItemRow, access_token: string) {
  const startCursor = item.cursor ?? '';
  for (let attempt = 0; attempt < 3; attempt++) {
    // Buffer every page in memory; persist data and cursor together only when has_more is false.
    const added: Transaction[] = [];
    const modified: Transaction[] = [];
    const removed: string[] = [];
    let cursor = startCursor;
    let status = '';
    try {
      for (;;) {
        const r = (
          await withRetry('transactions/sync', () =>
            plaid.transactionsSync({
              access_token,
              cursor: cursor || undefined,
              count: 500,
              options: {
                include_personal_finance_category: true,
                personal_finance_category_version: PersonalFinanceCategoryVersion.V2,
              },
            }),
          )
        ).data;
        added.push(...r.added);
        modified.push(...r.modified);
        removed.push(...r.removed.map((x) => x.transaction_id));
        cursor = r.next_cursor;
        status = String(r.transactions_update_status ?? '');
        if (!r.has_more) break;
      }
    } catch (e) {
      // The data changed mid-pagination: restart the whole loop from the cursor we started with.
      if (plaidError(e)?.error_code === 'TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION') continue;
      throw e;
    }

    const up = db.prepare(`
      INSERT INTO transactions (transaction_id, item_id, account_id, date, authorized_date, amount, currency, name,
        merchant_name, pfc_primary, pfc_detailed, pfc_confidence, pending, pending_transaction_id, payment_channel, logo_url)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(transaction_id) DO UPDATE SET
        account_id = excluded.account_id, date = excluded.date, authorized_date = excluded.authorized_date,
        amount = excluded.amount, currency = excluded.currency, name = excluded.name, merchant_name = excluded.merchant_name,
        pfc_primary = excluded.pfc_primary, pfc_detailed = excluded.pfc_detailed, pfc_confidence = excluded.pfc_confidence,
        pending = excluded.pending, pending_transaction_id = excluded.pending_transaction_id,
        payment_channel = excluded.payment_channel, logo_url = excluded.logo_url`);
    const del = db.prepare('DELETE FROM transactions WHERE transaction_id = ?');
    tx(() => {
      for (const t of [...added, ...modified]) {
        up.run(
          t.transaction_id, item.item_id, t.account_id, t.date, t.authorized_date ?? null, t.amount,
          t.iso_currency_code ?? t.unofficial_currency_code ?? null, t.name ?? null, t.merchant_name ?? null,
          t.personal_finance_category?.primary ?? null, t.personal_finance_category?.detailed ?? null,
          t.personal_finance_category?.confidence_level ?? null, t.pending ? 1 : 0, t.pending_transaction_id ?? null,
          t.payment_channel ? String(t.payment_channel) : null, t.logo_url ?? null,
        );
      }
      // Pending -> posted arrives as a removal plus an add with a new id; removals must be applied.
      for (const id of removed) del.run(id);
      db.prepare('UPDATE items SET cursor = ?, tx_status = ? WHERE item_id = ?').run(cursor, status, item.item_id);
    });
    return { added: added.length, modified: modified.length, removed: removed.length };
  }
  throw new Error('transactions/sync kept changing during pagination; try again shortly');
}

async function syncLiabilities(itemId: string, access_token: string) {
  const r = (await withRetry('liabilities/get', () => plaid.liabilitiesGet({ access_token }))).data.liabilities;
  const kinds: [string, Array<{ account_id?: string | null }> | null | undefined][] = [
    ['credit', r.credit],
    ['student', r.student],
    ['mortgage', r.mortgage],
    ['loan', r.loan],
    ['line_of_credit', r.line_of_credit],
  ];
  tx(() => {
    db.prepare('DELETE FROM liabilities WHERE item_id = ?').run(itemId);
    const ins = db.prepare('INSERT OR REPLACE INTO liabilities (account_id, item_id, kind, data) VALUES (?, ?, ?, ?)');
    for (const [kind, list] of kinds) for (const l of list ?? []) if (l.account_id) ins.run(l.account_id, itemId, kind, JSON.stringify(l));
  });
}

async function syncHoldings(itemId: string, access_token: string) {
  const r = (await withRetry('investments/holdings/get', () => plaid.investmentsHoldingsGet({ access_token }))).data;
  const sec = new Map(r.securities.map((s) => [s.security_id, s]));
  tx(() => {
    db.prepare('DELETE FROM holdings WHERE item_id = ?').run(itemId);
    const ins = db.prepare(`INSERT OR REPLACE INTO holdings (item_id, account_id, security_id, name, ticker, type, quantity, price, value, cost_basis, currency)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const h of r.holdings) {
      const s = sec.get(h.security_id); // names/tickers live only in the same response's securities array
      ins.run(
        itemId, h.account_id, h.security_id, s?.name ?? null, s?.ticker_symbol ?? null, s?.type ?? null,
        h.quantity ?? null, h.institution_price ?? null, h.institution_value ?? null, h.cost_basis ?? null,
        h.iso_currency_code ?? h.unofficial_currency_code ?? null,
      );
    }
  });
}
