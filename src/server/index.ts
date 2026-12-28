import express, { type Request, type Response, type NextFunction } from 'express';
import path from 'node:path';
import crypto from 'node:crypto';
import { CountryCode, Products, type LinkTokenCreateRequest } from 'plaid/legacy';
import { config, plaidConfigured } from './config.ts';
import { db, clientUserId, type ItemRow } from './db.ts';
import { encrypt, decrypt } from './crypto.ts';
import { plaid, plaidError, describeError } from './plaid.ts';
import { syncAll, isSyncing, progress } from './sync.ts';
import { builtinCategory } from './merchants.ts';

const app = express();
app.use(express.json({ limit: '1mb' }));

// Optional password (HTTP Basic auth, any username). Recommended if anyone else can reach the port.
if (config.appPassword) {
  app.use((req: Request, res: Response, next: NextFunction) => {
    const [, b64] = (req.headers.authorization || '').split(' ');
    const pass = b64 ? Buffer.from(b64, 'base64').toString().split(':').slice(1).join(':') : '';
    const a = Buffer.from(pass);
    const b = Buffer.from(config.appPassword);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return next();
    res.set('WWW-Authenticate', `Basic realm="${config.appName}"`).status(401).send('Password required');
  });
}

// Plaid Link loads from cdn.plaid.com and opens Plaid's iframe/pop-up.
app.use((_req, res, next) => {
  res.set(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      // TradingView: the stock chart on holding pages (it only receives the ticker symbol).
      "script-src 'self' https://cdn.plaid.com https://widgets.tradingview-widget.com",
      "frame-src https://cdn.plaid.com https://*.tradingview.com https://*.tradingview-widget.com",
      `connect-src 'self' https://${config.plaidEnv}.plaid.com https://*.tradingview.com https://*.tradingview-widget.com wss://*.tradingview.com`,
      "img-src 'self' data: https:",
      "font-src 'self'",
      "style-src 'self' 'unsafe-inline'",
    ].join('; '),
  );
  next();
});

const wrap =
  (fn: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response) =>
    fn(req, res).catch((e) => {
      const p = plaidError(e);
      console.error(`[api] ${req.method} ${req.path}: ${describeError(e)}`);
      res.status(p ? 400 : 500).json({
        error_code: p?.error_code ?? 'SERVER_ERROR',
        error_type: p?.error_type,
        // Show Plaid's display_message only when it exists; otherwise our own copy.
        message: p?.display_message ?? (p ? 'Plaid returned an error. Check the server log for the request id.' : (e as Error).message),
        request_id: p?.request_id,
      });
    });

const requirePlaid = (_req: Request, res: Response, next: NextFunction) =>
  plaidConfigured() ? next() : res.status(503).json({ error_code: 'NOT_CONFIGURED', message: 'Add your Plaid keys to .env first.' });

// ---------- status ----------

app.get('/api/status', (_req, res) => {
  const items = db
    .prepare('SELECT item_id, institution_id, institution_name, institution_logo, institution_color, tx_status, error_code, error_message, product_notes, created_at, last_synced_at FROM items ORDER BY created_at')
    .all();
  res.json({
    appName: config.appName,
    env: config.plaidEnv,
    configured: plaidConfigured(),
    syncing: isSyncing(),
    sync_progress: progress,
    items,
  });
});

// ---------- Link ----------

function baseLinkRequest(): LinkTokenCreateRequest {
  return {
    client_name: config.appName.slice(0, 30),
    language: 'en',
    country_codes: [CountryCode.Us],
    user: { client_user_id: clientUserId() },
    // Set on every link token, including update mode, when configured.
    ...(config.redirectUri ? { redirect_uri: config.redirectUri } : {}),
  };
}

// New connection: Transactions required; Investments and Liabilities consented now,
// fetched and billed only when we call them for Items that have those accounts.
app.post('/api/link/token', requirePlaid, wrap(async (_req, res) => {
  const r = await plaid.linkTokenCreate({
    ...baseLinkRequest(),
    products: [Products.Transactions],
    additional_consented_products: [Products.Investments, Products.Liabilities],
    // Max history at first link (cannot be raised later without re-linking). Also gives
    // the future Recurring Transactions feature the 180+ days it needs.
    transactions: { days_requested: 730 },
  });
  res.json({ link_token: r.data.link_token, expiration: r.data.expiration });
}));

// Update mode: repair a broken login. Same Item, same access_token, nothing to exchange.
app.post('/api/link/token/update', requirePlaid, wrap(async (req, res) => {
  const item = db.prepare('SELECT * FROM items WHERE item_id = ?').get(String(req.body?.item_id)) as ItemRow | undefined;
  if (!item) return res.status(404).json({ error_code: 'NOT_FOUND', message: 'Unknown connection' });
  const r = await plaid.linkTokenCreate({
    ...baseLinkRequest(),
    access_token: decrypt(item.access_token_enc),
    products: [],
  });
  res.json({ link_token: r.data.link_token, expiration: r.data.expiration });
}));

type LinkMeta = {
  link_session_id?: string;
  institution?: { institution_id?: string; name?: string } | null;
  accounts?: { id?: string; mask?: string | null; subtype?: string | null; type?: string | null; name?: string }[];
};

// Duplicate check BEFORE exchanging: an existing Item at the same institution with an
// overlapping account (same mask + subtype) means this login is already connected.
function findDuplicate(meta: LinkMeta): ItemRow | undefined {
  const instId = meta.institution?.institution_id;
  if (!instId) return undefined;
  const items = db.prepare('SELECT * FROM items WHERE institution_id = ?').all(instId) as ItemRow[];
  for (const it of items) {
    const accts = db.prepare('SELECT mask, subtype FROM accounts WHERE item_id = ?').all(it.item_id) as { mask: string | null; subtype: string | null }[];
    const overlap = (meta.accounts ?? []).some((a) => accts.some((b) => a.mask && b.mask === a.mask && (b.subtype ?? '') === (a.subtype ?? '')));
    if (overlap) return it;
  }
  return undefined;
}

// /institutions/get_by_id with optional metadata: name, logo (base64 PNG, often missing) and primary_color.
async function refreshInstitution(itemId: string, institutionId?: string | null) {
  if (!institutionId) return;
  try {
    const inst = (await plaid.institutionsGetById({
      institution_id: institutionId,
      country_codes: [CountryCode.Us],
      options: { include_optional_metadata: true },
    })).data.institution;
    db.prepare('UPDATE items SET institution_name = ?, institution_logo = ?, institution_color = ?, institution_meta_at = ? WHERE item_id = ?')
      .run(inst.name, inst.logo ?? null, inst.primary_color ?? null, new Date().toISOString(), itemId);
  } catch (e) {
    console.warn(`[institution] ${institutionId}: ${describeError(e)}`);
  }
}

// Fill in logos for connections made before logos were stored (and refresh monthly).
async function backfillInstitutions() {
  const stale = db.prepare(
    "SELECT item_id, institution_id FROM items WHERE institution_id IS NOT NULL AND (institution_meta_at IS NULL OR institution_meta_at < ?)",
  ).all(new Date(Date.now() - 30 * 86_400_000).toISOString()) as { item_id: string; institution_id: string }[];
  for (const r of stale) await refreshInstitution(r.item_id, r.institution_id);
}

app.post('/api/link/exchange', requirePlaid, wrap(async (req, res) => {
  const public_token = String(req.body?.public_token || '');
  const meta: LinkMeta = req.body?.metadata ?? {};
  logLinkEvent('success', 'HANDOFF', meta.link_session_id, meta.institution?.institution_id, null, null, null, {
    institution: meta.institution,
    accounts: (meta.accounts ?? []).map((a) => ({ mask: a.mask, subtype: a.subtype, type: a.type })),
  });

  const dup = findDuplicate(meta);
  if (dup) {
    return res.status(409).json({
      error_code: 'DUPLICATE_ITEM',
      message: `${dup.institution_name ?? 'This bank'} is already connected. Use Reconnect on it instead of adding it again.`,
      item_id: dup.item_id,
    });
  }

  const r = await plaid.itemPublicTokenExchange({ public_token });
  const { access_token, item_id } = r.data;
  // Persist immediately; the access_token never leaves the server.
  db.prepare(
    `INSERT INTO items (item_id, access_token_enc, institution_id, institution_name, link_session_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(item_id) DO NOTHING`,
  ).run(item_id, encrypt(access_token), meta.institution?.institution_id ?? null, meta.institution?.name ?? null, meta.link_session_id ?? null, new Date().toISOString());

  // Institution name, logo and brand color from Plaid (not Link metadata, which can go stale).
  await refreshInstitution(item_id, meta.institution?.institution_id);

  // First /transactions/sync right away (it also starts Plaid's update notifications).
  const [result] = await syncAll([item_id]);
  res.json({ item_id, sync: result });
}));

// Link onExit / onEvent telemetry. Stores ids and error codes for debugging and support.
app.post('/api/link/event', (req, res) => {
  const b = req.body ?? {};
  const err = b.error ?? {};
  logLinkEvent(
    b.kind === 'exit' ? 'exit' : 'event',
    b.event_name ?? null,
    b.metadata?.link_session_id,
    b.metadata?.institution?.institution_id,
    err.error_type ?? b.metadata?.error_type ?? null,
    err.error_code ?? b.metadata?.error_code ?? null,
    b.metadata?.request_id ?? null,
    { view_name: b.metadata?.view_name, status: b.metadata?.status, exit_status: b.metadata?.exit_status },
  );
  if (b.kind === 'exit' && (err.error_code || b.metadata?.error_code)) {
    console.warn(`[link] exit with error ${err.error_code ?? b.metadata?.error_code} session=${b.metadata?.link_session_id ?? '-'} request_id=${b.metadata?.request_id ?? '-'}`);
  }
  res.json({ ok: true });
});

function logLinkEvent(
  kind: string, event: string | null, session?: string, inst?: string,
  errType?: string | null, errCode?: string | null, requestId?: string | null, data?: unknown,
) {
  db.prepare(
    'INSERT INTO link_events (ts, kind, event_name, link_session_id, institution_id, error_type, error_code, request_id, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(new Date().toISOString(), kind, event, session ?? null, inst ?? null, errType ?? null, errCode ?? null, requestId ?? null, JSON.stringify(data ?? null));
}

// After update mode succeeds: same access_token keeps working; clear the error and sync.
app.post('/api/items/:id/repaired', requirePlaid, wrap(async (req, res) => {
  db.prepare('UPDATE items SET error_code = NULL, error_message = NULL WHERE item_id = ?').run(req.params.id);
  const [result] = await syncAll([req.params.id]);
  res.json({ sync: result });
}));

// Disconnect: /item/remove at Plaid first (otherwise the Item stays live and billed), then local delete.
app.delete('/api/items/:id', requirePlaid, wrap(async (req, res) => {
  const item = db.prepare('SELECT * FROM items WHERE item_id = ?').get(req.params.id) as ItemRow | undefined;
  if (!item) return res.status(404).json({ error_code: 'NOT_FOUND', message: 'Unknown connection' });
  try {
    await plaid.itemRemove({ access_token: decrypt(item.access_token_enc) });
  } catch (e) {
    if (plaidError(e)?.error_code !== 'ITEM_NOT_FOUND') throw e;
  }
  db.prepare('DELETE FROM items WHERE item_id = ?').run(item.item_id);
  res.json({ ok: true });
}));

// ---------- sync ----------

// Data only syncs when you click Refresh (and right after linking a bank); at most once a minute.
app.post('/api/sync', requirePlaid, wrap(async (_req, res) => {
  const last = db.prepare('SELECT MIN(COALESCE(last_synced_at, \'\')) AS t FROM items').get() as { t: string | null };
  const ageMs = last?.t ? Date.now() - Date.parse(last.t) : Infinity;
  const floor = config.manualSyncSeconds * 1000;
  if (ageMs < floor) return res.json({ skipped: true, next_allowed_in_s: Math.ceil((floor - ageMs) / 1000) });
  const results = await syncAll();
  await backfillInstitutions();
  res.json({ skipped: false, results });
}));

// ---------- account preferences ----------

// hidden: true (hide everywhere), false (always show), null (back to automatic).
// Body: { hidden?: true | false | null, credit_limit?: number | null }
//   hidden: true (hide everywhere), false (always show), null (back to automatic)
//   credit_limit: your own limit for a card whose bank doesn't share one (null clears it)
app.patch('/api/accounts/:id', (req, res) => {
  const body = req.body ?? {};
  const exists = db.prepare('SELECT 1 FROM accounts WHERE account_id = ?').get(req.params.id);
  if (!exists) return res.status(404).json({ error_code: 'NOT_FOUND', message: 'Unknown account' });
  db.prepare('INSERT INTO account_prefs (account_id) VALUES (?) ON CONFLICT(account_id) DO NOTHING').run(req.params.id);
  if ('hidden' in body) {
    const h = body.hidden;
    if (h !== true && h !== false && h !== null) return res.status(400).json({ error_code: 'BAD_REQUEST', message: 'hidden must be true, false or null' });
    db.prepare('UPDATE account_prefs SET hidden = ? WHERE account_id = ?').run(h === null ? null : h ? 1 : 0, req.params.id);
  }
  for (const k of ['apr_override', 'min_override'] as const) {
    if (k in body) {
      const v = body[k];
      if (v !== null && !(typeof v === 'number' && Number.isFinite(v) && v >= 0 && v < (k === 'apr_override' ? 100 : 1e7))) return res.status(400).json({ error_code: 'BAD_REQUEST', message: `Bad ${k}` });
      db.prepare(`UPDATE account_prefs SET ${k} = ? WHERE account_id = ?`).run(v, req.params.id);
    }
  }
  if ('nickname' in body) {
    const n = body.nickname;
    if (n !== null && !(typeof n === 'string' && n.trim().length <= 60)) return res.status(400).json({ error_code: 'BAD_REQUEST', message: 'Names can be up to 60 characters.' });
    db.prepare('UPDATE account_prefs SET nickname = ? WHERE account_id = ?').run(n && n.trim() ? n.trim() : null, req.params.id);
  }
  if ('loan_kind' in body) {
    if (body.loan_kind !== null && !LOAN_KINDS.has(body.loan_kind)) return res.status(400).json({ error_code: 'BAD_REQUEST', message: 'Unknown loan type' });
    db.prepare('UPDATE account_prefs SET loan_kind = ? WHERE account_id = ?').run(body.loan_kind, req.params.id);
  }
  if ('credit_limit' in body) {
    const l = body.credit_limit;
    if (l !== null && !(typeof l === 'number' && Number.isFinite(l) && l > 0 && l < 10_000_000)) {
      return res.status(400).json({ error_code: 'BAD_REQUEST', message: 'Enter a credit limit above $0.' });
    }
    db.prepare('UPDATE account_prefs SET credit_limit = ? WHERE account_id = ?').run(l, req.params.id);
  }
  res.json({ ok: true });
});

// ---------- manual assets and loans ----------

const LOAN_KINDS = new Set(['mortgage', 'auto', 'student', 'personal', 'heloc', 'other']);

const MANUAL_KINDS = new Set(['home', 'car', 'other', 'loan', 'metal', 'crypto', 'collectible']);
const UNITS = new Set(['oz', 'g', 'kg', 'coin']);
type ManualIn = { kind?: string; name?: string; value?: number; loan_kind?: string | null; quantity?: number | null; unit?: string | null; unit_price?: number | null; symbol?: string | null; rate?: number | null; min_payment?: number | null; details?: string | null };

// details: only these keys, each a number in range, an ISO date or a loan reference; null clears one.
const DETAIL_KEYS: Record<string, (v: any) => boolean> = {
  purchase_price: (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v < 1e10,
  purchase_date: (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v),
  down_payment: (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v < 1e10,
  loan_start: (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v < 1e10,
  loan_rate: (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v < 100,
  loan_years: (v) => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 50,
  mileage: (v) => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < 1e7,
  loan_links: (v) => Array.isArray(v) && v.length <= 50 && new Set(v).size === v.length && v.every((x) => typeof x === 'string' && x.length <= 120 && /^(a|m):/.test(x)),
  loan_link: (v) => typeof v === 'string' && v.length <= 120 && (v === 'none' || /^(a|m):/.test(v)), // 'none' = no loan (paid off)
};
function detailsMerge(curJson: string | null, patch: any): string | { error: string } {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return { error: 'Bad details' };
  let cur: Record<string, unknown> = {};
  try { cur = curJson ? JSON.parse(curJson) : {}; } catch { cur = {}; }
  for (const [k, v] of Object.entries(patch)) {
    if (!(k in DETAIL_KEYS)) return { error: `Unknown detail: ${k}` };
    if (v === null) { delete cur[k]; continue; }
    if (!DETAIL_KEYS[k](v)) return { error: `Check the value for ${k.replace(/_/g, ' ')}.` };
    cur[k] = v;
  }
  return JSON.stringify(cur);
}

function manualBody(b: any, partial: boolean, cur?: any): ManualIn & { error?: string } {
  const out: ManualIn = {};
  const num = (v: any) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v < 1e12;
  if (!partial || 'kind' in b) { if (!MANUAL_KINDS.has(b.kind)) return { error: 'Pick what kind it is.' }; out.kind = b.kind; }
  if (!partial || 'name' in b) { if (typeof b.name !== 'string' || !b.name.trim() || b.name.length > 80) return { error: 'Give it a name.' }; out.name = b.name.trim(); }
  if ('loan_kind' in b) { if (b.loan_kind !== null && !LOAN_KINDS.has(b.loan_kind)) return { error: 'Unknown loan type' }; out.loan_kind = b.loan_kind; }
  if ('rate' in b) { if (b.rate !== null && !(num(b.rate) && b.rate < 100)) return { error: 'Enter a rate between 0 and 100.' }; out.rate = b.rate; }
  if ('min_payment' in b) { if (b.min_payment !== null && !num(b.min_payment)) return { error: 'Enter a monthly payment.' }; out.min_payment = b.min_payment; }
  if ('details' in b) { const d = detailsMerge(cur?.details ?? null, b.details); if (typeof d !== 'string') return d; out.details = d; }
  const kind = out.kind ?? cur?.kind;
  if (kind === 'metal' || kind === 'crypto') {
    // Priced items: amount × price per unit. The stored value is kept in sync for totals and history.
    if (!partial || 'quantity' in b) { if (!num(b.quantity) || b.quantity <= 0) return { error: 'Enter how much you have.' }; out.quantity = b.quantity; }
    if (!partial || 'unit_price' in b) { if (!num(b.unit_price)) return { error: 'Enter the price per unit.' }; out.unit_price = b.unit_price; }
    if (!partial || 'unit' in b) { const u = kind === 'crypto' ? 'coin' : b.unit; if (!UNITS.has(u)) return { error: 'Pick a unit.' }; out.unit = u; }
    if ('symbol' in b) { if (b.symbol !== null && (typeof b.symbol !== 'string' || b.symbol.length > 20)) return { error: 'Bad symbol' }; out.symbol = b.symbol ? String(b.symbol).trim() : null; }
    const q = out.quantity ?? cur?.quantity, p = out.unit_price ?? cur?.unit_price;
    if (q != null && p != null) out.value = Math.round(q * p * 100) / 100;
  } else if (!partial || 'value' in b) {
    if (!num(b.value) || b.value > 1e9) return { error: 'Enter a value of $0 or more.' };
    out.value = b.value;
  }
  return out;
}

app.post('/api/manual', (req, res) => {
  const b = manualBody(req.body ?? {}, false);
  if (b.error) return res.status(400).json({ message: b.error });
  const r = db.prepare('INSERT INTO manual_items (kind, name, value, loan_kind, quantity, unit, unit_price, symbol, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(b.kind!, b.name!, b.value!, b.loan_kind ?? null, b.quantity ?? null, b.unit ?? null, b.unit_price ?? null, b.symbol ?? null, new Date().toISOString());
  res.json({ id: Number(r.lastInsertRowid) });
});

app.patch('/api/manual/:id', (req, res) => {
  const cur = db.prepare('SELECT * FROM manual_items WHERE id = ?').get(Number(req.params.id)) as any;
  if (!cur) return res.status(404).json({ message: 'Not found' });
  const b = manualBody(req.body ?? {}, true, cur);
  if (b.error) return res.status(400).json({ message: b.error });
  const pick = <K extends keyof ManualIn>(k: K) => (k in b ? b[k] : cur[k]);
  const changedValue = ['value', 'quantity', 'unit_price'].some((k) => k in b);
  db.prepare('UPDATE manual_items SET kind = ?, name = ?, value = ?, loan_kind = ?, quantity = ?, unit = ?, unit_price = ?, symbol = ?, rate = ?, min_payment = ?, details = ?, updated_at = ? WHERE id = ?')
    .run(pick('kind'), pick('name'), pick('value'), pick('loan_kind'), pick('quantity'), pick('unit'), pick('unit_price'), pick('symbol'), pick('rate'), pick('min_payment'), pick('details'),
      changedValue ? new Date().toISOString() : cur.updated_at, cur.id);
  res.json({ ok: true });
});

app.delete('/api/manual/:id', (req, res) => {
  db.prepare('DELETE FROM manual_items WHERE id = ?').run(Number(req.params.id));
  res.json({ ok: true });
});

// ---------- recurring bills (user additions and removals) ----------

const CADENCES = new Set(['weekly', 'biweekly', 'semimonthly', 'monthly', 'quarterly', 'yearly']);

app.get('/api/recurring', (_req, res) => {
  res.json({
    custom: db.prepare('SELECT id, label, amount, cadence, anchor_date FROM recurring_custom ORDER BY label').all(),
    dismissed: db.prepare('SELECT stream_key, label FROM recurring_dismissed ORDER BY label').all(),
  });
});

app.post('/api/recurring/custom', (req, res) => {
  const { label, amount, cadence, anchor_date } = req.body ?? {};
  if (typeof label !== 'string' || !label.trim() || label.length > 80) return res.status(400).json({ message: 'Give the bill a name.' });
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount === 0) return res.status(400).json({ message: 'Enter an amount.' });
  if (!CADENCES.has(cadence)) return res.status(400).json({ message: 'Pick how often it repeats.' });
  if (typeof anchor_date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(anchor_date)) return res.status(400).json({ message: 'Pick the next date it happens.' });
  const r = db.prepare('INSERT INTO recurring_custom (label, amount, cadence, anchor_date, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(label.trim(), amount, cadence, anchor_date, new Date().toISOString());
  res.json({ id: Number(r.lastInsertRowid) });
});

app.delete('/api/recurring/custom/:id', (req, res) => {
  db.prepare('DELETE FROM recurring_custom WHERE id = ?').run(Number(req.params.id));
  res.json({ ok: true });
});

app.post('/api/recurring/dismissed', (req, res) => {
  const key = String(req.body?.stream_key ?? '');
  if (!key) return res.status(400).json({ message: 'Missing stream_key' });
  db.prepare('INSERT OR REPLACE INTO recurring_dismissed (stream_key, label, created_at) VALUES (?, ?, ?)')
    .run(key, String(req.body?.label ?? ''), new Date().toISOString());
  res.json({ ok: true });
});

app.delete('/api/recurring/dismissed', (req, res) => {
  db.prepare('DELETE FROM recurring_dismissed WHERE stream_key = ?').run(String(req.body?.stream_key ?? ''));
  res.json({ ok: true });
});

// ---------- merchant category fixes ----------

// Same normalization everywhere: "AMAZON MKTPLACE PMTS*2K4" and "Amazon Mktplace Pmts" match.
export const merchantKey = (merchant: string | null, name: string | null) =>
  (merchant || name || '').toLowerCase().replace(/^refund:?\s*/, '').replace(/[#*].*$/, '').replace(/\d{3,}/g, '').replace(/[^a-z&' ]+/g, ' ').replace(/\s+/g, ' ').trim();

const PFC_PRIMARY = new Set(['INCOME', 'TRANSFER_IN', 'TRANSFER_OUT', 'LOAN_PAYMENTS', 'LOAN_DISBURSEMENTS', 'BANK_FEES', 'ENTERTAINMENT',
  'FOOD_AND_DRINK', 'GENERAL_MERCHANDISE', 'HOME_IMPROVEMENT', 'MEDICAL', 'PERSONAL_CARE', 'GENERAL_SERVICES',
  'GOVERNMENT_AND_NON_PROFIT', 'TRANSPORTATION', 'TRAVEL', 'RENT_AND_UTILITIES', 'OTHER']);

function categoryOverrides(): Map<string, { category: string; source: string }> {
  return new Map((db.prepare('SELECT merchant_key, category, source FROM merchant_categories').all() as any[]).map((r) => [r.merchant_key, r]));
}
// Order: a category you set in the app always wins; otherwise, only when Plaid said OTHER (or nothing),
// use a reviewed fix, then the built-in list of well-known merchants.
function applyCategory<T extends { merchant_name: string | null; name: string | null; pfc_primary: string | null }>(t: T, ov: ReturnType<typeof categoryOverrides>): T & { merchant_key: string; recategorized?: boolean } {
  const key = merchantKey(t.merchant_name, t.name);
  const o = ov.get(key);
  const plaidOther = !t.pfc_primary || t.pfc_primary === 'OTHER';
  const cat = o?.source === 'user' ? o.category : plaidOther ? o?.category ?? builtinCategory(key) : null;
  if (cat && cat !== t.pfc_primary) return { ...t, merchant_key: key, pfc_primary: cat, recategorized: true };
  return { ...t, merchant_key: key };
}

// Merchants Plaid left as OTHER, with a sample, for reviewing in bulk.
app.get('/api/categories/uncategorized', (_req, res) => {
  const ov = categoryOverrides();
  const rows = db.prepare(`SELECT merchant_name, name, amount, pfc_detailed, payment_channel FROM transactions WHERE pfc_primary IS NULL OR pfc_primary = 'OTHER'`).all() as any[];
  const by = new Map<string, { key: string; sample: string; count: number; total: number; channel: string | null }>();
  for (const r of rows) {
    const key = merchantKey(r.merchant_name, r.name);
    if (!key || ov.has(key) || builtinCategory(key)) continue;
    const e = by.get(key) ?? { key, sample: r.merchant_name || r.name, count: 0, total: 0, channel: r.payment_channel };
    e.count++; e.total += r.amount;
    by.set(key, e);
  }
  res.json([...by.values()].sort((a, b) => b.count - a.count));
});

// Body: { items: [{ key, category }], source?: 'reviewed' | 'user' }
app.post('/api/categories', (req, res) => {
  const items = Array.isArray(req.body?.items) ? req.body.items : [];
  const source = req.body?.source === 'user' ? 'user' : 'reviewed';
  const bad = items.find((i: any) => typeof i?.key !== 'string' || !i.key || !PFC_PRIMARY.has(i?.category));
  if (bad) return res.status(400).json({ message: `Bad item: ${JSON.stringify(bad)}` });
  const up = db.prepare(`INSERT INTO merchant_categories (merchant_key, category, source, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(merchant_key) DO UPDATE SET category = excluded.category, source = excluded.source, updated_at = excluded.updated_at`);
  const now = new Date().toISOString();
  db.exec('BEGIN'); try { for (const i of items) up.run(i.key, i.category, source, now); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
  res.json({ saved: items.length });
});

// Asset class per ticker, chosen in the app. Body: { ticker, class } (class null = back to the guess).
const ASSET_CLASSES = new Set(['stocks', 'bonds', 'cash', 'crypto', 'metals', 'other']);
app.post('/api/asset-class', (req, res) => {
  const ticker = typeof req.body?.ticker === 'string' ? req.body.ticker.trim().toUpperCase().slice(0, 40) : '';
  const cls = req.body?.class ?? null;
  if (!ticker || (cls !== null && !ASSET_CLASSES.has(cls))) return res.status(400).json({ message: 'Need a ticker and a valid class.' });
  if (cls === null) db.prepare('DELETE FROM asset_classes WHERE ticker = ?').run(ticker);
  else db.prepare(`INSERT INTO asset_classes (ticker, class, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(ticker) DO UPDATE SET class = excluded.class, updated_at = excluded.updated_at`).run(ticker, cls, new Date().toISOString());
  res.json({ ok: true });
});

// ---------- CSV export ----------

const csvCell = (v: unknown) => {
  if (v == null) return '';
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`; // keep spreadsheets from running it as a formula
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const csv = (rows: unknown[][]) => rows.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';

// Everything synced, including hidden accounts (there's a column for it).
app.get('/api/export/transactions.csv', (_req, res) => {
  const rows = db.prepare(`
    SELECT t.date, t.authorized_date, t.merchant_name, t.name, t.amount, t.currency, t.pfc_primary, t.pfc_detailed,
           t.pending, t.payment_channel, COALESCE(p.nickname, a.name) AS account, a.mask, a.type, a.subtype, i.institution_name,
           COALESCE(p.hidden, 0) AS hidden, t.transaction_id
    FROM transactions t
    LEFT JOIN accounts a ON a.account_id = t.account_id
    LEFT JOIN items i ON i.item_id = t.item_id
    LEFT JOIN account_prefs p ON p.account_id = t.account_id
    ORDER BY t.date DESC, t.transaction_id`).all() as Record<string, any>[];
  const out = [[
    'Date', 'Authorized date', 'Merchant', 'Description', 'Amount', 'Currency', 'Category', 'Detailed category',
    'Pending', 'Channel', 'Account', 'Account mask', 'Account type', 'Account subtype', 'Bank', 'Account hidden', 'Transaction ID',
  ]];
  const ov = categoryOverrides();
  for (const r0 of rows) {
    const r = applyCategory(r0 as any, ov) as any;
    out.push([
      r.date, r.authorized_date, r.merchant_name, r.name,
      // Spreadsheet convention: money out negative, money in positive (Plaid's sign is the reverse).
      (-r.amount).toFixed(2), r.currency, r.pfc_primary, r.pfc_detailed, r.pending ? 'yes' : 'no', r.payment_channel,
      r.account, r.mask, r.type, r.subtype, r.institution_name, r.hidden === 1 ? 'yes' : 'no', r.transaction_id,
    ]);
  }
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="projector-transactions-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send('\ufeff' + csv(out));
});

app.get('/api/export/accounts.csv', (_req, res) => {
  const rows = db.prepare(`
    SELECT i.institution_name, a.name, a.official_name, a.mask, a.type, a.subtype, a.current_balance, a.available_balance,
           a.credit_limit, a.currency, a.updated_at, COALESCE(p.hidden, 0) AS hidden
    FROM accounts a JOIN items i USING (item_id) LEFT JOIN account_prefs p USING (account_id)
    ORDER BY i.institution_name, a.type, a.name`).all() as Record<string, any>[];
  const out = [['Bank', 'Account', 'Official name', 'Mask', 'Type', 'Subtype', 'Current balance', 'Available balance', 'Credit limit', 'Currency', 'Updated', 'Hidden']];
  for (const r of rows) out.push([r.institution_name, r.name, r.official_name, r.mask, r.type, r.subtype, r.current_balance, r.available_balance, r.credit_limit, r.currency, r.updated_at, r.hidden === 1 ? 'yes' : 'no']);
  for (const m of db.prepare('SELECT kind, name, value, updated_at FROM manual_items ORDER BY kind, name').all() as any[]) {
    out.push(['Entered by you', m.name, '', '', m.kind === 'loan' ? 'loan' : 'asset', m.kind, m.value, '', '', 'USD', m.updated_at, 'no']);
  }
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="projector-accounts-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send('\ufeff' + csv(out));
});

// ---------- dashboard data ----------

app.get('/api/dashboard', (_req, res) => {
  const accounts = db.prepare(`
    SELECT a.account_id, a.item_id, a.name, a.official_name, a.mask, a.type, a.subtype, a.current_balance,
           a.available_balance, a.credit_limit, a.currency, a.updated_at, i.institution_name,
           p.hidden AS hidden_pref, p.credit_limit AS limit_override, p.loan_kind AS loan_kind_pref, p.nickname, p.apr_override, p.min_override, a.official_name AS bank_name,
           (SELECT COUNT(*) FROM transactions t WHERE t.account_id = a.account_id) AS txn_count
    FROM accounts a JOIN items i USING (item_id) LEFT JOIN account_prefs p USING (account_id)
    ORDER BY a.type, a.name`).all();
  const since = new Date();
  since.setMonth(since.getMonth() - 25);
  const transactions = db.prepare(`
    SELECT transaction_id, account_id, date, amount, currency, name, merchant_name, pfc_primary, pfc_detailed,
           pfc_confidence, pending, payment_channel, logo_url
    FROM transactions WHERE date >= ? ORDER BY date DESC, transaction_id`).all(since.toISOString().slice(0, 10));
  // Note: transactions older than 25 months aren't sent; the net worth chart's "All" covers what is.
  const ov = categoryOverrides();
  const txOut = (transactions as any[]).map((t) => applyCategory(t, ov));
  const liabilities = (db.prepare('SELECT account_id, kind, data FROM liabilities').all() as { account_id: string; kind: string; data: string }[]).map(
    (l) => ({ account_id: l.account_id, kind: l.kind, ...JSON.parse(l.data) }),
  );
  const holdings = db.prepare('SELECT account_id, security_id, name, ticker, type, quantity, price, value, cost_basis, currency FROM holdings ORDER BY value DESC').all();
  const manual = db.prepare('SELECT id, kind, name, value, loan_kind, quantity, unit, unit_price, symbol, rate, min_payment, details, updated_at FROM manual_items ORDER BY kind, name').all()
    .map((m: any) => { let d = {}; try { d = m.details ? JSON.parse(m.details) : {}; } catch { /* keep {} */ } return { ...m, details: d }; });
  const snapshots = db.prepare('SELECT account_id, date, balance FROM balance_snapshots ORDER BY date').all();
  const asset_classes = Object.fromEntries((db.prepare('SELECT ticker, class FROM asset_classes').all() as any[]).map((r) => [r.ticker, r.class]));
  res.json({ accounts, transactions: txOut, liabilities, holdings, manual, snapshots, asset_classes });
});

// ---------- static frontend ----------

const pub = path.resolve('public');
app.use(express.static(pub, { index: 'index.html' }));
// OAuth return path (only used when PLAID_REDIRECT_URI is configured) serves the same page.
app.get('/oauth-return', (_req, res) => res.sendFile(path.join(pub, 'index.html')));

if (plaidConfigured()) backfillInstitutions().catch(() => {});

app.listen(config.port, () => {
  console.log(`[projector] listening on :${config.port} (Plaid ${config.plaidEnv}${plaidConfigured() ? '' : ', keys NOT configured'})`);
});
