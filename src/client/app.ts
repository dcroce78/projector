// Projector dashboard (vanilla TypeScript, bundled by esbuild into public/app.js).
// Plaid rules followed here: the browser only ever holds the link_token (and the public_token
// in transit); every Plaid API call happens on the server.

import { mountThemeMenu, themeColor } from './theme.ts';
import { detectStreams, project, iso, toDate, CADENCE_DAYS, type Stream, type Cadence, type Projected } from './recurring.ts';

// ---------- Plaid Link types (the CDN script cannot be bundled) ----------
type LinkHandler = { open: () => void; exit: (o?: { force?: boolean }) => void; destroy: () => void };
type LinkMetadata = Record<string, any>;
declare const Plaid: {
  create(cfg: {
    token: string;
    receivedRedirectUri?: string;
    onSuccess: (public_token: string, metadata: LinkMetadata) => void;
    onExit?: (err: LinkMetadata | null, metadata: LinkMetadata) => void;
    onEvent?: (eventName: string, metadata: LinkMetadata) => void;
    onLoad?: () => void;
  }): LinkHandler;
};

// ---------- data types ----------
type Item = {
  item_id: string; institution_id: string | null; institution_name: string | null;
  institution_logo: string | null; institution_color: string | null; tx_status: string | null;
  error_code: string | null; error_message: string | null; product_notes: string | null; last_synced_at: string | null;
};
type SyncProgress = { running: boolean; startedAt: string | null; order: string[]; state: Record<string, { status: 'waiting' | 'syncing' | 'ok' | 'error'; added?: number; error?: string }> };
type Status = { appName: string; env: string; configured: boolean; syncing: boolean; items: Item[]; sync_progress?: SyncProgress };
type Account = {
  account_id: string; item_id: string; name: string; official_name: string | null; mask: string | null; type: string;
  subtype: string | null; current_balance: number | null; available_balance: number | null; credit_limit: number | null;
  currency: string | null; institution_name: string | null;
  hidden_pref: number | null; txn_count: number; limit_override: number | null; loan_kind_pref: string | null; nickname: string | null;
  apr_override: number | null; min_override: number | null;
};
type Txn = {
  transaction_id: string; account_id: string; date: string; amount: number; currency: string | null; name: string | null;
  merchant_name: string | null; pfc_primary: string | null; pfc_detailed: string | null; pending: number; logo_url: string | null;
  merchant_key?: string; recategorized?: boolean;
};
type Liability = { account_id: string; kind: string; [k: string]: any };
type Holding = { account_id: string; name: string | null; ticker: string | null; type: string | null; quantity: number | null; price: number | null; value: number | null; cost_basis: number | null };
type RecurringCfg = {
  custom: { id: number; label: string; amount: number; cadence: string; anchor_date: string }[];
  dismissed: { stream_key: string; label: string | null }[];
};
type Manual = { id: number; kind: 'home' | 'car' | 'other' | 'loan' | 'metal' | 'crypto' | 'collectible'; name: string; value: number; loan_kind: string | null;
  quantity: number | null; unit: string | null; unit_price: number | null; symbol: string | null;
  rate: number | null; min_payment: number | null; details?: Details; updated_at: string };
type Snapshot = { account_id: string; date: string; balance: number | null };
type Dashboard = { accounts: Account[]; transactions: Txn[]; liabilities: Liability[]; holdings: Holding[]; manual: Manual[]; snapshots: Snapshot[]; asset_classes?: Record<string, AssetClass> };

// ---------- helpers ----------
const $ = <T extends HTMLElement = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector(sel) as T;
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
// Privacy mode: every dollar amount renders as $••• (remembered per browser).
let privacy = localStorage.getItem('projector_privacy') === '1';
const MASK = '$•••';
const money = (n: number | null | undefined, cur = 'USD', cents = true) =>
  privacy && n != null ? MASK :
  n == null ? '—' : new Intl.NumberFormat('en-US', { style: 'currency', currency: cur || 'USD', maximumFractionDigits: cents ? 2 : 0, minimumFractionDigits: cents ? 2 : 0 }).format(n);
// Privacy mode also swaps account names, last-4 digits and your property names for generic labels.
const GENERIC: Record<string, string> = { checking: 'Checking', savings: 'Savings', 'credit card': 'Credit card', 'money market': 'Money market', cd: 'CD', mortgage: 'Mortgage', student: 'Student loan', auto: 'Auto loan' };
const aName = (a: { name: string; type: string; subtype: string | null; nickname?: string | null }) =>
  privacy ? GENERIC[a.subtype ?? ''] ?? (a.type === 'credit' ? 'Credit card' : a.type === 'depository' ? 'Bank account' : a.type === 'loan' ? 'Loan' : a.type === 'investment' ? 'Investment account' : 'Account') : a.nickname || a.name;
const aMask = (a: { mask: string | null }) => (privacy ? '••••' : a.mask ? `••${a.mask}` : '');
const maskHtml = (a: { mask: string | null }) => (aMask(a) ? ` <span class="muted small">${esc(aMask(a))}</span>` : '');
// Axis labels: enough digits that neighbouring gridlines never read the same ($1.05M, $1.1M, $1.15M).
const axisLabel = (n: number) => (privacy ? '$••' : new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', notation: 'compact', maximumSignificantDigits: 4 }).format(n));
const compact = (n: number) => privacy ? '$••' : new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', notation: 'compact', maximumFractionDigits: 1 }).format(n);
const monthKey = (d: string) => d.slice(0, 7);
const monthLabel = (k: string, long = false) => new Date(`${k}-15T12:00:00`).toLocaleDateString('en-US', long ? { month: 'long', year: 'numeric' } : { month: 'short' });
const titleCase = (s: string | null) => (s ? s.toLowerCase().replace(/_/g, ' ').replace(/\band\b/g, '&').replace(/^./, (c) => c.toUpperCase()) : 'Uncategorized');
const ago = (iso: string | null) => {
  if (!iso) return 'never';
  const m = Math.round((Date.now() - Date.parse(iso)) / 60000);
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
};

async function api<T = any>(path: string, opts: { method?: string; body?: unknown } = {}): Promise<T> {
  const r = await fetch(path, {
    method: opts.method ?? (opts.body ? 'POST' : 'GET'),
    headers: opts.body ? { 'Content-Type': 'application/json' } : undefined,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(data.message || `Request failed (${r.status})`), { data, status: r.status });
  return data;
}

let toastTimer = 0;
function toast(msg: string, error = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = `toast${error ? ' error' : ''}`;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (t.hidden = true), error ? 7000 : 3500);
}

const tip = () => $('#tooltip');
function showTip(e: MouseEvent | FocusEvent, html: string) {
  const t = tip();
  t.innerHTML = html;
  t.hidden = false;
  const rect = (e.target as Element).getBoundingClientRect();
  const x = 'clientX' in e && e.clientX ? e.clientX : rect.left + rect.width / 2;
  const y = 'clientY' in e && e.clientY ? e.clientY : rect.top;
  t.style.left = `${Math.min(window.innerWidth - t.offsetWidth - 8, Math.max(8, x - t.offsetWidth / 2))}px`;
  t.style.top = `${Math.max(8, y - t.offsetHeight - 12)}px`;
}
const hideTip = () => (tip().hidden = true);

// ---------- state ----------
let st: Status;
let dash: Dashboard = { accounts: [], transactions: [], liabilities: [], holdings: [], manual: [], snapshots: [], asset_classes: {} };
let all: Dashboard = dash; // everything, including hidden accounts (only the Accounts section uses it)
let showHidden = false;
let selectedMonth = '';
let txnLimit = 100;
let streams: Stream[] = [];   // what's shown: detected minus removed, plus your own
let detected: Stream[] = [];
let recurringCfg: RecurringCfg = { custom: [], dismissed: [] };
const addOpen: Record<string, boolean> = { bills: false, income: false };
let editingLimit = '';
let recentCat = '';   // category pill picked in Last 48 hours ('' = all)
let editingManual = 0;
let editingName = false;
let acctRange: '1M' | '3M' | '6M' | '1Y' | 'ALL' = 'ALL';
let nwRange: '1M' | '3M' | '6M' | '1Y' | 'ALL' = 'ALL';
// Chart: full width above the net worth numbers, or hidden (remembered per browser).
// Shown on every page load; Hide lasts until the page is reloaded.
let nwView: 'wide' | 'hidden' = 'wide';
function setNwView(v: typeof nwView) { nwView = v; hideTip(); render(); }
const nwShow: Record<'net' | 'assets' | 'debts', boolean> = { net: true, assets: false, debts: false };
let addManualOpen: '' | 'asset' | 'debt' = '';
let openStream = '';
let openCat: string | null = null;   // category expanded in Where it went
// Recurring table sorting, per section. Both start with the biggest amount first.
const recSort: Record<'bills' | 'income', { key: 'name' | 'cadence' | 'amount' | 'next' | 'source'; dir: 1 | -1 }> = {
  bills: { key: 'amount', dir: -1 }, income: { key: 'amount', dir: -1 },
};   // recurring item whose payment history is expanded
let txMonth = iso(new Date()).slice(0, 7);
let calMonth = iso(new Date()).slice(0, 7);   // month in the middle of the calendar
let calDay = '';                  // day picked in the calendar ('' = no detail panel)
let linkHandler: LinkHandler | null = null;

// Spending = posted outflows in real spending categories. Transfers between your own accounts,
// card payments and income are excluded so a card payment isn't counted twice.
const NOT_SPENDING = new Set(['INCOME', 'TRANSFER_IN', 'TRANSFER_OUT', 'LOAN_PAYMENTS', 'LOAN_DISBURSEMENTS']);
const isSpending = (t: Txn) => !t.pending && !NOT_SPENDING.has(t.pfc_primary ?? '');

// ---------- Plaid Link ----------
async function initLink() {
  const btn = $<HTMLButtonElement>('#add-bank-btn');
  btn.disabled = true;
  linkHandler?.destroy();
  linkHandler = null;
  try {
    const { link_token } = await api<{ link_token: string }>('/api/link/token', { method: 'POST', body: {} });
    // Kept for the OAuth redirect return (only used if a redirect URI is configured).
    localStorage.setItem('projector_link_token', link_token);
    linkHandler = createHandler(link_token);
  } catch (e) {
    toast(`Couldn't prepare bank linking: ${(e as Error).message}`, true);
  }
}

function createHandler(token: string, receivedRedirectUri?: string, openOnLoad = false): LinkHandler {
  const handler = Plaid.create({
    token,
    receivedRedirectUri,
    onLoad: () => {
      document.querySelectorAll<HTMLButtonElement>('[data-add-bank]').forEach((b) => (b.disabled = false));
      $<HTMLButtonElement>('#add-bank-btn').disabled = false;
      if (openOnLoad) handler.open(); // OAuth resume opens without waiting for a click
    },
    onSuccess: async (public_token, metadata) => {
      if (location.pathname === '/oauth-return') history.replaceState(null, '', '/');
      toast(`Connecting ${metadata.institution?.name ?? 'your bank'}… importing transactions`);
      try {
        const r = await api('/api/link/exchange', {
          body: {
            public_token,
            metadata: {
              link_session_id: metadata.link_session_id,
              institution: metadata.institution,
              accounts: (metadata.accounts ?? []).map((a: any) => ({ id: a.id, mask: a.mask, subtype: a.subtype, type: a.type, name: a.name })),
            },
          },
        });
        toast(r.sync?.ok === false ? 'Connected. First import hit a snag; it will retry on Refresh.' : 'Bank account added.');
      } catch (e: any) {
        toast(e.message, true);
      }
      await refreshAll();
      initLink(); // fresh link_token for the next connection
    },
    onExit: (err, metadata) => {
      if (location.pathname === '/oauth-return') history.replaceState(null, '', '/');
      api('/api/link/event', { body: { kind: 'exit', error: err, metadata } }).catch(() => {});
      // err null = the user just closed Link: nothing to do.
      if (err) {
        toast(err.display_message || 'Linking didn’t finish. You can try again.', true);
        initLink();
      }
    },
    onEvent: (event_name, metadata) => {
      if (['OPEN', 'SELECT_INSTITUTION', 'OPEN_OAUTH', 'SUBMIT_CREDENTIALS', 'HANDOFF', 'EXIT', 'ERROR', 'FAIL_OAUTH', 'CLOSE_OAUTH'].includes(event_name)) {
        api('/api/link/event', { body: { kind: 'event', event_name, metadata } }).catch(() => {});
      }
    },
  });
  return handler;
}

function openLink() {
  if (linkHandler) linkHandler.open();
}

async function reconnect(itemId: string) {
  try {
    const { link_token } = await api<{ link_token: string }>('/api/link/token/update', { body: { item_id: itemId } });
    localStorage.setItem('projector_link_token', link_token);
    const h = Plaid.create({
      token: link_token,
      onLoad: () => h.open(),
      // Update mode: no new public_token to exchange; the existing connection keeps working.
      onSuccess: async () => {
        h.destroy();
        toast('Reconnected. Syncing…');
        try {
          await api(`/api/items/${encodeURIComponent(itemId)}/repaired`, { method: 'POST', body: {} });
        } catch (e: any) {
          toast(e.message, true);
        }
        refreshAll();
      },
      onExit: (err, metadata) => {
        h.destroy();
        api('/api/link/event', { body: { kind: 'exit', error: err, metadata } }).catch(() => {});
        if (err) toast(err.display_message || 'Reconnect didn’t finish.', true);
      },
    });
  } catch (e: any) {
    toast(e.message, true);
  }
}

async function removeItem(itemId: string, name: string) {
  if (!confirm(`Disconnect ${name}?\n\nIts accounts and transactions will be removed from Projector.\n\nIf your Plaid account is on the free Trial (10 connections), disconnecting does NOT give the connection back: adding ${name} again uses another one. If it just stopped updating, use Reconnect instead.`)) return;
  try {
    await api(`/api/items/${encodeURIComponent(itemId)}`, { method: 'DELETE' });
    toast(`${name} disconnected.`);
  } catch (e: any) {
    toast(e.message, true);
  }
  refreshAll();
}

// ---------- sync ----------
// While a sync runs, poll its progress and show it on the bank logos and in their menu.
let liveProgress: SyncProgress | null = null;
function showProgress(p: SyncProgress | null) {
  liveProgress = p;
  const items = itemById();
  if (p?.running) {
    const done = p.order.filter((id) => ['ok', 'error'].includes(p.state[id]?.status)).length;
    const cur = p.order.find((id) => p.state[id]?.status === 'syncing');
    $('#sync-status').textContent = `Syncing ${Math.min(done + 1, p.order.length)} of ${p.order.length}${cur ? ` · ${items.get(cur)?.institution_name ?? ''}` : ''}…`;
  }
  const menu = document.getElementById('bank-menu');
  if (menu && st?.items.length) {
    const wasOpen = menu.querySelector('details')?.open;
    menu.innerHTML = bankMenuHtml();
    if (wasOpen) menu.querySelector('details')!.open = true;
    menu.querySelectorAll<HTMLButtonElement>('[data-reconnect]').forEach((x) => (x.onclick = () => reconnect(x.dataset.reconnect!)));
    menu.querySelectorAll<HTMLButtonElement>('[data-remove]').forEach((x) => (x.onclick = () => removeItem(x.dataset.remove!, x.dataset.name!)));
  }
}

async function sync() {
  const btn = $<HTMLButtonElement>('#refresh-btn');
  btn.disabled = true;
  $('#sync-status').textContent = 'Syncing…';
  let polling = true;
  const poll = async () => {
    while (polling) {
      try { const s = await api<Status>('/api/status'); if (polling && s.sync_progress) showProgress(s.sync_progress); } catch { /* keep going */ }
      await new Promise((r) => setTimeout(r, 700));
    }
  };
  poll();
  try {
    const r = await api('/api/sync', { body: {} });
    polling = false;
    if (r.skipped) toast(`Just synced. Try again in ${r.next_allowed_in_s}s.`);
    if (!r.skipped) {
      const failed = (r.results ?? []).filter((x: any) => !x.ok);
      if (failed.length) toast(`${failed.length} connection(s) need attention.`, true);
    }
  } catch (e: any) {
    toast(e.message, true);
  } finally {
    polling = false;
    btn.disabled = false;
  }
  await refreshAll();
  // Keep the per-bank results visible in the menu until the next page load.
  if (st.sync_progress?.order.length) showProgress(st.sync_progress);
}

// ---------- rendering ----------
async function refreshAll() {
  [st, all, recurringCfg] = await Promise.all([
    api<Status>('/api/status'),
    api<Dashboard>('/api/dashboard'),
    api<RecurringCfg>('/api/recurring'),
  ]);
  // Hidden accounts drop out of every total, chart and list except the Accounts section.
  const visible = new Set(all.accounts.filter((a) => !isHidden(a)).map((a) => a.account_id));
  dash = {
    accounts: all.accounts.filter((a) => visible.has(a.account_id)),
    transactions: all.transactions.filter((t) => visible.has(t.account_id)),
    liabilities: all.liabilities.filter((l) => visible.has(l.account_id)),
    holdings: all.holdings.filter((h) => visible.has(h.account_id)),
    manual: all.manual ?? [],
    snapshots: (all.snapshots ?? []).filter((x) => visible.has(x.account_id)),
    asset_classes: all.asset_classes ?? {},
  };
  const dismissed = new Set(recurringCfg.dismissed.map((d) => d.stream_key));
  // On a card or loan account, money coming in is a payment toward the debt, not income
  // (it's already counted as a bill on the account that paid it), so leave it out.
  const debtIds = new Set(dash.accounts.filter((x) => x.type === 'credit' || x.type === 'loan').map((x) => x.account_id));
  detected = detectStreams(dash.transactions.filter((t) => !(debtIds.has(t.account_id) && t.amount < 0)));
  streams = [
    ...detected.filter((s) => !dismissed.has(s.key)),
    ...recurringCfg.custom.map((c): Stream => ({
      key: `custom:${c.id}`, label: c.label, account_id: '', category: null, cadence: c.cadence as Cadence,
      intervalDays: CADENCE_DAYS[c.cadence as Cadence] ?? 30.4, amount: c.amount, amountVaries: false,
      lastDate: c.anchor_date, count: 0, logo_url: null, txnIds: [], customId: c.id,
    })),
  ];
  render();
}

// Hidden = hidden by you, or automatically when it has a $0 balance and no transactions
// (unless you chose to show it).
const isAutoHidden = (a: Account) => !a.current_balance && a.txn_count === 0;
const isHidden = (a: Account) => a.hidden_pref === 1 || (a.hidden_pref == null && isAutoHidden(a));

async function mutate(path: string, method: string, body?: unknown, done?: string) {
  try {
    await api(path, { method, body: body ?? {} });
    if (done) toast(done);
  } catch (e: any) {
    toast(e.message, true);
  }
  await refreshAll();
}

// ---------- bank badges ----------
const itemById = () => new Map(st.items.map((i) => [i.item_id, i]));
function initials(name: string) {
  const words = name.replace(/[^A-Za-z0-9 ]/g, '').split(/\s+/).filter(Boolean);
  const keep = words.filter((w) => !/^(bank|of|the|na|inc|co)$/i.test(w));
  const src = keep.length ? keep : words;
  return (src.length === 1 ? src[0].slice(0, 2) : src[0][0] + src[1][0]).toUpperCase();
}
function badge(item: Item | undefined, size: 'sm' | 'md' = 'sm') {
  const name = item?.institution_name ?? 'Bank';
  if (item?.institution_logo) return `<img class="bank ${size}" src="data:image/png;base64,${esc(item.institution_logo)}" alt="${esc(name)}">`;
  const color = item?.institution_color && /^#[0-9a-f]{6}$/i.test(item.institution_color) ? item.institution_color : '#3a3a3f';
  return `<span class="bank ${size}" style="background:${color}" role="img" aria-label="${esc(name)}">${esc(initials(name))}</span>`;
}

function render() {
  document.title = st.appName;
  $('#app-name').textContent = st.appName;
  const b = $('#env-badge');
  // Only flag test data; real bank data needs no badge.
  b.hidden = st.env !== 'sandbox';
  b.textContent = 'Sandbox: test data';
  b.className = 'badge';
  $('#add-bank-btn').hidden = false;
  $('#bank-menu').innerHTML = st.items.length ? bankMenuHtml() : '';

  const main = $('#main');
  if (!st.configured) {
    $('#refresh-btn').hidden = true;
    main.innerHTML = setupHtml();
    return;
  }
  $('#refresh-btn').hidden = st.items.length === 0;
  const last = st.items.map((i) => i.last_synced_at).filter(Boolean).sort()[0] ?? null;
  $('#sync-status').textContent = st.items.length ? `Updated ${ago(last)}` : '';

  if (st.items.length === 0) {
    main.innerHTML = onboardingHtml();
    wireAddBank(main);
    return;
  }

  const route = parseRoute();
  const tab: Tab = route?.kind === 'tab' ? route.id : route?.kind === 'holding' ? 'investments' : 'overview';
  renderTabs(tab);
  if (route && route.kind !== 'tab') { renderDetailPage(route); wireAll(main); return; }

  main.innerHTML = brokenHtml() + (tab === 'investments' ? investmentsTabHtml() : tab === 'spending' ? spendingTabHtml() : tab === 'transactions' ? '<section class="sheet" id="txns"></section>' : tab === 'debt' ? debtTabHtml() : overviewTabHtml());
  wireAll(main);
}

// Tabs in the top bar. Account, item and holding pages belong to Accounts.
function renderTabs(active: Tab) {
  const tabs: [Tab, string, string][] = [['overview', 'Overview', '#/'], ['spending', 'Cash flow', '#/cash-flow'], ['investments', 'Invest', '#/investments'], ['transactions', 'Activity', '#/transactions'], ['debt', 'Debt', '#/debt']];
  // Small line icons; on phones the tabs become a bottom bar with icon + short label.
  const icon: Record<Tab, string> = {
    overview: '<path d="M4 11.5 12 5l8 6.5V20h-5v-5h-6v5H4z"/>',
    transactions: '<path d="M5 6h14M5 12h14M5 18h9"/>',
    investments: '<path d="M4 18l5-6 4 3 7-8M14 7h6v6"/>',
    spending: '<rect x="4" y="5" width="16" height="15" rx="2"/><path d="M4 10h16M9 3v4M15 3v4"/>',
    debt: '<path d="M12 4v16M8 8h6a3 3 0 0 1 0 6H9a3 3 0 0 0 0 6h7"/>',
  };
  const short: Record<Tab, string> = { overview: 'Overview', transactions: 'Activity', investments: 'Invest', spending: 'Cash flow', debt: 'Debt' };
  $('#tabs').innerHTML = tabs.map(([id, label, href]) => `<a class="tab${id === active ? ' on' : ''}" href="${href}"${id === active ? ' aria-current="page"' : ''}>
    <svg class="ico" viewBox="0 0 24 24" aria-hidden="true">${icon[id]}</svg><span class="lbl-long">${label}</span><span class="lbl-short">${short[id]}</span></a>`).join('');
}

const hasHoldings = () => dash.holdings.some((h) => Math.abs(h.value ?? 0) >= 0.005);

function overviewTabHtml() {
  return `<div class="layout">
      <div class="col-main">
        <section class="sheet" id="overview">${overviewHtml()}</section>
        <section class="sheet" id="upcoming">${upcomingHtml()}</section>
        <section class="sheet" id="debtfree">${debtFreeCardHtml()}</section>
      </div>
      <aside class="col-side">
        <section class="sheet side" id="recent">${recentHtml()}</section>
        <section class="sheet side" id="credit">${creditUsageHtml()}</section>
        <section class="sheet side" id="loans">${loansHtml()}</section>
      </aside>
    </div>`;
}


// Donut of value by account. Three colors at most (the limit that stays colorblind-safe for a pie);
// anything past the top three is grouped as Other. Every slice is also named in the legend.
const DONUT_COLORS = ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac'];
function donutHtml(parts: [string, number, string][], total: number, keep = 3) {
  const top = parts.slice(0, keep);
  const rest = parts.slice(keep).reduce((t, p) => t + p[1], 0);
  const slices: [string, number, string | null, string][] = top.map((p, i) => [p[0], p[1], p[2], DONUT_COLORS[i]]);
  // One leftover account keeps its own name; two or more become "Other".
  if (rest > 0) slices.push(parts.length === keep + 1 ? [parts[keep][0], rest, parts[keep][2], '#8a93a3'] : [`Other (${parts.length - keep})`, rest, null, '#8a93a3']);
  return donutCore(slices, total, 'By account', (id) => (id.startsWith('m:') ? `#/item/${id.slice(2)}` : `#/account/${encodeURIComponent(id)}`));
}

// Draws a donut plus its legend. slices: [label, value, link id or null, color].
function donutCore(slices: [string, number, string | null, string][], total: number, aria: string, href: ((id: string) => string) | null, notes: Record<string, string> = {}) {
  const R = 70, r = 46, cx = 90, cy = 90;
  let ang = -Math.PI / 2;
  const arcs = slices.map(([label, v, , color]) => {
    const frac = total ? v / total : 0;
    const a0 = ang, a1 = ang + frac * Math.PI * 2;
    ang = a1;
    if (frac >= 0.9999) return `<circle cx="${cx}" cy="${cy}" r="${(R + r) / 2}" fill="none" stroke="${color}" stroke-width="${R - r}"><title>${esc(label)}</title></circle>`;
    const large = a1 - a0 > Math.PI ? 1 : 0;
    const p = (rad: number, a: number) => `${(cx + rad * Math.cos(a)).toFixed(2)},${(cy + rad * Math.sin(a)).toFixed(2)}`;
    return `<path class="slice" d="M${p(R, a0)} A${R},${R} 0 ${large} 1 ${p(R, a1)} L${p(r, a1)} A${r},${r} 0 ${large} 0 ${p(r, a0)} Z" fill="${color}" data-tip="${esc(label)}: ${esc(money(v, 'USD', false))} (${Math.round(frac * 100)}%)"/>`;
  }).join('');
  return `<div class="donut-wrap">
      <svg viewBox="0 0 180 180" class="donut" role="img" aria-label="${esc(aria)}">${arcs}
        <text x="${cx}" y="${cy - 2}" text-anchor="middle" class="d-total">${esc(compact(total))}</text><text x="${cx}" y="${cy + 14}" text-anchor="middle" class="d-sub">total</text></svg>
      <div class="d-legend">${slices.map(([label, v, id, color]) => `<div class="d-row"><i style="background:${color}"></i>
        <span class="d-name">${id && href ? `<a class="alink" href="${href(id)}">${esc(label)}</a>` : esc(label)}${id && notes[id] ? `<span class="d-note">${notes[id]}</span>` : ''}</span>
        <span class="num">${money(v, 'USD', false)}</span><span class="num muted">${total ? Math.round((v / total) * 100) : 0}%</span></div>`).join('')}</div>
    </div>`;
}

// Investments tab: summary, a breakdown by account, then every holding.
// Invest tab: one view, two switches. Show investment accounts only or everything you own,
// grouped by type or by account. The holdings table below always lists investment holdings.
let invScope: 'inv' | 'all' = localStorage.getItem('projector_inv_scope') === 'all' ? 'all' : 'inv';
let invGroup: 'type' | 'account' = localStorage.getItem('projector_inv_group') === 'account' ? 'account' : 'type';
function investmentsTabHtml() {
  const hs = dash.holdings.filter((h) => Math.abs(h.value ?? 0) >= 0.005);
  if (!hs.length && invScope === 'inv') invScope = 'all';
  const withCost = hs.filter((h) => h.cost_basis != null);
  const gain = withCost.reduce((t, h) => t + (h.value ?? 0) - (h.cost_basis ?? 0), 0);
  const cost = withCost.reduce((t, h) => t + (h.cost_basis ?? 0), 0);
  const invTotal = hs.reduce((t, h) => t + (h.value ?? 0), 0);
  const own = ownSums();
  const ownTotal = [...own.values()].reduce((t, v) => t + v, 0);
  const total = invScope === 'inv' ? invTotal : ownTotal;
  const accts = new Map(dash.accounts.map((a) => [a.account_id, a]));
  // By account: investment accounts from their holdings, or every account and thing you own.
  let rows: [string, number, string][];
  if (invScope === 'inv') {
    const byAcct = new Map<string, number>();
    for (const h of hs) byAcct.set(h.account_id, (byAcct.get(h.account_id) ?? 0) + (h.value ?? 0));
    rows = [...byAcct.entries()].map(([id, v]) => [accts.get(id) ? aName(accts.get(id)!) : 'Account', v, id] as [string, number, string]);
  } else {
    rows = [
      ...dash.accounts.filter((a) => a.type !== 'credit' && a.type !== 'loan' && (a.current_balance ?? 0) >= 0.5).map((a) => [aName(a), a.current_balance ?? 0, a.account_id] as [string, number, string]),
      ...dash.manual.filter((m) => m.kind !== 'loan' && m.value >= 0.5).map((m) => [mName(m), m.value, `m:${m.id}`] as [string, number, string]),
    ];
  }
  rows.sort((x, y) => y[1] - x[1]);
  const tile = (l: string, v: string, cls = '') => `<div class="tile2"><div class="t2-l">${l}</div><div class="t2-v num ${cls}">${v}</div></div>`;
  const seg = (name: string, cur: string, opts: [string, string][]) => `<div class="seg" role="group" aria-label="${name}">${opts.map(([v, l]) => `<button class="seg-b${v === cur ? ' on' : ''}" data-${name}="${v}" aria-pressed="${v === cur}">${l}</button>`).join('')}</div>`;
  return `<section class="sheet">
      <div class="inv-switch">
        ${seg('inv-scope', invScope, [['inv', 'Investment accounts'], ['all', 'Everything you own']])}
        ${seg('inv-group', invGroup, [['type', 'By type'], ['account', 'By account']])}
      </div>
      <div class="inv-summary">
        <div class="inv-stats">
          <div class="t2-l">${invScope === 'inv' ? 'Investments' : 'Everything you own'}</div><div class="inv-big num">${money(total, 'USD', false)}</div>
          <div class="tiles2 inv-tiles">
            ${hs.length ? tile(invScope === 'inv' ? 'Gain or loss' : 'Investment gain or loss', `${gain >= 0 ? '+' : '−'}${money(Math.abs(gain), 'USD', false)}${cost ? ` (${gain >= 0 ? '+' : '−'}${Math.abs((gain / cost) * 100).toFixed(1)}%)` : ''}`, gain >= 0 ? 'in' : 'down') : ''}
            ${invScope === 'inv' ? tile('Holdings', String(hs.length)) : tile('Investments', `${money(invTotal, 'USD', false)}`)}
            ${tile(invScope === 'inv' ? 'Accounts' : 'Share invested', invScope === 'inv' ? String(rows.length) : `${ownTotal ? Math.round((invTotal / ownTotal) * 100) : 0}%`)}
          </div>
          ${hs.length ? '<p class="muted small" style="margin:10px 0 0">Gain or loss counts only holdings whose cost basis your broker shares.</p>' : ''}
        </div>
        <div class="inv-pie">${invGroup === 'type' ? typeDonutHtml(hs, own) : donutHtml(rows, total, invScope === 'all' ? 5 : 3)}</div>
      </div>
    </section>
    ${hs.length ? '<section class="sheet" id="holdings"></section>' : ''}`;
}

// One donut by type: asset classes of the holdings, or every kind of thing you own.
function typeDonutHtml(hs: Holding[], own: Map<OwnKind, number>, scope = invScope) {
  if (scope === 'all') {
    const slices = OWN_ORDER.filter((k) => (own.get(k) ?? 0) >= 0.5).map((k) => [OWN_LABEL[k], own.get(k)!, k, OWN_COLOR[k]] as [string, number, string, string]).sort((x, y) => y[1] - x[1]);
    return donutCore(slices, slices.reduce((t, x) => t + x[1], 0), 'Everything you own by type', null);
  }
  const sums = new Map<AssetClass, number>();
  let funds = 0, single = 0;
  for (const h of hs) {
    const c = classOf(h);
    sums.set(c, (sums.get(c) ?? 0) + (h.value ?? 0));
    if (c === 'stocks') { if (h.type === 'equity') single += h.value ?? 0; else funds += h.value ?? 0; }
  }
  const slices = ASSET_CLASS_ORDER.filter((c) => (sums.get(c) ?? 0) > 0.5).map((c) => [ASSET_CLASS_LABEL[c], sums.get(c)!, c, ASSET_CLASS_COLOR[c]] as [string, number, string, string]).sort((x, y) => y[1] - x[1]);
  const notes: Record<string, string> = {};
  if (single > 0.5 && funds > 0.5) notes.stocks = `${compact(funds)} in ETFs and funds, ${compact(single)} in single stocks`;
  return donutCore(slices, slices.reduce((t, x) => t + x[1], 0), 'Investments by type', null, notes);
}

// ---------- asset classes ----------
// What a holding really is, for the "By type" donut. ETFs and funds count by what they hold, so a bond ETF
// is Bonds and a gold ETF is Metals. Order of precedence: your choice > well-known tickers > Plaid's type.
type AssetClass = 'stocks' | 'bonds' | 'cash' | 'crypto' | 'metals' | 'other';
const ASSET_CLASS_ORDER: AssetClass[] = ['stocks', 'bonds', 'cash', 'crypto', 'metals', 'other'];
const ASSET_CLASS_LABEL: Record<AssetClass, string> = { stocks: 'Stocks', bonds: 'Bonds', cash: 'Cash', crypto: 'Crypto', metals: 'Gold & metals', other: 'Other' };
// Color follows the class, never its rank (validated categorical slots 1–5, grey for Other).
const ASSET_CLASS_COLOR: Record<AssetClass, string> = { stocks: '#257de0', bonds: '#f47230', cash: '#00b894', crypto: '#f2a600', metals: '#ee7fac', other: '#8a93a3' };
// Well-known public funds whose type alone would mislead. Not anyone's personal data.
const KNOWN_CLASS: Record<string, AssetClass> = Object.fromEntries([
  ...'BND AGG BNDX TLT IEF SHY IEI GOVT SCHZ SCHR SCHO SCHP VGIT VGSH VGLT BIV BSV BLV EDV VCIT VCSH VTC LQD HYG JNK USHY MUB VTEB TIP VTIP SGOV BIL SHV USFR TFLO JPST MINT FBND IUSB BOND VBTLX VBMFX FXNAX SWAGX'.split(' ').map((t) => [t, 'bonds']),
  ...'GLD IAU GLDM SGOL AAAU BAR OUNZ SLV SIVR PPLT PALL'.split(' ').map((t) => [t, 'metals']),
  ...'IBIT FBTC GBTC BITB ARKB HODL BTCO BRRR EZBC BTC ETHA FETH ETHE ETH BITO'.split(' ').map((t) => [t, 'crypto']),
  ...'SPAXX FDRXX FZFXX SPRXX SWVXX SNVXX SNOXX VMFXX VUSXX'.split(' ').map((t) => [t, 'cash']),
]);
function guessClass(h: Holding): AssetClass {
  const t = (h.ticker ?? '').toUpperCase();
  if (t && KNOWN_CLASS[t]) return KNOWN_CLASS[t];
  if (/^CUR:/.test(t)) return 'cash';
  switch (h.type) {
    case 'cash': return 'cash';
    case 'cryptocurrency': return 'crypto';
    case 'fixed income': return 'bonds';
    case 'equity': case 'etf': case 'mutual fund': return 'stocks';
    default: return 'other';   // options, loans, anything Plaid can't type
  }
}
const classOf = (h: Holding): AssetClass => (h.ticker && dash.asset_classes?.[h.ticker.toUpperCase()]) || guessClass(h);
const TYPE_LABEL: Record<string, string> = { equity: 'stock', etf: 'ETF', 'mutual fund': 'fund', 'fixed income': 'bond', cash: 'cash', cryptocurrency: 'crypto', derivative: 'option' };
function classSelect(h: Holding) {
  if (!h.ticker) return `<span class="muted small">${ASSET_CLASS_LABEL[classOf(h)]}</span>`;
  const cur = classOf(h);
  const mine = !!dash.asset_classes?.[h.ticker.toUpperCase()];
  return `<select class="catsel clssel" data-ticker="${esc(h.ticker)}" aria-label="Type for ${esc(h.ticker)}" title="${mine ? 'Set by you' : `Guessed${h.type ? ` from Plaid: ${TYPE_LABEL[h.type] ?? h.type}` : ''}`}. Changes every ${esc(h.ticker)} position.">
    ${ASSET_CLASS_ORDER.map((c) => `<option value="${c}"${c === cur ? ' selected' : ''}>${ASSET_CLASS_LABEL[c]}</option>`).join('')}</select>${h.type && TYPE_LABEL[h.type] && h.type !== 'equity' && h.type !== 'cash' ? ` <span class="muted small">${TYPE_LABEL[h.type]}</span>` : ''}`;
}

function spendingTabHtml() {
  return `<section class="sheet" id="calendar" aria-label="Bill calendar"></section>
    <section class="sheet" id="income"></section>
    <section class="sheet" id="bills"></section>
    <div class="row-2"><section class="sheet" id="monthly"></section><section class="sheet" id="categories"></section></div>`;
}

// Wires whatever is on the page; each part only runs if its section exists.
function wireAll(main: HTMLElement) {
  main.querySelectorAll<HTMLButtonElement>('[data-hide]').forEach((x) => (x.onclick = () => mutate(`/api/accounts/${encodeURIComponent(x.dataset.hide!)}`, 'PATCH', { hidden: true })));
  main.querySelectorAll<HTMLButtonElement>('[data-unhide]').forEach((x) => (x.onclick = () => mutate(`/api/accounts/${encodeURIComponent(x.dataset.unhide!)}`, 'PATCH', { hidden: false })));
  const sh = document.getElementById('toggle-hidden');
  if (sh) sh.onclick = () => { showHidden = !showHidden; render(); };
  main.querySelectorAll<HTMLButtonElement>('[data-reconnect]').forEach((x) => (x.onclick = () => reconnect(x.dataset.reconnect!)));
  main.querySelectorAll<HTMLButtonElement>('[data-remove]').forEach((x) => (x.onclick = () => removeItem(x.dataset.remove!, x.dataset.name!)));
  wireAddBank(main);
  const menu = $('#bank-menu');
  menu.querySelectorAll<HTMLButtonElement>('[data-reconnect]').forEach((x) => (x.onclick = () => reconnect(x.dataset.reconnect!)));
  menu.querySelectorAll<HTMLButtonElement>('[data-remove]').forEach((x) => (x.onclick = () => removeItem(x.dataset.remove!, x.dataset.name!)));
  if (document.getElementById('credit')) wireCredit();
  wireManual(main);
  main.querySelectorAll<HTMLSelectElement>('[data-loan-acct]').forEach((x) => (x.onchange = () => mutate(`/api/accounts/${encodeURIComponent(x.dataset.loanAcct!)}`, 'PATCH', { loan_kind: x.value }, 'Loan type saved.')));
  main.querySelectorAll<HTMLSelectElement>('[data-loan-manual]').forEach((x) => (x.onchange = () => mutate(`/api/manual/${x.dataset.loanManual}`, 'PATCH', { loan_kind: x.value }, 'Loan type saved.')));
  if (document.getElementById('nw-chart')) renderNetWorthChart();
  main.querySelectorAll<HTMLButtonElement>('[data-nw-view]').forEach((b) => (b.onclick = () => setNwView(b.dataset.nwView as typeof nwView)));
  main.querySelectorAll<HTMLButtonElement>('[data-rcat]').forEach((b) => (b.onclick = () => { recentCat = b.dataset.rcat ?? ''; render(); }));
  if (document.getElementById('calendar')) renderCalendar();
  if (document.getElementById('bills')) renderRecurring('bills');
  if (document.getElementById('income')) renderRecurring('income');
  if (document.getElementById('monthly')) renderMonthly();
  if (document.getElementById('categories')) renderCategories();
  if (document.getElementById('holdings')) renderHoldings();
  main.querySelectorAll<HTMLButtonElement>('[data-inv-scope]').forEach((b) => (b.onclick = () => { invScope = b.dataset.invScope as typeof invScope; localStorage.setItem('projector_inv_scope', invScope); render(); }));
  main.querySelectorAll<HTMLButtonElement>('[data-inv-group]').forEach((b) => (b.onclick = () => { invGroup = b.dataset.invGroup as typeof invGroup; localStorage.setItem('projector_inv_group', invGroup); render(); }));
  fitOwnLabels();
  ownObs?.disconnect();
  const ob = document.querySelector('.own-bar');
  if (ob) { ownObs = new ResizeObserver(() => fitOwnLabels()); ownObs.observe(ob); }
  main.querySelectorAll<HTMLElement>('.own-seg').forEach((el) => { el.addEventListener('mousemove', (e) => showTip(e, esc(el.dataset.tip ?? ''))); el.addEventListener('mouseleave', hideTip); });
  main.querySelectorAll<SVGPathElement>('.slice').forEach((el) => { el.addEventListener('mousemove', (e) => showTip(e, el.dataset.tip ?? '')); el.addEventListener('mouseleave', hideTip); });
  if (document.getElementById('txns') && !parseRoute()?.kind.match(/account/)) renderTxns();
  if (document.getElementById('debtplan')) wireDebtPlan(main);
}


function wireAddBank(root: ParentNode) {
  root.querySelectorAll<HTMLButtonElement>('[data-add-bank]').forEach((x) => {
    x.disabled = !linkHandler;
    x.onclick = openLink;
  });
}

function setupHtml() {
  return `<section class="sheet setup">
    <h1 style="font-size:34px;margin-bottom:10px">Connect your Plaid account</h1>
    <p class="muted">Projector runs on <em>your</em> Plaid developer account, so your bank data only ever goes between your bank, Plaid and this server.</p>
    <ol>
      <li>Sign up or log in at <a href="https://dashboard.plaid.com/overview" target="_blank" rel="noopener">dashboard.plaid.com</a> and request <strong>Production</strong> access.</li>
      <li>Open <a href="https://dashboard.plaid.com/developers/keys" target="_blank" rel="noopener">Developers → Keys</a> and copy your <strong>client_id</strong> and <strong>Production secret</strong>.</li>
      <li>On the server, put them in the <code>.env</code> file next to <code>docker-compose.yml</code> as <code>PLAID_CLIENT_ID</code> and <code>PLAID_SECRET</code>, with <code>PLAID_ENV=production</code>.</li>
      <li>Restart the app (<code>docker compose up -d --force-recreate</code>) and reload this page.</li>
    </ol>
    <p class="muted small">Keys stay on the server. Never paste them into a chat, an email or the browser.</p>
  </section>`;
}

function onboardingHtml() {
  const sandbox = st.env === 'sandbox';
  return `<section class="sheet hero">
    <h1>Last month, this month, next month.</h1>
    <p>Add a bank account and Projector shows your net worth, today’s spending and the bills coming up.</p>
    <button class="btn primary big" data-add-bank disabled>Add a bank account</button>
    ${sandbox ? `<p class="muted small" style="margin-top:14px">Sandbox: pick any test bank (e.g. First Platypus Bank) and sign in with <code>user_good</code> / <code>pass_good</code>.</p>` : ''}
    <ul class="trust">
      <li>Your bank password goes to Plaid and your bank, never to Projector</li>
      <li>Read-only access: nothing here can move money</li>
      <li>Access tokens are encrypted on this server</li>
      <li>Disconnect a bank anytime</li>
    </ul>
  </section>`;
}

// Only a broken connection earns space at the top.
function brokenHtml() {
  const broken = st.items.filter((i) => i.error_code);
  if (!broken.length) return '';
  return broken.map((i) => `<div class="alert">${badge(i)}<span><strong>${esc(i.institution_name ?? 'A bank')}</strong> stopped updating. ${esc(i.error_message || 'Sign in again to reconnect it.')}</span>
    <button class="btn small primary" data-reconnect="${esc(i.item_id)}">Reconnect</button></div>`).join('');
}

// ---------- net worth ----------
const ASSET_GROUPS: [string, string][] = [['depository', 'Cash'], ['investment', 'Investments'], ['other', 'Other assets']];
const DEBT_GROUPS: [string, string][] = [['credit', 'Credit cards'], ['loan', 'Loans']];
const groupOf = (a: Account) => (['depository', 'investment', 'credit', 'loan'].includes(a.type) ? a.type : 'other');

function accountRow(a: Account, hidden: boolean) {
  const extra =
    a.type === 'depository' && a.available_balance != null && a.available_balance !== a.current_balance ? `${money(a.available_balance)} available`
    : a.type === 'credit' && limitOf(a) ? `of ${money(limitOf(a), 'USD', false)} limit` : '';
  const why = hidden ? (a.hidden_pref === 1 ? 'Hidden by you' : 'Hidden: $0, no activity')
    : a.type === 'credit' ? '' : a.type === 'loan' ? `${LOAN_KIND_LABEL[loanKindOf(a)]}, ${itemById().get(a.item_id)?.institution_name ?? ''}` : (a.subtype ?? '');
  const line2 = [why, extra].filter(Boolean).join(' · ');
  return `<div class="acct${hidden ? ' is-hidden' : ''}"${line2 ? ` title="${esc(line2)}"` : ''}>
    ${a.type === 'loan' ? `<span class="micon" title="${LOAN_KIND_LABEL[loanKindOf(a)]}">${LOAN_ICONS[loanKindOf(a)]}${linkMark(`a:${a.account_id}`)}</span>` : badge(itemById().get(a.item_id))}
    <div class="acct-main"><div class="l1" title="${esc(aName(a))}"><a class="alink" href="#/account/${encodeURIComponent(a.account_id)}">${esc(aName(a))}</a>${maskHtml(a)}</div>
      ${line2 ? `<div class="l2 muted small">${line2}</div>` : ''}</div>
    <div class="num acct-bal">${money(a.current_balance, a.currency ?? 'USD')}</div>
    ${hidden
      ? `<button class="btn small ghost" data-unhide="${esc(a.account_id)}" aria-label="Unhide ${esc(aName(a))}" title="Count this account in totals again">Unhide</button>`
      : `<button class="btn small ghost acct-hide" data-hide="${esc(a.account_id)}" aria-label="Hide ${esc(aName(a))}" title="Leaves this account and its transactions out of every total and chart">Hide</button>`}
  </div>`;
}

// Icons for things you track by hand (simple line drawings, inherit text color).
const ICONS: Record<Manual['kind'], string> = {
  home: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 11.5 12 4l9 7.5M5.5 9.5V20h13V9.5M10 20v-5.5h4V20"/></svg>',
  car: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 16.5V12l2-5h12l2 5v4.5M4 16.5h16M4 16.5V19h3v-2.5M17 16.5V19h3v-2.5M4 12h16"/><circle cx="7.5" cy="14.2" r=".9"/><circle cx="16.5" cy="14.2" r=".9"/></svg>',
  other: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8 12 4l8 4v8l-8 4-8-4zM4 8l8 4 8-4M12 12v8"/></svg>',
  loan: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16v11H4zM4 11h16M8 15h3"/></svg>',
  metal: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 19l2-5h6l2 5zM11 19l2-5h6l2 5zM7 14l2-5h6l2 5"/></svg>',
  collectible: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5l2.5 5.2 5.7.8-4.1 4 1 5.6L12 16.4l-5.1 2.7 1-5.6-4.1-4 5.7-.8z"/></svg>',
  crypto: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M10 7.5v9M12.5 7.5v1M12.5 15.5v1M9 8.5h4.2a1.9 1.9 0 0 1 0 3.8H9h4.6a1.9 1.9 0 0 1 0 3.8H9"/></svg>',
};
// Loan categories: guessed from the bank's subtype and the loan's name, changeable by you.
type LoanKind = 'mortgage' | 'auto' | 'student' | 'personal' | 'heloc' | 'other';
const LOAN_KIND_LABEL: Record<LoanKind, string> = { mortgage: 'Mortgage', auto: 'Auto loan', student: 'Student loan', personal: 'Personal loan', heloc: 'Home equity', other: 'Other loan' };
const LOAN_ICONS: Record<LoanKind, string> = {
  mortgage: ICONS.home,
  auto: ICONS.car,
  student: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 9l10-5 10 5-10 5zM6 11v5c3 2.5 9 2.5 12 0v-5M22 9v6"/></svg>',
  personal: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="8" r="3.5"/><path d="M5 20c.8-3.8 3.6-6 7-6s6.2 2.2 7 6"/></svg>',
  heloc: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 11.5 12 4l9 7.5M5.5 9.5V20h13V9.5M12 11v6M9 14h6"/></svg>',
  other: ICONS.loan,
};
function guessLoanKind(name: string, subtype: string | null): LoanKind {
  const t = `${subtype ?? ''} ${name}`.toLowerCase();
  if (/mortgage|home loan/.test(t)) return 'mortgage';
  if (/home equity|heloc|line of credit/.test(t)) return 'heloc';
  if (/\bauto\b|car|vehicle|truck|motor/.test(t)) return 'auto';
  if (/student|education/.test(t)) return 'student';
  if (/personal|consumer|installment/.test(t)) return 'personal';
  return 'other';
}
const loanKindOf = (a: Account): LoanKind => (a.loan_kind_pref as LoanKind) || guessLoanKind(a.name, a.subtype);
const manualLoanKind = (m: Manual): LoanKind => (m.loan_kind as LoanKind) || guessLoanKind(m.name, null);
const loanKindSelect = (attr: string, id: string | number, cur: LoanKind) =>
  `<select class="kindsel" ${attr}="${esc(String(id))}" aria-label="Loan type">${(Object.keys(LOAN_KIND_LABEL) as LoanKind[]).map((k) => `<option value="${k}"${k === cur ? ' selected' : ''}>${LOAN_KIND_LABEL[k]}</option>`).join('')}</select>`;

const KIND_LABEL: Record<Manual['kind'], string> = { home: 'Home', car: 'Vehicle', other: 'Other asset', loan: 'Loan or mortgage', metal: 'Precious metal', crypto: 'Crypto', collectible: 'Collectible' };
// Metals and crypto are priced: value = amount × price per unit (entered by you for now).
const isPriced = (m: Manual) => m.kind === 'metal' || m.kind === 'crypto';
const UNIT_LABEL: Record<string, string> = { oz: 'oz', g: 'g', kg: 'kg', coin: '' };
const METALS = ['Gold', 'Silver', 'Platinum', 'Palladium', 'Other'];
const fmtQty = (q: number | null) => (q == null ? '—' : q.toLocaleString('en-US', { maximumFractionDigits: 8 }));
function amountText(m: Manual) {
  if (privacy) return '•••';
  return m.kind === 'crypto' ? `${fmtQty(m.quantity)} ${esc(m.symbol ?? '')}` : `${fmtQty(m.quantity)} ${UNIT_LABEL[m.unit ?? 'oz']}`;
}
const priceText = (m: Manual) => (m.kind === 'crypto' ? money(m.unit_price) : `${money(m.unit_price)}/${UNIT_LABEL[m.unit ?? 'oz']}`);
const ASSET_MANUAL_GROUPS: [string, string, Manual['kind'][]][] = [
  ['property', 'Property & vehicles', ['home', 'car', 'other']],
  ['alt', 'Alternative investments', ['metal', 'crypto', 'collectible']],
];

const mName = (m: Manual) => (privacy ? KIND_LABEL[m.kind] : m.name);

function manualRow(m: Manual) {
  if (editingManual === m.id) {
    const unitWord = m.kind === 'crypto' ? (m.symbol || 'coins') : UNIT_LABEL[m.unit ?? 'oz'];
    return `<form class="manual-form edit-card" data-manual="${m.id}">
      <div class="edit-head"><span class="micon">${m.kind === 'loan' ? LOAN_ICONS[manualLoanKind(m)] : ICONS[m.kind]}</span><strong>Update ${esc(KIND_LABEL[m.kind].toLowerCase())}</strong></div>
      <label>Name<input name="name" value="${esc(m.name)}" placeholder="Name" required maxlength="80"></label>
      ${isPriced(m)
        ? `<div class="edit-row"><label>Amount (${esc(unitWord)})<input name="quantity" type="number" min="0" step="any" value="${m.quantity ?? ''}" placeholder="e.g. 1.5" required></label>
           <label>Price per ${m.kind === 'crypto' ? 'coin' : esc(unitWord)}<input name="unit_price" type="number" min="0" step="any" value="${m.unit_price ?? ''}" placeholder="e.g. 2650" required></label></div>`
        : `<label>${m.kind === 'loan' ? 'Amount you owe' : 'What it’s worth'}<input name="value" type="number" min="0" step="1" value="${Math.round(m.value)}" required></label>`}
      <div class="edit-actions"><button class="btn small primary">Save</button><button type="button" class="btn small ghost" data-cancel-edit>Cancel</button>
        <button type="button" class="btn small ghost quiet" data-del-manual="${m.id}" data-name="${esc(m.name)}">Delete</button></div>
    </form>`;
  }
  const sub = isPriced(m) ? `${amountText(m)} × ${priceText(m)} · ${ago(m.updated_at)}` : `${m.kind === 'loan' ? LOAN_KIND_LABEL[manualLoanKind(m)] : KIND_LABEL[m.kind]} · your value, ${ago(m.updated_at)}`;
  return `<div class="acct" title="${esc(sub)}">
    <span class="micon">${m.kind === 'loan' ? LOAN_ICONS[manualLoanKind(m)] : ICONS[m.kind]}${m.kind === 'loan' ? linkMark(`m:${m.id}`) : linkMark(null, m)}</span>
    <div class="acct-main"><div class="l1" title="${esc(mName(m))}"><a class="alink" href="#/item/${m.id}">${esc(mName(m))}</a></div><div class="l2 muted small">${isPriced(m) ? `${amountText(m)} × ${priceText(m)} · ${ago(m.updated_at)}` : `${m.kind === 'loan' ? LOAN_KIND_LABEL[manualLoanKind(m)] : KIND_LABEL[m.kind]} · your value, ${ago(m.updated_at)}`}</div></div>
    <div class="num acct-bal">${money(m.value, 'USD', false)}</div>
    <button class="btn small ghost acct-hide" data-edit-manual="${m.id}" aria-label="Update ${esc(mName(m))}">Update</button>
  </div>`;
}

function columnHtml(title: string, groups: [string, string][], visible: Account[], hidden: Account[]) {
  const sum = (l: Account[]) => l.reduce((s, a) => s + (a.current_balance ?? 0), 0);
  const isDebt = title === 'Debts';
  const manual = dash.manual.filter((m) => (m.kind === 'loan') === isDebt);
  const manualTotal = manual.reduce((s, m) => s + m.value, 0);
  const total = sum(visible.filter((a) => groups.some(([g]) => g === groupOf(a)))) + manualTotal;
  const body = groups.map(([g, label]) => {
    // Groups keep their order (Cash, Investments, …); accounts inside a group go highest balance first.
    const byBal = (x: Account, y: Account) => (y.current_balance ?? 0) - (x.current_balance ?? 0);
    const v = visible.filter((a) => groupOf(a) === g).sort(byBal);
    const h = showHidden ? hidden.filter((a) => groupOf(a) === g).sort(byBal) : [];
    if (!v.length && !h.length) return '';
    return `<div class="acct-group"><h4><span>${label}</span><span class="num">${money(sum(v), 'USD', false)}</span></h4>
      ${v.map((a) => accountRow(a, false)).join('')}${h.map((a) => accountRow(a, true)).join('')}</div>`;
  }).join('') + (isDebt ? [['loan', 'Loans you entered', ['loan']] as [string, string, Manual['kind'][]]] : ASSET_MANUAL_GROUPS).map(([, label, kinds]) => {
    const list = manual.filter((m) => kinds.includes(m.kind)).sort((x, y) => y.value - x.value);
    if (!list.length) return '';
    return `<div class="acct-group"><h4><span>${label}</span><span class="num">${money(list.reduce((t, m) => t + m.value, 0), 'USD', false)}</span></h4>
      ${list.map(manualRow).join('')}</div>`;
  }).join('');
  const kinds = isDebt ? (['loan'] as const) : (['home', 'car', 'metal', 'crypto', 'collectible', 'other'] as const);
  const col = isDebt ? 'debt' : 'asset';
  const form = addManualOpen === col ? `<form class="manual-add" data-col="${col}" autocomplete="off">
      ${kinds.length > 1 ? `<div class="kinds" role="radiogroup" aria-label="What is it?">${kinds.map((k, i) => `<label class="kind"><input type="radio" name="kind" value="${k}"${i === 0 ? ' checked' : ''}><span>${ICONS[k]}${KIND_LABEL[k]}</span></label>`).join('')}</div>`
        : `<input type="hidden" name="kind" value="loan"><div class="kinds" role="radiogroup" aria-label="Loan type">${(Object.keys(LOAN_KIND_LABEL) as LoanKind[]).map((k, i) => `<label class="kind"><input type="radio" name="loan_kind" value="${k}"${i === 0 ? ' checked' : ''}><span>${LOAN_ICONS[k]}${LOAN_KIND_LABEL[k]}</span></label>`).join('')}</div>`}
      <div class="f-metal manual-add-row">
        <select name="metal" aria-label="Metal">${METALS.map((x) => `<option>${x}</option>`).join('')}</select>
        <input name="m_qty" type="number" min="0" step="any" placeholder="Weight" aria-label="Weight">
        <select name="unit" aria-label="Unit"><option value="oz">troy oz</option><option value="g">grams</option><option value="kg">kg</option></select>
      </div>
      <div class="f-metal manual-add-row"><input name="m_price" type="number" min="0" step="any" placeholder="Price per unit, e.g. 2650" aria-label="Price per unit"></div>
      <div class="f-crypto manual-add-row">
        <input name="coin" placeholder="Coin, e.g. BTC" aria-label="Coin" maxlength="20" style="max-width:120px">
        <input name="c_qty" type="number" min="0" step="any" placeholder="How much, e.g. 0.25" aria-label="Amount">
        <input name="c_price" type="number" min="0" step="any" placeholder="Price per coin" aria-label="Price per coin">
      </div>
      <input name="name" class="f-named" placeholder="${isDebt ? 'Name, e.g. Home mortgage' : 'Name, e.g. 12 Oak St or 2019 Civic'}" aria-label="Name" maxlength="80">
      <div class="manual-add-row"><input name="value" class="f-valued" type="number" min="0" step="1" placeholder="${isDebt ? 'Amount you still owe' : 'What it’s worth'}" aria-label="Value">
      <button class="btn small primary">Add</button><button type="button" class="btn small ghost quiet" data-cancel-manual>Cancel</button></div>
      ${isDebt ? '' : '<p class="muted small f-hint" style="margin:0">Keep values current yourself. Zillow or Redfin for a home, Kelley Blue Book for a car; for metals and crypto enter today’s price per unit (live prices may come later).</p>'}
    </form>` : '';
  return `<div class="ov-col"><div class="ov-head"><span>${title}</span>
      <button class="textbtn add-mini" data-add-manual="${col}" aria-label="${isDebt ? 'Add a debt, like a loan or mortgage' : 'Add an asset, like a house or car'}">+ ${isDebt ? 'Add debt' : 'Add asset'}</button>
      <span class="num ov-total">${money(total, 'USD', false)}</span></div>
    ${form}
    ${body || '<p class="muted small">None connected.</p>'}</div>`;
}

function overviewHtml() {
  const visible = all.accounts.filter((a) => !isHidden(a));
  const hidden = all.accounts.filter(isHidden);
  const sum = (types: string[]) => visible.filter((a) => types.includes(groupOf(a))).reduce((s, a) => s + (a.current_balance ?? 0), 0);
  const manualSum = (debt: boolean) => dash.manual.filter((m) => (m.kind === 'loan') === debt).reduce((s, m) => s + m.value, 0);
  const assets = sum(['depository', 'investment', 'other']) + manualSum(false);
  const debts = sum(['credit', 'loan']) + manualSum(true);
  // The chart sits in the Net worth column, above the number. Show and Hide share one spot.
  return `<div class="overview">
      <div class="ov-net">
        ${nwView === 'wide' ? '<div id="nw-chart" class="nw-chart"></div>'
          : '<div class="nw-collapsed"><span class="nw-tools"><button class="textbtn" data-nw-view="wide">Show chart</button></span></div>'}
        <div class="muted">Net worth</div>
        <div class="big num">${money(assets - debts, 'USD', false)}</div>
        <div class="ov-eq"><span class="muted">Assets</span><span class="num">${money(assets, 'USD', false)}</span></div>
        <div class="ov-eq"><span class="muted">Debts</span><span class="num">−${money(debts, 'USD', false)}</span></div>
        ${hidden.length ? `<button class="btn small ghost" id="toggle-hidden" style="margin-top:14px">${showHidden ? 'Stop showing' : 'View'} ${hidden.length} hidden account${hidden.length > 1 ? 's' : ''}</button>` : ''}
      </div>
      ${columnHtml('Assets', ASSET_GROUPS, visible, hidden)}
      ${columnHtml('Debts', DEBT_GROUPS, visible, hidden)}
    </div>
    ${ownMixHtml()}`;
}

// "What you own": every asset by kind in one stacked bar. Brokerage accounts are split by their
// holdings with the same rules as the Invest tab, so a bond ETF is Bonds here too.
type OwnKind = AssetClass | 'realestate' | 'vehicles' | 'collectibles';
const OWN_ORDER: OwnKind[] = ['stocks', 'bonds', 'cash', 'crypto', 'metals', 'realestate', 'vehicles', 'collectibles', 'other'];
const OWN_LABEL: Record<OwnKind, string> = { ...ASSET_CLASS_LABEL, stocks: 'Stocks & funds', realestate: 'Real estate', vehicles: 'Vehicles', collectibles: 'Collectibles' };
// Fixed per kind, in validated slot order so neighbours in the bar stay distinguishable.
const OWN_COLOR: Record<OwnKind, string> = { ...ASSET_CLASS_COLOR, realestate: '#008a17', vehicles: '#6a4ce2', collectibles: '#ec4647' };
// Dark text on light fills, white on dark ones (relative luminance).
function inkOn(hex: string) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.3;
}
// Labels sit inside their segment when they fit; the ones that don't are listed under the bar, in the same order.
function fitOwnLabels() {
  const bar = document.querySelector<HTMLElement>('.own-bar');
  const rest = document.querySelector<HTMLElement>('.own-rest');
  if (!bar || !rest) return;
  const tight = new Set<string>();
  bar.querySelectorAll<HTMLElement>('.own-seg').forEach((seg) => {
    seg.classList.remove('tight', 'short');
    const lbl = seg.querySelector<HTMLElement>('.own-lbl')!;
    const fits = () => lbl.scrollWidth <= seg.clientWidth - 12;
    if (fits()) return;
    seg.classList.add('short');   // drop the dollar amount, keep name and %
    if (!fits()) { seg.classList.add('tight'); tight.add(seg.dataset.key!); }
  });
  rest.querySelectorAll<HTMLElement>('.own-key').forEach((k) => (k.hidden = !tight.has(k.dataset.key!)));
  rest.hidden = tight.size === 0;
}
let ownObs: ResizeObserver | null = null;

// Everything you own, by kind. Brokerage accounts are split by their holdings (same rules as Invest).
function ownSums() {
  const sums = new Map<OwnKind, number>();
  const add = (k: OwnKind, v: number) => { if (v) sums.set(k, (sums.get(k) ?? 0) + v); };
  for (const a of dash.accounts) {
    const bal = a.current_balance ?? 0;
    if (a.type === 'depository') add('cash', bal);
    else if (a.type === 'investment') {
      const hs = dash.holdings.filter((h) => h.account_id === a.account_id);
      let seen = 0;
      for (const h of hs) { add(classOf(h), h.value ?? 0); seen += h.value ?? 0; }
      // Whatever the holdings don't explain (no holdings data, rounding): crypto exchanges count as crypto.
      if (Math.abs(bal - seen) >= 0.5) add(/crypto/i.test(a.subtype ?? '') ? 'crypto' : hs.length ? 'cash' : 'stocks', bal - seen);
    } else if (a.type !== 'credit' && a.type !== 'loan') add('other', bal);
  }
  for (const m of dash.manual) {
    const k: OwnKind | null = m.kind === 'home' ? 'realestate' : m.kind === 'car' ? 'vehicles' : m.kind === 'collectible' ? 'collectibles'
      : m.kind === 'crypto' ? 'crypto' : m.kind === 'metal' ? 'metals' : m.kind === 'other' ? 'other' : null;
    if (k) add(k, m.value);
  }
  return sums;
}

function ownMixHtml() {
  const sums = ownSums();

  // Biggest first; each kind keeps its own color wherever it lands.
  const parts = OWN_ORDER.filter((k) => (sums.get(k) ?? 0) >= 0.5).map((k) => [k, sums.get(k)!] as [OwnKind, number]).sort((x, y) => y[1] - x[1]);
  const total = parts.reduce((t, p) => t + p[1], 0);
  if (!total || parts.length < 2) return '';
  // Home equity: real estate minus mortgages and home equity lines.
  const re = sums.get('realestate') ?? 0;
  const mortgages = dash.accounts.filter((a) => a.type === 'loan' && ['mortgage', 'heloc'].includes(loanKindOf(a))).reduce((t, a) => t + Math.max(0, a.current_balance ?? 0), 0)
    + dash.manual.filter((m) => m.kind === 'loan' && ['mortgage', 'heloc'].includes(manualLoanKind(m))).reduce((t, m) => t + m.value, 0);
  const equity = re > 0.5 && mortgages > 0.5 ? Math.max(0, re - mortgages) : null;
  const pct = (v: number) => { const p = (v / total) * 100; return p < 1 ? '<1%' : `${Math.round(p)}%`; };
  const tipOf = (k: OwnKind, v: number) => `${OWN_LABEL[k]}: ${money(v, 'USD', false)} (${pct(v)})${k === 'realestate' && equity != null ? `, ${money(equity, 'USD', false)} equity after mortgages` : ''}`;
  return `<div class="own-mix">
      <div class="own-head"><h3>What you own</h3><span class="num">${money(total, 'USD', false)}</span></div>
      <div class="own-bar" role="img" aria-label="${esc(`What you own by kind: ${parts.map(([k, v]) => `${OWN_LABEL[k]} ${pct(v)}`).join(', ')}`)}">
        ${parts.map(([k, v]) => `<span class="own-seg${inkOn(OWN_COLOR[k]) ? ' dark-ink' : ''}" style="flex-grow:${v.toFixed(2)};background:${OWN_COLOR[k]}" data-tip="${esc(tipOf(k, v))}" data-key="${k}">
          <span class="own-lbl"><b>${OWN_LABEL[k]}</b><span class="num">${privacy ? '' : `<span class="v">${compact(v)} · </span>`}${esc(pct(v))}</span></span></span>`).join('')}
      </div>
      <div class="own-rest" hidden>${parts.map(([k, v]) => `<span class="own-key" data-key="${k}"><i style="background:${OWN_COLOR[k]}"></i>${OWN_LABEL[k]} <span class="num">${privacy ? '' : `${compact(v)} `}<span class="muted">${esc(pct(v))}</span></span></span>`).join('')}</div>
      ${equity != null ? `<div class="muted small own-eq">Real estate equity after mortgages: <span class="num">${money(equity, 'USD', false)}</span></div>` : ''}
    </div>`;
}

// ---------- Overview tab pieces ----------
function netWorthCardHtml() {
  const visible = all.accounts.filter((a) => !isHidden(a));
  const sumT = (types: string[]) => visible.filter((a) => types.includes(groupOf(a))).reduce((t, a) => t + (a.current_balance ?? 0), 0);
  const man = (kinds: Manual['kind'][]) => dash.manual.filter((m) => kinds.includes(m.kind)).reduce((t, m) => t + m.value, 0);
  const parts: [string, number, boolean][] = [
    ['Cash', sumT(['depository']), false], ['Investments', sumT(['investment']), false],
    ['Alternative', man(['metal', 'crypto', 'collectible']), false], ['Property & vehicles', man(['home', 'car', 'other']) + sumT(['other']), false],
    ['Credit cards', sumT(['credit']), true], ['Loans', sumT(['loan']) + man(['loan']), true],
  ];
  const assets = parts.filter((p) => !p[2]).reduce((t, p) => t + p[1], 0);
  const debts = parts.filter((p) => p[2]).reduce((t, p) => t + p[1], 0);
  return `<div class="nwgrid">
      <div class="nwgrid-chart">${nwView === 'wide' ? '<div id="nw-chart" class="nw-chart"></div>'
        : '<div class="nw-collapsed"><span class="nw-tools"><button class="textbtn" data-nw-view="wide">Show chart</button></span></div>'}</div>
      <div class="nwgrid-num">
        <div class="muted">Net worth</div>
        <div class="big num">${money(assets - debts, 'USD', false)}</div>
        <div class="ov-eq"><span class="muted">Assets</span><span class="num">${money(assets, 'USD', false)}</span></div>
        <div class="ov-eq"><span class="muted">Debts</span><span class="num">−${money(debts, 'USD', false)}</span></div>
        <div class="nw-parts">${parts.filter((p) => Math.abs(p[1]) >= 0.5).map(([l, v, d]) => `<a class="nw-part" href="#/"><span>${l}</span><span class="num${d ? ' debt' : ''}">${d ? '−' : ''}${money(v, 'USD', false)}</span></a>`).join('')}</div>
      </div>
    </div>`;
}

// The next 7 days as a classic one-week wall calendar, with expected bills and income written in.
function upcomingHtml() {
  const days: Date[] = [];
  for (let i = 0; i < 7; i++) { const d = new Date(); d.setHours(12, 0, 0, 0); d.setDate(d.getDate() + i); days.push(d); }
  const list = project(streams, new Date(new Date().setHours(0, 0, 0, 0)), new Date(days[6].getTime() + 12 * 3600_000));
  const byDay = new Map<string, Projected[]>();
  for (const p of list) (byDay.get(p.date) ?? byDay.set(p.date, []).get(p.date)!).push(p);
  // Bills already paid today show from the actual transactions.
  const today = todayIso();
  const outSum = list.filter((p) => p.stream.amount > 0).reduce((t, p) => t + p.stream.amount, 0);
  const inSum = list.filter((p) => p.stream.amount < 0).reduce((t, p) => t - p.stream.amount, 0);
  return `<div class="sheet-head"><h2>Coming up</h2><a class="textbtn small" href="#/cash-flow">Calendar</a></div>
    <div class="wk">
      <div class="wk-head">${days.map((d) => `<div>${d.toLocaleDateString('en-US', { weekday: 'short' })}</div>`).join('')}</div>
      <div class="wk-body">${days.map((d) => {
        const k = iso(d), items = byDay.get(k) ?? [];
        return `<div class="wk-day${k === today ? ' today' : ''}"><div class="wk-num"><b>${d.getDate()}</b>${d.getDate() === 1 ? `<span>${d.toLocaleDateString('en-US', { month: 'short' })}</span>` : ''}</div>
          ${items.map((p) => `<div class="wk-item${p.stream.amount < 0 ? ' in' : ''}" title="${esc(p.stream.label)} ${p.stream.amount < 0 ? '+' : '−'}${esc(money(Math.abs(p.stream.amount)))}"><span class="wk-amt">${p.stream.amount < 0 ? '+' : '−'}${money(Math.abs(p.stream.amount), 'USD', false)}</span><span class="wk-name">${esc(p.stream.label)}</span></div>`).join('')}</div>`;
      }).join('')}</div>
    </div>
    <div class="muted small" style="margin-top:8px">Next 7 days: <span class="num">−${money(outSum, 'USD', false)}</span> in bills${inSum ? `, <span class="num in">+${money(inSum, 'USD', false)}</span> coming in` : ''}</div>`;
}

// Spending this month so far vs the same point last month, and the top categories.
function thisMonthHtml() {
  const now = new Date();
  const key = ym(now), lastKey = addMonths(key, -1), dom = now.getDate();
  const spent = (k: string, upTo = 31) => dash.transactions.filter((t) => isSpending(t) && monthKey(t.date) === k && Number(t.date.slice(8)) <= upTo).reduce((x, t) => x + t.amount, 0);
  const cur = spent(key), prevSame = spent(lastKey, dom);
  const by = new Map<string, number>();
  for (const t of dash.transactions) if (isSpending(t) && monthKey(t.date) === key) by.set(t.pfc_primary ?? '', (by.get(t.pfc_primary ?? '') ?? 0) + t.amount);
  const top = [...by.entries()].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).slice(0, 5);
  const max = top[0]?.[1] ?? 1;
  const diff = cur - prevSame;
  return `<div class="sheet-head"><h2>${monthLabel(key, true).split(' ')[0]} so far</h2><a class="textbtn small" href="#/cash-flow">Cash flow</a></div>
    <div class="tm-big num">${money(cur, 'USD', false)}</div>
    <div class="muted small" style="margin-bottom:10px">${diff >= 0 ? '▲' : '▼'} ${money(Math.abs(diff), 'USD', false)} vs ${monthLabel(lastKey)} 1–${dom}</div>
    ${top.map(([k, v]) => `<div class="cat-row"><span>${esc(titleCase(k))}</span><div><div class="cat-fill" style="width:${(v / max) * 100}%"></div></div><span class="amt num">${money(v, 'USD', false)}</span></div>`).join('')}`;
}

// Accounts tab: the full Assets and Debts lists.
function accountsListHtml() {
  const visible = all.accounts.filter((a) => !isHidden(a));
  const hidden = all.accounts.filter(isHidden);
  return `<div class="sheet-head"><h2>Accounts</h2>
      ${hidden.length ? `<button class="btn small ghost" id="toggle-hidden">${showHidden ? 'Stop showing' : 'View'} ${hidden.length} hidden account${hidden.length > 1 ? 's' : ''}</button>` : ''}</div>
    <div class="overview two">
      ${columnHtml('Assets', ASSET_GROUPS, visible, hidden)}
      ${columnHtml('Debts', DEBT_GROUPS, visible, hidden)}
    </div>`;
}

// ---------- Debt plan ----------
type Debt = { id: string; kind: 'acct' | 'manual'; name: string; sub: string; balance: number; apr: number | null; aprSrc: string; min: number | null; minSrc: string; isMortgage: boolean };
// What-if controls on the Debt plan page. They start at zero on every visit and never touch saved data.
let debtExtra = 0;
let debtLump = 0;
const debtOff = new Set<string>();   // debts left out of the what-if

function debtList(): Debt[] {
  const items = itemById();
  const out: Debt[] = [];
  for (const a of dash.accounts) {
    if (a.type !== 'credit' && a.type !== 'loan') continue;
    const bal = a.current_balance ?? 0;
    if (bal <= 0.5) continue;
    const l = dash.liabilities.find((x) => x.account_id === a.account_id);
    let apr: number | null = null, aprSrc = '', min: number | null = null, minSrc = '';
    if (a.type === 'credit') {
      const p = (l?.aprs ?? []).find((x: any) => x.apr_type === 'purchase_apr')?.apr_percentage ?? null;
      apr = a.apr_override ?? p; aprSrc = a.apr_override != null ? 'yours' : p != null ? 'bank' : '';
      const m = l?.minimum_payment_amount ?? null;
      min = a.min_override ?? (m && m > 0 ? m : null); minSrc = a.min_override != null ? 'yours' : min != null ? 'bank' : '';
      if (min == null) { min = Math.max(25, Math.round(bal * 0.01 + (bal * (apr ?? 22)) / 1200)); minSrc = 'estimate'; }
    } else {
      const rate = l?.interest_rate_percentage ?? l?.interest_rate?.percentage ?? null;
      apr = a.apr_override ?? rate; aprSrc = a.apr_override != null ? 'yours' : rate != null ? 'bank' : '';
      const m = loanModel(a);
      min = a.min_override ?? (m ? Math.round(m.required * 100) / 100 : l?.next_payment_amount ?? l?.next_monthly_payment ?? null);
      minSrc = a.min_override != null ? 'yours' : min != null ? 'bank' : '';
    }
    out.push({ id: a.account_id, kind: 'acct', name: aName(a), sub: `${items.get(a.item_id)?.institution_name ?? ''} · ${a.type === 'loan' ? LOAN_KIND_LABEL[loanKindOf(a)] : 'Credit card'}`,
      balance: bal, apr, aprSrc, min, minSrc, isMortgage: a.type === 'loan' && ['mortgage', 'heloc'].includes(loanKindOf(a)) });
  }
  for (const m of dash.manual) {
    if (m.kind !== 'loan' || m.value <= 0.5) continue;
    const k = manualLoanKind(m);
    out.push({ id: String(m.id), kind: 'manual', name: mName(m), sub: `Entered by you · ${LOAN_KIND_LABEL[k]}`, balance: m.value,
      apr: m.rate, aprSrc: m.rate != null ? 'yours' : '', min: m.min_payment, minSrc: m.min_payment != null ? 'yours' : '', isMortgage: ['mortgage', 'heloc'].includes(k) });
  }
  return out;
}

type PlanResult = { months: number; interest: number; order: string[]; payoff: Record<string, number>; stuck: boolean; totals: number[]; after12: Record<string, number> };
// Month by month: interest accrues, every debt gets its minimum, and everything left over (your extra plus
// the minimums of debts already paid off) goes to the current target. Avalanche targets the highest rate,
// snowball the smallest balance. "Minimums only" pays each minimum and never rolls money over.
function simulate(debts: Debt[], extra: number, method: 'avalanche' | 'snowball' | 'minimums', lump = 0): PlanResult {
  const bal = new Map(debts.map((d) => [d.id, d.balance]));
  const budget = debts.reduce((t, d) => t + (d.min ?? 0), 0) + (method === 'minimums' ? 0 : extra);
  const target = [...debts].sort((a, b) => method === 'snowball' ? a.balance - b.balance : (b.apr ?? 0) - (a.apr ?? 0) || a.balance - b.balance);
  const payoff: Record<string, number> = {};
  let interest = 0, month = 0;
  const totals = [debts.reduce((t, d) => t + d.balance, 0)];
  const after12: Record<string, number> = {};   // each debt's balance a year from now
  while ([...bal.values()].some((v) => v > 0.005) && month < 600) {
    month++;
    for (const d of debts) { const b = bal.get(d.id)!; if (b > 0) { const i = (b * (d.apr ?? 0)) / 1200; bal.set(d.id, b + i); interest += i; } }
    let avail = budget + (month === 1 && method !== 'minimums' ? lump : 0);
    for (const d of debts) { const b = bal.get(d.id)!; if (b > 0) { const p = Math.min(d.min ?? 0, b, avail); bal.set(d.id, b - p); avail -= p; } }
    if (method !== 'minimums') for (const d of target) { if (avail <= 0) break; const b = bal.get(d.id)!; if (b > 0) { const p = Math.min(avail, b); bal.set(d.id, b - p); avail -= p; } }
    for (const d of debts) if (bal.get(d.id)! <= 0.005 && payoff[d.id] == null) payoff[d.id] = month;
    totals.push([...bal.values()].reduce((t, v) => t + Math.max(0, v), 0));
    if (month === 12) for (const [id, v] of bal) after12[id] = Math.max(0, v);
  }
  if (month < 12) for (const [id, v] of bal) after12[id] = Math.max(0, v);
  return { months: month, interest, order: target.map((d) => d.id), payoff, stuck: month >= 600, totals, after12 };
}

function debtTabHtml() {
  return `<section class="sheet" id="debtplan">
      <div class="sheet-head"><h2>Debt plan</h2><span class="muted small">Estimates from balances, rates and minimum payments</span></div>
      <div id="plan-body">${planBodyHtml()}</div>
      ${whatIfHtml()}
      <p class="muted small" style="margin:10px 0 0">Your extra payment plus the minimum of each debt you pay off rolls into the next target. Card minimums marked “est.” are guesses (1% of the balance plus interest, at least $25); click any rate or payment to set your own.</p>
    </section>`;
}

function planBodyHtml() {
  const debts = debtList();
  const active = debts.filter((d) => !debtOff.has(d.id));
  const missing = active.filter((d) => d.apr == null || d.min == null);
  const ready = missing.length === 0 && active.length > 0;
  const fmtM = (n: number) => monthYear(addMonthsTo(n));
  const av = ready ? simulate(active, debtExtra, 'avalanche', debtLump) : null;
  const sn = ready ? simulate(active, debtExtra, 'snowball', debtLump) : null;
  const mn = ready ? simulate(active, 0, 'minimums') : null;
  const best = av && sn ? (av.interest <= sn.interest ? 'avalanche' : 'snowball') : null;
  const card = (key: 'avalanche' | 'snowball', r: PlanResult, title: string, desc: string) => `<div class="plan-card${best === key ? ' best' : ''}">
      <div class="plan-top"><h3>${title}</h3>${best === key ? '<span class="pill best-pill">Least interest</span>' : ''}</div>
      <div class="muted small">${desc}</div>
      <div class="t2-l" style="margin-top:12px">Debt-free</div><div class="po-big">${r.stuck ? 'Not at this pace' : fmtM(r.months)}</div>
      <div class="muted">${r.stuck ? 'Payments don’t cover the interest; add more per month.' : `${spanText(r.months)} · ${money(r.interest, 'USD', false)} interest`}</div>
      ${mn && !r.stuck && !mn.stuck && mn.months > r.months ? `<div class="small in" style="margin-top:6px">${spanText(mn.months - r.months)} sooner and ${money(Math.max(0, mn.interest - r.interest), 'USD', false)} less interest than minimums only</div>` : ''}
    </div>`;
  const rateCell = (d: Debt) => d.apr != null
    ? `<button class="textbtn num" data-edit-apr="${esc(d.kind)}:${esc(d.id)}" title="Change">${d.apr}%</button>${d.aprSrc === 'yours' ? ' <span class="muted small">(yours)</span>' : ''}`
    : `<button class="btn small primary" data-edit-apr="${esc(d.kind)}:${esc(d.id)}">Set rate</button>`;
  const minCell = (d: Debt) => d.min != null
    ? `<button class="textbtn num" data-edit-min="${esc(d.kind)}:${esc(d.id)}" title="Change">${money(d.min)}</button>${d.minSrc === 'estimate' ? ' <span class="muted small">(est.)</span>' : d.minSrc === 'yours' ? ' <span class="muted small">(yours)</span>' : ''}`
    : `<button class="btn small primary" data-edit-min="${esc(d.kind)}:${esc(d.id)}">Set payment</button>`;
  const pos = (r: PlanResult | null, id: string) => (debtOff.has(id) ? '<span class="muted small">left out</span>' : r ? `<span class="ord">${r.order.indexOf(id) + 1}</span> ${r.payoff[id] ? fmtM(r.payoff[id]) : '—'}` : '—');
  const rank = (d: Debt) => (debtOff.has(d.id) ? 999 : av?.order.indexOf(d.id) ?? 0);
  return `${!debts.length ? '<p class="muted">No debts to plan. Nice.</p>'
        : !active.length ? '<div class="alert"><span>Every debt is left out. Tick at least one in the table to see a plan.</span></div>'
        : !ready ? `<div class="alert"><span>Set the missing interest rate or payment for ${missing.map((d) => `<strong>${esc(d.name)}</strong>`).join(', ')} below to see the plan.</span></div>`
        : `${debtHeroHtml(active, best === 'snowball' ? sn! : av!, best ?? 'avalanche')}
           <div class="plan-cards">${card('avalanche', av!, 'Avalanche', 'Pay the highest interest rate first. Usually saves the most money.')}${card('snowball', sn!, 'Snowball', 'Pay the smallest balance first. Quick wins keep you going.')}</div>
           <div class="row-2 plan-graphs">
             <div><h3 class="pg-title">Total debt over time</h3>${debtLinesHtml(av!, sn!, mn!)}</div>
             <div><h3 class="pg-title">Payoff timeline <span class="muted small">(${best === 'snowball' ? 'snowball' : 'avalanche'})</span></h3>${timelineHtml(active, best === 'snowball' ? sn! : av!)}</div>
           </div>`}
      ${debts.length ? `<div class="table-wrap"><table class="debt-table">
        <thead><tr><th class="inc-col" title="Include in the plan">In plan</th><th>Debt</th><th class="r">Balance</th><th class="r">Rate</th><th class="r">Monthly minimum</th><th>Avalanche: order, paid off</th><th>Snowball: order, paid off</th></tr></thead>
        <tbody>${[...debts].sort((a, b) => rank(a) - rank(b)).map((d) => `<tr class="${debtOff.has(d.id) ? 'off' : ''}">
          <td class="inc-col"><input type="checkbox" data-debt-on="${esc(d.id)}"${debtOff.has(d.id) ? '' : ' checked'} aria-label="Include ${esc(d.name)} in the plan"></td>
          <td><div>${d.kind === 'acct' ? `<a class="alink" href="#/account/${encodeURIComponent(d.id)}">${esc(d.name)}</a>` : `<a class="alink" href="#/item/${d.id}">${esc(d.name)}</a>`}</div><div class="muted small">${esc(d.sub)}</div></td>
          <td class="r num">${money(d.balance)}</td><td class="r">${rateCell(d)}</td><td class="r">${minCell(d)}</td>
          <td>${pos(av, d.id)}</td><td>${pos(sn, d.id)}</td></tr>`).join('')}</tbody></table></div>` : ''}`;
}

// The what-if panel at the bottom: drag the sliders and the whole plan above redraws.
function whatIfHtml() {
  if (!debtList().length) return '';
  const chips = [0, 100, 250, 500, 1000];
  return `<div class="whatif">
      <div class="wi-head"><h3>What if…</h3><button class="textbtn small" id="wi-reset">Reset</button></div>
      <div class="wi-grid">
        <div class="wi-ctl">
          <label for="debt-extra">Extra each month, on top of minimums</label>
          <div class="wi-row"><input type="range" id="debt-extra-r" min="0" max="3000" step="25" value="${Math.min(3000, debtExtra)}">
            <span class="money-in">$<input id="debt-extra" type="number" min="0" step="25" value="${debtExtra}"></span></div>
          <div class="wi-chips">${chips.map((c) => `<button class="rchip${c === debtExtra ? ' on' : ''}" data-extra="${c}">${c ? '+' + money(c, 'USD', false) : '$0'}</button>`).join('')}</div>
        </div>
        <div class="wi-ctl">
          <label for="debt-lump">One-time payment now</label>
          <div class="wi-row"><input type="range" id="debt-lump-r" min="0" max="25000" step="250" value="${Math.min(25000, debtLump)}">
            <span class="money-in">$<input id="debt-lump" type="number" min="0" step="250" value="${debtLump}"></span></div>
          <div class="muted small">A bonus, tax refund or savings, put toward the focus debt this month.</div>
        </div>
        <div class="wi-result" id="wi-result">${whatIfResultHtml()}</div>
      </div>
      <div class="muted small" style="margin-top:8px">Untick debts in the table to see the plan without them. Nothing here is saved.</div>
    </div>`;
}

function whatIfResultHtml() {
  const active = debtList().filter((d) => !debtOff.has(d.id));
  if (!active.length || active.some((d) => d.apr == null || d.min == null)) return '';
  const best = (extra: number, lump: number) => {
    const a = simulate(active, extra, 'avalanche', lump), b = simulate(active, extra, 'snowball', lump);
    return a.interest <= b.interest ? a : b;
  };
  const base = best(0, 0), now = best(debtExtra, debtLump);
  if (now.stuck) return `<div class="t2-l">Debt-free</div><div class="wi-big">Not at this pace</div>`;
  const sooner = base.stuck ? null : base.months - now.months;
  const saved = base.stuck ? null : base.interest - now.interest;
  return `<div class="t2-l">Debt-free</div><div class="wi-big">${monthYear(addMonthsTo(now.months))}</div>
    ${debtExtra || debtLump
      ? `<div class="wi-delta in">${sooner == null ? 'Possible now (not with $0 extra)' : `${sooner > 0 ? spanText(sooner) + ' sooner' : 'Same month'} · ${money(Math.max(0, saved ?? 0), 'USD', false)} less interest`}</div>
         <div class="muted small">compared with paying no extra</div>`
      : `<div class="muted small">${money(now.interest, 'USD', false)} interest along the way. Move a slider to compare.</div>`}`;
}

// Overview card: the debt plan in one glance.
function debtFreeCardHtml() {
  const debts = debtList();
  const head = `<div class="sheet-head"><h2>Debt plan</h2><a class="textbtn small" href="#/debt">Details</a></div>`;
  if (!debts.length) return `${head}<p class="muted">No debts. Nothing to plan.</p>`;
  const missing = debts.filter((d) => d.apr == null || d.min == null);
  if (missing.length) return `${head}<p class="muted small" style="margin:0 0 10px">Set the missing rate or payment for ${missing.map((d) => `<strong>${esc(d.name)}</strong>`).join(', ')} to see your goals.</p><a class="btn small primary" href="#/debt">Open Debt plan</a>`;
  const av = simulate(debts, debtExtra, 'avalanche'), sn = simulate(debts, debtExtra, 'snowball');
  const r = av.interest <= sn.interest ? av : sn;
  // The card leads with what to pay down now; the only date shown is debt-free except mortgages.
  const focus = debts.find((d) => d.id === r.order.find((id) => (r.payoff[id] ?? 999) > 0));
  const why = r === av ? 'highest interest rate' : 'smallest balance';
  const consumer = debts.filter((d) => !d.isMortgage);
  const cm = consumer.length ? Math.max(...consumer.map((d) => r.payoff[d.id] ?? Infinity)) : null;
  const fm = focus ? r.payoff[focus.id] : undefined;
  return `${head}
    ${focus ? `<div class="focus-hero">
      <div class="fh-main">
        <div class="t2-l">Focus now</div>
        <div class="fh-name">${focus.kind === 'acct' ? `<a class="alink" href="#/account/${encodeURIComponent(focus.id)}">${esc(focus.name)}</a>` : `<a class="alink" href="#/item/${focus.id}">${esc(focus.name)}</a>`}</div>
        <div class="muted small"><span class="num">${money(focus.balance, 'USD', false)}</span>${focus.apr != null ? ` · <strong class="num">${focus.apr}%</strong> APR` : ''} · ${why}</div>
      </div>
      <div class="fh-when"><div class="t2-l">Paid off</div><div class="fh-date">${fm ? monthYear(addMonthsTo(fm)) : 'Not at this pace'}</div><div class="muted small">${fm ? spanText(fm) : ''}</div></div>
    </div>` : ''}
    ${cm != null ? `<div class="fh-goal"><span>Debt-free except mortgages</span><strong>${cm === Infinity ? 'Not at this pace' : monthYear(addMonthsTo(cm))}</strong>${cm !== Infinity ? `<span class="muted small">${spanText(cm)}</span>` : ''}</div>` : ''}`;
}

// Big headline: debt-free date and a progress ring of how much of today's debt goes away in year one.
function debtHeroHtml(debts: Debt[], r: PlanResult, method: string) {
  const total = debts.reduce((t, d) => t + d.balance, 0);
  const afterYear = r.totals[Math.min(12, r.totals.length - 1)] ?? 0;
  const pct = total ? Math.round(((total - afterYear) / total) * 100) : 0;
  const C = 2 * Math.PI * 42;
  return `<div class="debt-hero">
      <svg class="ring" viewBox="0 0 100 100" role="img" aria-label="${pct}% paid off in the next 12 months">
        <circle cx="50" cy="50" r="42" class="ring-bg"/><circle cx="50" cy="50" r="42" class="ring-fg" stroke-dasharray="${(C * pct) / 100} ${C}" transform="rotate(-90 50 50)"/>
        <text x="50" y="48" text-anchor="middle" class="ring-pct">${pct}%</text><text x="50" y="62" text-anchor="middle" class="ring-sub">in 12 months</text></svg>
      <div><div class="t2-l">Debt-free with ${method}</div>
        <div class="dh-big">${r.stuck ? 'Not at this pace' : monthYear(addMonthsTo(r.months))}</div>
        <div class="muted">${r.stuck ? '' : `${spanText(r.months)} from now · ${money(total, 'USD', false)} to pay off · ${money(r.interest, 'USD', false)} interest along the way`}</div>
        <div class="small" style="margin-top:6px">Focus now: <strong>${esc(debts.find((d) => d.id === r.order.find((id) => (r.payoff[id] ?? 999) > 0))?.name ?? '')}</strong></div></div>
    </div>`;
}

// Three lines: avalanche, snowball and minimums only, total debt month by month.
function debtLinesHtml(av: PlanResult, sn: PlanResult, mn: PlanResult) {
  const W = 760, H = 300, padL = 54, padR = 8, padT = 10, padB = 22;
  const n = Math.min(600, Math.max(av.totals.length, sn.totals.length, mn.stuck ? av.totals.length * 1.5 : mn.totals.length));
  const max = Math.max(...av.totals, 1);
  const step = niceStep(max);
  const top = Math.ceil(max / step) * step;
  const x = (i: number) => padL + ((W - padL - padR) * i) / Math.max(1, n - 1);
  const y = (v: number) => padT + (H - padT - padB) * (1 - v / top);
  const line = (t: number[], color: string, dash = '') => `<path d="${t.slice(0, n).map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join('')}" fill="none" stroke="${color}" stroke-width="2.2"${dash ? ` stroke-dasharray="${dash}"` : ''} stroke-linejoin="round"/>`;
  let grid = '';
  for (let v = 0; v <= top + 0.001; v += step) grid += `<line class="gridline" x1="${padL}" x2="${W - padR}" y1="${y(v)}" y2="${y(v)}"/><text x="${padL - 5}" y="${y(v) + 4}" text-anchor="end">${axisLabel(v)}</text>`;
  const yrs = Math.ceil(n / 12);
  let xt = '';
  for (let k = 0; k <= yrs; k += Math.max(1, Math.ceil(yrs / 6))) xt += `<text x="${x(Math.min(n - 1, k * 12))}" y="${H - 6}" text-anchor="middle">${new Date().getFullYear() + k}</text>`;
  return `<div class="nw-legend"><span class="lg-key"><i style="background:#257de0"></i>Avalanche</span><span class="lg-key"><i style="background:#f47230"></i>Snowball</span><span class="lg-key"><i style="background:#8a93a3"></i>Minimums only</span></div>
    <svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="Total debt over time for each plan">${grid}${xt}
      ${line(mn.totals, '#8a93a3', '4 4')}${line(sn.totals, '#f47230')}${line(av.totals, '#257de0')}</svg>`;
}

// One bar per debt: from now until it's paid off, in the order it gets targeted.
function timelineHtml(debts: Debt[], r: PlanResult) {
  const end = Math.max(1, ...Object.values(r.payoff));
  const byOrder = [...debts].sort((a, b) => (r.payoff[a.id] ?? 999) - (r.payoff[b.id] ?? 999));
  return `<div class="timeline">${byOrder.map((d, i) => {
    const m = r.payoff[d.id];
    const pct = m ? Math.max(3, (m / end) * 100) : 100;
    return `<div class="tl-row"><div class="tl-name"><span class="ord">${i + 1}</span>${esc(d.name)}</div>
      <div class="tl-track"><div class="tl-bar" style="width:${pct}%;--h:${200 + (i * 37) % 120}"></div></div>
      <div class="tl-when num">${m ? monthYear(addMonthsTo(m)) : '—'}</div></div>`;
  }).join('')}</div>
    <p class="muted small" style="margin:8px 0 0">Each bar runs from today to the month that debt is gone.</p>`;
}

function wireDebtPlan(main: HTMLElement) {
  // Redraw only the plan and the result so the sliders keep focus while dragging.
  let raf = 0;
  const redraw = () => {
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(() => {
      const body = main.querySelector<HTMLElement>('#plan-body'), res = main.querySelector<HTMLElement>('#wi-result');
      if (body) body.innerHTML = planBodyHtml();
      if (res) res.innerHTML = whatIfResultHtml();
      main.querySelectorAll<HTMLButtonElement>('[data-extra]').forEach((b) => b.classList.toggle('on', Number(b.dataset.extra) === debtExtra));
      wireDebtRows(main);
    });
  };
  const pair = (rangeId: string, numId: string, set: (n: number) => void) => {
    const r = main.querySelector<HTMLInputElement>(rangeId), n = main.querySelector<HTMLInputElement>(numId);
    if (!r || !n) return;
    r.oninput = () => { n.value = r.value; set(Number(r.value)); redraw(); };
    n.oninput = () => { const v = Math.max(0, Number(n.value) || 0); r.value = String(v); set(v); redraw(); };
  };
  pair('#debt-extra-r', '#debt-extra', (v) => (debtExtra = v));
  pair('#debt-lump-r', '#debt-lump', (v) => (debtLump = v));
  main.querySelectorAll<HTMLButtonElement>('[data-extra]').forEach((b) => (b.onclick = () => {
    debtExtra = Number(b.dataset.extra);
    main.querySelector<HTMLInputElement>('#debt-extra')!.value = main.querySelector<HTMLInputElement>('#debt-extra-r')!.value = String(debtExtra);
    redraw();
  }));
  const reset = main.querySelector<HTMLButtonElement>('#wi-reset');
  if (reset) reset.onclick = () => { debtExtra = 0; debtLump = 0; debtOff.clear(); render(); };
  wireDebtRows(main, redraw);
}

let debtRedraw: () => void = () => {};
function wireDebtRows(main: HTMLElement, redraw?: () => void) {
  if (redraw) debtRedraw = redraw;
  main.querySelectorAll<HTMLInputElement>('[data-debt-on]').forEach((c) => (c.onchange = () => {
    const id = c.dataset.debtOn!;
    if (c.checked) debtOff.delete(id); else debtOff.add(id);
    debtRedraw();
  }));
  const ask = (attr: 'data-edit-apr' | 'data-edit-min', label: string, field: 'apr' | 'min') => main.querySelectorAll<HTMLButtonElement>(`[${attr}]`).forEach((b) => (b.onclick = () => {
    const [kind, id] = (b.getAttribute(attr) ?? '').split(/:(.*)/s);
    const v = prompt(label, '');
    if (v == null) return;
    const n = v.trim() === '' ? null : Number(v.replace(/[$,% ]/g, ''));
    if (n != null && !(n >= 0)) { toast('Enter a number.', true); return; }
    if (kind === 'acct') mutate(`/api/accounts/${encodeURIComponent(id)}`, 'PATCH', field === 'apr' ? { apr_override: n } : { min_override: n }, n == null ? 'Back to the bank’s value.' : 'Saved.');
    else mutate(`/api/manual/${id}`, 'PATCH', field === 'apr' ? { rate: n } : { min_payment: n }, 'Saved.');
  }));
  ask('data-edit-apr', 'Interest rate (APR %), e.g. 24.99. Leave empty to use the bank’s.', 'apr');
  ask('data-edit-min', 'Monthly minimum payment in $, e.g. 452. Leave empty to use the bank’s.', 'min');
}

function wireManual(root: HTMLElement) {
  root.querySelectorAll<HTMLButtonElement>('[data-add-manual]').forEach((x) => (x.onclick = () => {
    addManualOpen = addManualOpen === x.dataset.addManual ? '' : (x.dataset.addManual as 'asset' | 'debt');
    render();
    root.querySelector<HTMLInputElement>('.manual-add input[name="name"]')?.focus();
  }));
  root.querySelectorAll<HTMLButtonElement>('[data-cancel-manual]').forEach((x) => (x.onclick = () => { addManualOpen = ''; render(); }));
  root.querySelectorAll<HTMLFormElement>('.manual-add').forEach((addForm) => (addForm.onsubmit = (e) => {
    e.preventDefault();
    const f = new FormData(addForm);
    const kind = String(f.get('kind'));
    const n = (k: string) => (String(f.get(k) ?? '').trim() === '' ? NaN : Number(f.get(k)));
    let body: Record<string, unknown>;
    if (kind === 'metal') {
      const metal = String(f.get('metal'));
      if (!(n('m_qty') > 0) || !(n('m_price') >= 0)) { toast('Enter the weight and the price per unit.', true); return; }
      body = { kind, name: String(f.get('name') || metal).trim() || metal, symbol: metal.toLowerCase(), quantity: n('m_qty'), unit: f.get('unit'), unit_price: n('m_price') };
    } else if (kind === 'crypto') {
      const coin = String(f.get('coin') ?? '').trim().toUpperCase();
      if (!coin || !(n('c_qty') > 0) || !(n('c_price') >= 0)) { toast('Enter the coin, how much you hold, and the price per coin.', true); return; }
      body = { kind, name: String(f.get('name') || coin).trim() || coin, symbol: coin, quantity: n('c_qty'), unit: 'coin', unit_price: n('c_price') };
    } else {
      if (!String(f.get('name') ?? '').trim() || !(n('value') >= 0)) { toast('Enter a name and a value.', true); return; }
      body = { kind, name: String(f.get('name')), value: n('value'), ...(f.get('loan_kind') ? { loan_kind: f.get('loan_kind') } : {}) };
    }
    addManualOpen = '';
    mutate('/api/manual', 'POST', body, `Added ${body.name}.`);
  }));
  root.querySelectorAll<HTMLButtonElement>('[data-cancel-edit]').forEach((x) => (x.onclick = () => { editingManual = 0; render(); }));
  // The name hint follows the kind you pick, so the field never looks blank.
  root.querySelectorAll<HTMLFormElement>('.manual-add').forEach((form) => {
    const name = form.querySelector<HTMLInputElement>('input[name="name"]');
    const hints: Record<string, string> = { home: 'Name, e.g. 12 Oak St', car: 'Name, e.g. 2019 Civic', other: 'Name, e.g. Art collection',
      metal: 'Name (optional), e.g. Gold coins', crypto: 'Name (optional), e.g. Cold wallet', collectible: 'Name, e.g. Graded card collection', loan: 'Name, e.g. Home mortgage' };
    const sync = () => { const k = form.querySelector<HTMLInputElement>('input[name="kind"]:checked')?.value ?? form.querySelector<HTMLInputElement>('input[name="kind"]')?.value ?? ''; if (name && hints[k]) name.placeholder = hints[k]; };
    form.querySelectorAll<HTMLInputElement>('input[name="kind"]').forEach((r) => r.addEventListener('change', sync));
    sync();
  });
  root.querySelectorAll<HTMLButtonElement>('[data-edit-manual]').forEach((x) => (x.onclick = () => { editingManual = Number(x.dataset.editManual); render(); }));
  root.querySelectorAll<HTMLFormElement>('.manual-form').forEach((f) => (f.onsubmit = (e) => {
    e.preventDefault();
    const d = new FormData(f);
    editingManual = 0;
    const body: Record<string, unknown> = { name: String(d.get('name')) };
    if (d.has('quantity')) { body.quantity = Number(d.get('quantity')); body.unit_price = Number(d.get('unit_price')); } else body.value = Number(d.get('value'));
    mutate(`/api/manual/${f.dataset.manual}`, 'PATCH', body, 'Updated.');
  }));
  root.querySelectorAll<HTMLButtonElement>('[data-del-manual]').forEach((x) => (x.onclick = () => {
    if (!confirm(`Delete ${x.dataset.name}?`)) return;
    editingManual = 0;
    mutate(`/api/manual/${x.dataset.delManual}`, 'DELETE', undefined, `Deleted ${x.dataset.name}.`);
  }));
}

// ---------- net worth over time ----------
// Banks only report today's balance, so past days are rebuilt from transactions: walking back
// from today, a checking balance was higher before each purchase, a card balance lower.
// Days with a recorded snapshot (saved on every Refresh) use the real balance instead.
// Investments and things you entered by hand have no history, so they stay flat.
type NwPoint = { date: string; assets: number; debts: number; net: number };

function netWorthHistory(): NwPoint[] {
  const today = todayIso();
  const posted = dash.transactions.filter((t) => !t.pending);
  if (!dash.accounts.length) return [];
  const earliest = posted.reduce((m, t) => (t.date < m ? t.date : m), today);
  const byAcctDay = new Map<string, Map<string, number>>();
  for (const t of posted) {
    const m = byAcctDay.get(t.account_id) ?? byAcctDay.set(t.account_id, new Map()).get(t.account_id)!;
    m.set(t.date, (m.get(t.date) ?? 0) + t.amount);
  }
  const snaps = new Map(dash.snapshots.filter((x) => x.balance != null).map((x) => [`${x.account_id}|${x.date}`, x.balance as number]));
  const manualAssets = dash.manual.filter((m) => m.kind !== 'loan').reduce((t, m) => t + m.value, 0);
  const manualDebts = dash.manual.filter((m) => m.kind === 'loan').reduce((t, m) => t + m.value, 0);
  const isDebt = (a: Account) => a.type === 'credit' || a.type === 'loan';

  const days: string[] = [];
  for (let d = toDate(today); iso(d) >= earliest; d = new Date(d.getTime() - 86_400_000)) days.push(iso(d));
  const after = new Map<string, number>(); // per account: sum of amounts dated after the current day
  const out: NwPoint[] = [];
  for (const day of days) {
    let assets = manualAssets, debts = manualDebts;
    for (const a of dash.accounts) {
      const cur = a.current_balance ?? 0;
      const sum = after.get(a.account_id) ?? 0;
      // Plaid amounts: positive = money out. Asset balance before an outflow was higher; owed balance lower.
      let v = a.type === 'investment' ? cur : isDebt(a) ? cur - sum : cur + sum;
      v = snaps.get(`${a.account_id}|${day}`) ?? v;
      if (isDebt(a)) debts += v; else assets += v;
    }
    out.push({ date: day, assets, debts, net: assets - debts });
    for (const a of dash.accounts) {
      const amt = byAcctDay.get(a.account_id)?.get(day);
      if (amt) after.set(a.account_id, (after.get(a.account_id) ?? 0) + amt);
    }
  }
  return out.reverse();
}

const NW_SERIES = [
  { key: 'net', label: 'Net worth', color: 'theme', width: 2.5 },   // 'theme' = the theme's chart ink
  { key: 'assets', label: 'Assets', color: '#00b894', width: 2 },
  { key: 'debts', label: 'Debts', color: '#f47230', width: 2 },
] as const;
const seriesColor = (c: string) => (c === 'theme' ? themeColor('--chart-ink', '#0b2545') : c);

function renderNetWorthChart() {
  const el = document.getElementById('nw-chart');
  if (!el) return;
  const full = netWorthHistory();
  const ranges = { '1M': 30, '3M': 91, '6M': 182, '1Y': 365, ALL: Infinity } as const;
  const data = full.slice(-Math.min(full.length, ranges[nwRange] + 1));
  const chips = (Object.keys(ranges) as (keyof typeof ranges)[]).map((r) =>
    `<button class="rchip${r === nwRange ? ' on' : ''}" data-range="${r}" aria-pressed="${r === nwRange}">${r === 'ALL' ? 'All' : r}</button>`).join('');
  const hideBtn = `<span class="nw-tools"><button class="textbtn" data-nw-view="hidden">Hide chart</button></span>`;
  if (data.length < 2) {
    el.innerHTML = `<div class="nw-top">${hideBtn}</div><p class="muted small">Not enough history yet.</p><div class="nw-ranges">${chips}</div>`;
    el.querySelectorAll<HTMLButtonElement>('[data-nw-view]').forEach((b) => (b.onclick = () => setNwView(b.dataset.nwView as typeof nwView)));
    el.querySelectorAll<HTMLButtonElement>('[data-range]').forEach((b) => (b.onclick = () => { nwRange = b.dataset.range as typeof nwRange; renderNetWorthChart(); }));
    return;
  }
  // Draw at the container's real width so text stays its normal size wherever the chart sits.
  const W = Math.max(320, Math.round(el.clientWidth || 360)), H = Math.min(200, Math.max(150, Math.round(W * 0.36))), padL = 46, padR = 4, padT = 6, padB = 16;
  // The scale fits only the lines that are on, so a few thousand dollars of change is visible
  // even when a house puts net worth in the hundreds of thousands.
  const shown = NW_SERIES.filter((s) => nwShow[s.key]);
  const vals = data.flatMap((p) => shown.map((s) => p[s.key]));
  let lo = Math.min(...vals), hi = Math.max(...vals);
  const pad = Math.max((hi - lo) * 0.08, Math.abs(hi) * 0.002, 1);
  lo -= pad; hi += pad;
  const step = niceStep(hi - lo);
  lo = Math.floor(lo / step) * step; hi = Math.ceil(hi / step) * step;
  const x = (i: number) => padL + ((W - padL - padR) * i) / (data.length - 1);
  const y = (v: number) => padT + ((H - padT - padB) * (hi - v)) / (hi - lo);
  let grid = '';
  for (let v = lo; v <= hi + 0.001; v += step) {
    grid += `<line class="gridline${Math.abs(v) < 0.001 ? ' zero' : ''}" x1="${padL}" x2="${W - padR}" y1="${y(v)}" y2="${y(v)}"/><text x="${padL - 5}" y="${y(v) + 4}" text-anchor="end">${axisLabel(v)}</text>`;
  }
  const fmtD = (d: string, yr = false) => new Date(d + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(yr ? { year: 'numeric' } : {}) });
  const xl = `<text x="${padL}" y="${H - 4}">${fmtD(data[0].date)}</text><text x="${W - padR}" y="${H - 4}" text-anchor="end">${fmtD(data[data.length - 1].date)}</text>`;
  const netPts = data.map((p, i) => `${x(i).toFixed(1)},${y(p.net).toFixed(1)}`);
  const area = nwShow.net ? `<defs><linearGradient id="nwfill" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${seriesColor('theme')}" stop-opacity=".16"/><stop offset="1" stop-color="${seriesColor('theme')}" stop-opacity="0"/></linearGradient></defs>
    <path d="M${netPts.join('L')}L${x(data.length - 1).toFixed(1)},${H - padB}L${padL},${H - padB}Z" fill="url(#nwfill)"/>` : '';
  const lines = area + shown.map((s) => `<path d="${data.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p[s.key]).toFixed(1)}`).join('')}" fill="none" stroke="${seriesColor(s.color)}" stroke-width="${s.width}" stroke-linejoin="round" stroke-linecap="round"/>`).join('');
  const last = data[data.length - 1], first = data[0];
  const change = last.net - first.net;
  const span = nwRange === 'ALL' ? 'Since ' + fmtD(first.date, true) : 'Past ' + ({ '1M': 'month', '3M': '3 months', '6M': '6 months', '1Y': 'year' } as Record<string, string>)[nwRange];
  // The change sits inside the chart, bottom right, just above the bottom line.
  const changeTxt = `<text class="nw-change-txt" x="${W - padR - 2}" y="${H - padB - 6}" text-anchor="end"><tspan class="nw-change-span">${span}: </tspan><tspan class="${change >= 0 ? 'up' : 'down'}">${change >= 0 ? '▲' : '▼'} ${money(Math.abs(change), 'USD', false)}</tspan></text>`;
  el.innerHTML = `
    <div class="nw-top">
      <div class="nw-legend" role="group" aria-label="Lines to show">${NW_SERIES.map((s) => `<button class="nw-key${nwShow[s.key] ? ' on' : ''}" data-key="${s.key}" aria-pressed="${nwShow[s.key]}"><i style="background:${seriesColor(s.color)}"></i>${s.label}</button>`).join('')}</div>
      ${hideBtn}
    </div>
    <svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="Net worth, assets and debts from ${fmtD(first.date, true)} to ${fmtD(last.date, true)}. ${span}: ${change >= 0 ? 'up' : 'down'} ${money(Math.abs(change), 'USD', false)}">
      ${grid}${xl}${lines}${changeTxt}
      <line class="nw-cross" x1="0" x2="0" y1="${padT}" y2="${H - padB}" visibility="hidden"/>
      ${shown.map((s) => `<circle class="nw-dot" data-k="${s.key}" r="3.5" fill="${seriesColor(s.color)}" stroke="${themeColor('--sheet', '#fff')}" stroke-width="2" visibility="hidden"/>`).join('')}
      <rect class="nw-hit" x="${padL}" y="${padT}" width="${W - padL - padR}" height="${H - padT - padB}" fill="transparent"/>
    </svg>
    <div class="nw-ranges" role="group" aria-label="Time range">${chips}</div>`;
  el.querySelectorAll<HTMLButtonElement>('[data-nw-view]').forEach((b) => (b.onclick = () => setNwView(b.dataset.nwView as typeof nwView)));
  el.querySelectorAll<HTMLButtonElement>('[data-range]').forEach((b) => (b.onclick = () => { nwRange = b.dataset.range as typeof nwRange; renderNetWorthChart(); }));
  el.querySelectorAll<HTMLButtonElement>('[data-key]').forEach((b) => (b.onclick = () => {
    const k = b.dataset.key as keyof typeof nwShow;
    nwShow[k] = !nwShow[k];
    if (!Object.values(nwShow).some(Boolean)) nwShow.net = true; // always keep one line
    renderNetWorthChart();
  }));
  const svg = el.querySelector('svg')!;
  const cross = svg.querySelector<SVGLineElement>('.nw-cross')!;
  const dots = svg.querySelectorAll<SVGCircleElement>('.nw-dot');
  const hit = svg.querySelector<SVGRectElement>('.nw-hit')!;
  hit.addEventListener('mousemove', (e) => {
    const r = svg.getBoundingClientRect();
    const sx = ((e.clientX - r.left) / r.width) * W;
    const i = Math.max(0, Math.min(data.length - 1, Math.round(((sx - padL) / (W - padL - padR)) * (data.length - 1))));
    const p = data[i];
    cross.setAttribute('x1', String(x(i))); cross.setAttribute('x2', String(x(i))); cross.setAttribute('visibility', 'visible');
    dots.forEach((d) => { d.setAttribute('cx', String(x(i))); d.setAttribute('cy', String(y(p[d.dataset.k as 'net']))); d.setAttribute('visibility', 'visible'); });
    showTip(e, `<strong>${fmtD(p.date, true)}</strong><br>${shown.map((s) => `<span style="color:${seriesColor(s.color)}">●</span> ${s.label}: ${money(p[s.key], 'USD', false)}`).join('<br>')}`);
  });
  hit.addEventListener('mouseleave', () => { hideTip(); cross.setAttribute('visibility', 'hidden'); dots.forEach((d) => d.setAttribute('visibility', 'hidden')); });
}

// ---------- account and item pages (#/account/<id>, #/item/<id>) ----------
type Tab = 'overview' | 'investments' | 'spending' | 'transactions' | 'debt';
type Route = { kind: 'account'; id: string } | { kind: 'item'; id: number } | { kind: 'holding'; id: string } | { kind: 'tab'; id: Tab };
function parseRoute(): Route | null {
  const t = location.hash.match(/^#\/(accounts|investments|cash-flow|spending|transactions|debt)\/?$/);
  // Old #/accounts links land on Overview, which lists every account.
  if (t) return t[1] === 'accounts' ? null : { kind: 'tab', id: (t[1] === 'cash-flow' ? 'spending' : t[1]) as Tab };
  const m = location.hash.match(/^#\/(account|item|holding)\/(.+)$/);
  if (!m) return null;
  if (m[1] === 'holding') return { kind: 'holding', id: decodeURIComponent(m[2]) };
  return m[1] === 'account' ? { kind: 'account', id: decodeURIComponent(m[2]) } : { kind: 'item', id: Number(m[2]) };
}

// One account's balance per day: rebuilt backward from today's balance, real snapshots where recorded.
function accountHistory(a: Account): { date: string; v: number }[] {
  const today = todayIso();
  const txns = all.transactions.filter((t) => t.account_id === a.account_id && !t.pending);
  const earliest = txns.reduce((m, t) => (t.date < m ? t.date : m), today);
  const byDay = new Map<string, number>();
  for (const t of txns) byDay.set(t.date, (byDay.get(t.date) ?? 0) + t.amount);
  const snaps = new Map((all.snapshots ?? []).filter((x) => x.account_id === a.account_id && x.balance != null).map((x) => [x.date, x.balance as number]));
  const debt = a.type === 'credit' || a.type === 'loan';
  const out: { date: string; v: number }[] = [];
  let after = 0;
  for (let d = toDate(today); iso(d) >= earliest; d = new Date(d.getTime() - 86_400_000)) {
    const day = iso(d);
    const cur = a.current_balance ?? 0;
    out.push({ date: day, v: snaps.get(day) ?? (a.type === 'investment' ? cur : debt ? cur - after : cur + after) });
    after += byDay.get(day) ?? 0;
  }
  return out.reverse();
}

type ChartPt = { date: string; v: number; est?: boolean };

// Long histories (a mortgage since 2013) are thinned to ~500 points so the SVG stays light.
function thin(points: ChartPt[], max = 500): ChartPt[] {
  if (points.length <= max) return points;
  const step = points.length / max;
  const out: ChartPt[] = [];
  for (let i = 0; i < max - 1; i++) out.push(points[Math.floor(i * step)]);
  out.push(points[points.length - 1]);
  return out;
}

function lineChartHtml(points: ChartPt[], color: string, label: string) {
  if (points.length < 2) return '<p class="muted small">Not enough history yet.</p>';
  const W = 640, H = 330, padL = 56, padR = 6, padT = 8, padB = 20;
  let lo = Math.min(...points.map((p) => p.v)), hi = Math.max(...points.map((p) => p.v));
  const pad = Math.max((hi - lo) * 0.08, Math.abs(hi) * 0.002, 1);
  lo -= pad; hi += pad;
  const step = niceStep(hi - lo);
  lo = Math.floor(lo / step) * step; hi = Math.ceil(hi / step) * step;
  const x = (i: number) => padL + ((W - padL - padR) * i) / (points.length - 1);
  const y = (v: number) => padT + ((H - padT - padB) * (hi - v)) / (hi - lo);
  let grid = '';
  for (let v = lo; v <= hi + 0.001; v += step) grid += `<line class="gridline" x1="${padL}" x2="${W - padR}" y1="${y(v)}" y2="${y(v)}"/><text x="${padL - 5}" y="${y(v) + 4}" text-anchor="end">${axisLabel(v)}</text>`;
  const pts = points.map((p, i) => `${x(i).toFixed(1)},${y(p.v).toFixed(1)}`);
  const fmt = (d: string) => new Date(d + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  // Estimated stretch (before real data) is dashed; the rest solid.
  const lastEst = points.reduce((m, p, i) => (p.est ? i : m), -1);
  const estPath = lastEst > 0 ? `<path d="M${pts.slice(0, lastEst + 1).join('L')}" fill="none" stroke="${color}" stroke-width="2" stroke-dasharray="5 4" opacity=".75"/>` : '';
  const realPath = `<path class="real" d="M${pts.slice(Math.max(0, lastEst)).join('L')}" fill="none" stroke="${color}" stroke-width="2.5" stroke-linejoin="round"/>`;
  const estLabel = lastEst > 0 ? `<text x="${x(Math.floor(lastEst / 2)).toFixed(1)}" y="${padT + 14}" text-anchor="middle" class="est-label">estimated</text>` : '';
  return `<svg class="acct-chart" viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="${esc(label)} from ${fmt(points[0].date)} to ${fmt(points[points.length - 1].date)}${lastEst > 0 ? ', partly estimated' : ''}" data-w="${W}" data-padl="${padL}" data-padr="${padR}" data-ys="${points.map((p) => y(p.v).toFixed(1)).join(',')}">
    ${grid}<text x="${padL}" y="${H - 4}">${fmt(points[0].date)}</text><text x="${W - padR}" y="${H - 4}" text-anchor="end">${fmt(points[points.length - 1].date)}</text>
    <path d="M${pts.join('L')}L${x(points.length - 1).toFixed(1)},${H - padB}L${padL},${H - padB}Z" fill="${color}" fill-opacity=".08"/>
    ${estPath}${realPath}${estLabel}
    <line class="nw-cross" x1="0" x2="0" y1="${padT}" y2="${H - padB}" visibility="hidden"/>
    <circle class="nw-dot" r="3.5" fill="${color}" stroke="${themeColor('--sheet', '#fff')}" stroke-width="2" visibility="hidden"/>
    <rect class="nw-hit" x="${padL}" y="${padT}" width="${W - padL - padR}" height="${H - padT - padB}" fill="transparent"/></svg>`;
}

function wireLineChart(svg: SVGSVGElement | null, points: ChartPt[]) {
  if (!svg || points.length < 2) return;
  const W = Number(svg.dataset.w), padL = Number(svg.dataset.padl), padR = Number(svg.dataset.padr);
  const vb = svg.viewBox.baseVal;
  const cross = svg.querySelector<SVGLineElement>('.nw-cross')!, dot = svg.querySelector<SVGCircleElement>('.nw-dot')!;
  const ys = (svg.dataset.ys ?? '').split(',').map(Number);
  svg.querySelector('.nw-hit')!.addEventListener('mousemove', (e: Event) => {
    const me = e as MouseEvent, r = svg.getBoundingClientRect();
    const sx = ((me.clientX - r.left) / r.width) * vb.width;
    const i = Math.max(0, Math.min(points.length - 1, Math.round(((sx - padL) / (W - padL - padR)) * (points.length - 1))));
    const cx = padL + ((W - padL - padR) * i) / (points.length - 1);
    cross.setAttribute('x1', String(cx)); cross.setAttribute('x2', String(cx)); cross.setAttribute('visibility', 'visible');
    dot.setAttribute('cx', String(cx)); dot.setAttribute('cy', String(ys[i])); dot.setAttribute('visibility', 'visible');
    showTip(me, `<strong>${new Date(points[i].date + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}</strong><br>${money(points[i].v)}${points[i].est ? ' <span style="opacity:.7">(estimated)</span>' : ''}`);
  });
  svg.querySelector('.nw-hit')!.addEventListener('mouseleave', () => { hideTip(); cross.setAttribute('visibility', 'hidden'); dot.setAttribute('visibility', 'hidden'); });
}

// Several lines over time on one axis (say a plan and what really happened). Each series:
// points as { t: epoch ms, v }, a color, optional dash. Hover shows every line's value that day.
type TimeSeries = { label: string; pts: { t: number; v: number }[]; color: string; dash?: string; width?: number };
function timeChartHtml(series: TimeSeries[], label: string) {
  const live = series.filter((x) => x.pts.length > 1);
  if (!live.length) return '';
  const W = 640, H = 300, padL = 56, padR = 6, padT = 8, padB = 20;
  const ts = live.flatMap((x) => x.pts.map((p) => p.t)), vs = live.flatMap((x) => x.pts.map((p) => p.v));
  const t0 = Math.min(...ts), t1 = Math.max(...ts);
  let lo = Math.min(0, ...vs), hi = Math.max(...vs);
  const step = niceStep(hi - lo || 1);
  lo = Math.floor(lo / step) * step; hi = Math.ceil(hi / step) * step || step;
  const x = (t: number) => padL + ((W - padL - padR) * (t - t0)) / (t1 - t0 || 1);
  const y = (v: number) => padT + ((H - padT - padB) * (hi - v)) / (hi - lo);
  let grid = '';
  for (let v = lo; v <= hi + 0.001; v += step) grid += `<line class="gridline" x1="${padL}" x2="${W - padR}" y1="${y(v)}" y2="${y(v)}"/><text x="${padL - 5}" y="${y(v) + 4}" text-anchor="end">${axisLabel(v)}</text>`;
  const yr = (t: number) => String(new Date(t).getFullYear());
  const paths = live.map((sr) => `<path d="M${sr.pts.map((p) => `${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join('L')}" fill="none" stroke="${sr.color}" stroke-width="${sr.width ?? 2.5}"${sr.dash ? ` stroke-dasharray="${sr.dash}"` : ''} stroke-linejoin="round"/>`).join('');
  const legend = live.map((sr) => `<span><svg width="22" height="8" aria-hidden="true"><line x1="0" x2="22" y1="4" y2="4" stroke="${sr.color}" stroke-width="2.5"${sr.dash ? ` stroke-dasharray="${sr.dash}"` : ''}/></svg>${esc(sr.label)}</span>`).join('');
  return `<div class="tc-legend">${legend}</div><svg class="acct-chart time-chart" viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="${esc(label)}" data-t0="${t0}" data-t1="${t1}" data-padl="${padL}" data-padr="${padR}" data-w="${W}">
    ${grid}<text x="${padL}" y="${H - 4}">${yr(t0)}</text><text x="${W - padR}" y="${H - 4}" text-anchor="end">${yr(t1)}</text>
    <line class="gridline" x1="${x(Date.now())}" x2="${x(Date.now())}" y1="${padT}" y2="${H - padB}" stroke-dasharray="2 3"/><text class="est-label" x="${x(Date.now()) + 4}" y="${padT + 12}">today</text>
    ${paths}<line class="nw-cross" x1="0" x2="0" y1="${padT}" y2="${H - padB}" visibility="hidden"/>
    <rect class="nw-hit" x="${padL}" y="${padT}" width="${W - padL - padR}" height="${H - padT - padB}" fill="transparent"/></svg>`;
}
function wireTimeChart(svg: SVGSVGElement | null, series: TimeSeries[]) {
  if (!svg) return;
  const t0 = Number(svg.dataset.t0), t1 = Number(svg.dataset.t1), padL = Number(svg.dataset.padl), padR = Number(svg.dataset.padr), W = Number(svg.dataset.w);
  const cross = svg.querySelector<SVGLineElement>('.nw-cross')!;
  const hit = svg.querySelector('.nw-hit')!;
  hit.addEventListener('mousemove', (e: Event) => {
    const me = e as MouseEvent, r = svg.getBoundingClientRect();
    const sx = ((me.clientX - r.left) / r.width) * svg.viewBox.baseVal.width;
    const t = t0 + ((sx - padL) / (W - padL - padR)) * (t1 - t0);
    cross.setAttribute('x1', String(sx)); cross.setAttribute('x2', String(sx)); cross.setAttribute('visibility', 'visible');
    const rows = series.map((sr) => {
      if (!sr.pts.length || t < sr.pts[0].t - 2.6e9 || t > sr.pts[sr.pts.length - 1].t + 2.6e9) return '';
      const p = sr.pts.reduce((b, q) => (Math.abs(q.t - t) < Math.abs(b.t - t) ? q : b));
      return `<span style="color:${sr.color}">●</span> ${esc(sr.label)}: ${money(p.v, 'USD', false)}`;
    }).filter(Boolean);
    showTip(me, `<strong>${new Date(t).toLocaleDateString('en-US', { month: 'short', year: 'numeric' })}</strong><br>${rows.join('<br>')}`);
  });
  hit.addEventListener('mouseleave', () => { hideTip(); cross.setAttribute('visibility', 'hidden'); });
}

// ---------- loans: payoff estimate and estimated history ----------
type LoanModel = {
  r: number;               // monthly rate
  sched: number | null;    // scheduled principal + interest payment
  escrow: number;          // part of each regular payment that goes to escrow (taxes, insurance)
  paidAvg: number | null;  // your average monthly payment over the last 12 months (escrow included)
  toLoan: number;          // what's used for the estimate: monthly principal + interest (+ extra)
  required: number;        // the required monthly principal + interest
  basis: string;
  bankEnd: string | null;
};

const monthsBetween = (a: string, b: string) => {
  const d1 = toDate(a), d2 = toDate(b);
  return (d2.getFullYear() - d1.getFullYear()) * 12 + d2.getMonth() - d1.getMonth();
};
const amortPayment = (P: number, r: number, n: number) => (r ? (P * r) / (1 - Math.pow(1 + r, -n)) : P / n);
// Months to pay off balance B at monthly rate r with payment P (Infinity if the payment doesn't cover interest).
const monthsToPayoff = (B: number, r: number, P: number) => (B <= 0 ? 0 : !r ? B / P : P <= B * r ? Infinity : -Math.log(1 - (r * B) / P) / Math.log(1 + r));

function loanModel(a: Account): LoanModel | null {
  const l = dash.liabilities.find((x) => x.account_id === a.account_id);
  const rate = l?.interest_rate_percentage ?? l?.interest_rate?.percentage;
  if (rate == null || !(a.current_balance && a.current_balance > 0)) return null;
  const r = rate / 100 / 12;
  // Scheduled P&I from the loan's own terms when we have them; otherwise the bank's payment amount.
  let sched: number | null = null;
  if (l?.origination_principal_amount && l?.origination_date && l?.maturity_date) {
    sched = amortPayment(l.origination_principal_amount, r, monthsBetween(l.origination_date, l.maturity_date));
  }
  const bankPay = l?.next_monthly_payment ?? l?.next_payment_amount ?? null;
  // Payments into the loan over the last 12 months (escrow paying out tax bills is ignored).
  const since = iso(new Date(Date.now() - 365 * 86_400_000));
  const pays = all.transactions.filter((t) => t.account_id === a.account_id && !t.pending && t.amount < 0 && t.date >= since).map((t) => -t.amount);
  const firstPay = all.transactions.filter((t) => t.account_id === a.account_id && t.amount < 0).reduce((m, t) => (t.date < m ? t.date : m), todayIso());
  const monthsSeen = Math.max(1, Math.min(12, monthsBetween(firstPay > since ? firstPay : since, todayIso()) || 1));
  const paidAvg = pays.length >= 2 ? pays.reduce((t, x) => t + x, 0) / monthsSeen : null;
  // Escrow = how much the usual payment is above the scheduled P&I.
  const counts = new Map<number, number>();
  for (const p of pays) counts.set(Math.round(p * 100) / 100, (counts.get(Math.round(p * 100) / 100) ?? 0) + 1);
  const usual = [...counts.entries()].sort((x, y) => y[1] - x[1])[0]?.[0] ?? null;
  const base = sched ?? bankPay;
  // Escrow share: the usual payment minus the scheduled P&I, or (when the lender records them)
  // the tax and insurance bills escrow paid out over the year, whichever is larger.
  const escrowOut = all.transactions.filter((t) => t.account_id === a.account_id && !t.pending && t.amount > 0 && t.date >= since)
    .reduce((x, t) => x + t.amount, 0) / 12;
  const escrow = Math.max(usual && base && usual > base * 1.03 ? usual - base : 0, l?.escrow_balance != null || escrowOut > 0 ? escrowOut : 0);
  // Without the loan's own terms, the lender's payment amount includes escrow; compare like with like.
  const required = !sched && base && escrow > 0 && base > escrow ? base - escrow : base;
  let toLoan: number, basis: string;
  if (paidAvg && required) {
    const actual = paidAvg - escrow;
    if (actual >= required * 0.98) {
      toLoan = Math.max(actual, required);
      basis = `You've paid about ${money(paidAvg)} a month over the last ${monthsSeen} months${escrow ? `, of which about ${money(escrow)} goes to escrow (taxes and insurance)` : ''}, so about ${money(actual)} a month goes to the loan${actual > required * 1.02 ? `: ${money(required)} required plus ${money(actual - required)} extra` : ''}.`;
    } else {
      toLoan = required;
      basis = `Your payments in the last ${monthsSeen} months averaged ${money(actual)} toward the loan${escrow ? ' (after escrow)' : ''}, under the required ${money(required)}, so this uses the required payment. Some payments may have been made from an account that isn’t connected.`;
    }
  } else if (required) {
    const base = required;
    toLoan = base; basis = `Based on the ${money(base)} monthly payment${sched ? ' for this loan’s amount, rate and term' : ' from your lender (it may include escrow, which would make this estimate a little optimistic)'}.`;
  } else return null;
  return { r, sched, escrow, paidAvg, toLoan, required: required ?? toLoan, basis, bankEnd: l?.maturity_date ?? null };
}

const addMonthsTo = (n: number) => { const d = new Date(); d.setMonth(d.getMonth() + Math.round(n)); return d; };
const monthYear = (d: Date) => d.toLocaleDateString('en-US', { month: 'short', year: 'numeric' });
const spanText = (m: number) => { const t = Math.round(m), y = Math.floor(t / 12), mo = t % 12; return [y ? `${y} yr` : '', mo ? `${mo} mo` : ''].filter(Boolean).join(' ') || 'under a month'; };

function payoffHtml(a: Account) {
  const m = loanModel(a);
  if (!m) return '';
  const B = a.current_balance ?? 0;
  const n0 = monthsToPayoff(B, m.r, m.toLoan);
  if (!isFinite(n0)) return '';
  const interest0 = n0 * m.toLoan - B;
  const bankEnd = m.bankEnd ? new Date(m.bankEnd + 'T12:00:00') : null;
  const diffBank = bankEnd ? monthsBetween(todayIso(), m.bankEnd!) - n0 : 0;
  const extras = [100, 250, 500, 1000].map((x) => {
    const n = monthsToPayoff(B, m.r, m.toLoan + x);
    const interest = n * (m.toLoan + x) - B;
    return `<div class="tile2 scen"><div class="t2-l">Pay ${money(x, 'USD', false)} more a month</div>
      <div class="t2-v">Done ${monthYear(addMonthsTo(n))}</div>
      <div class="t2-s"><span class="in">${spanText(n0 - n)} sooner</span> · saves ${money(Math.max(0, interest0 - interest), 'USD', false)} interest</div></div>`;
  }).join('');
  return `<div class="payoff"><div class="sheet-head"><h2>Payoff estimate</h2><span class="muted small">Estimate, not from your lender</span></div>
    <div class="payoff-hero">
      <div><div class="t2-l">Paid off around</div><div class="po-big">${monthYear(addMonthsTo(n0))}</div>
        <div class="muted">${spanText(n0)} left · about ${money(Math.max(0, interest0), 'USD', false)} interest to go</div></div>
      ${bankEnd ? `<div class="po-bank"><div class="t2-l">Lender’s scheduled end</div><div class="t2-v">${monthYear(bankEnd)}</div>
        <div class="muted small">${diffBank > 1 ? `You’re on track to finish ${spanText(diffBank)} early` : diffBank < -1 ? `${spanText(-diffBank)} later than scheduled at this pace` : 'On schedule'}</div></div>` : ''}
    </div>
    <div class="tiles2 scen-grid">${extras}</div>
    <p class="muted small po-basis">${m.basis}</p></div>`;
}

// Estimated loan balance from the start date: the standard schedule from the original amount,
// bent so it lands exactly on today's real balance (which already includes any extra payments).
function loanHistory(a: Account): ChartPt[] | null {
  const l = dash.liabilities.find((x) => x.account_id === a.account_id);
  const rate = l?.interest_rate_percentage ?? l?.interest_rate?.percentage;
  if (rate == null) return null;
  if (!l?.origination_date || !l?.origination_principal_amount || !l?.maturity_date) {
    // No start date: walk back 12 months from today's balance using the rate and what goes to the loan each month.
    const m = loanModel(a);
    if (!m) return null;
    const pts: ChartPt[] = [];
    let b = a.current_balance ?? 0;
    for (let k = 0; k <= 12; k++) {
      const d = new Date(); d.setMonth(d.getMonth() - k);
      pts.push({ date: iso(d), v: b, est: k > 0 });
      b = (b + m.toLoan) / (1 + m.r);
    }
    return pts.reverse();
  }
  const r = rate / 100 / 12, P0 = l.origination_principal_amount, N = monthsBetween(l.origination_date, l.maturity_date);
  const pmt = amortPayment(P0, r, N);
  const sched = (k: number) => (r ? P0 * Math.pow(1 + r, k) - (pmt * (Math.pow(1 + r, k) - 1)) / r : P0 - pmt * k);
  const t0 = toDate(l.origination_date).getTime(), tNow = Date.now();
  const kNow = (tNow - t0) / (30.4375 * 86_400_000);
  const gap = (a.current_balance ?? 0) - sched(kNow);
  const snaps = new Map((all.snapshots ?? []).filter((x) => x.account_id === a.account_id && x.balance != null).map((x) => [x.date, x.balance as number]));
  const out: ChartPt[] = [];
  for (let t = t0; t < tNow; t += 7 * 86_400_000) { // weekly points
    const k = (t - t0) / (30.4375 * 86_400_000);
    const day = iso(new Date(t));
    const real = snaps.get(day);
    out.push(real != null ? { date: day, v: real } : { date: day, v: Math.max(0, sched(k) + gap * (k / kNow)), est: true });
  }
  out.push({ date: todayIso(), v: a.current_balance ?? 0 });
  return out;
}

// Labeled facts from Plaid's Liabilities data; anything the bank leaves out is skipped.
const fDate = (v: any) => (v ? new Date(v + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : null);
const fMoney = (v: any) => (v != null ? money(Number(v)) : null);
const fPct = (v: any) => (v != null ? `${v}%` : null);
const fYesNo = (v: any) => (v == null ? null : v ? 'Yes' : 'No');
const LIAB_FIELDS: Record<string, [string, string, (v: any) => string | null][]> = {
  credit: [
    ['minimum_payment_amount', 'Minimum payment', fMoney], ['next_payment_due_date', 'Payment due', fDate],
    ['last_statement_balance', 'Last statement balance', fMoney], ['last_statement_issue_date', 'Last statement', fDate],
    ['last_payment_amount', 'Last payment', fMoney], ['last_payment_date', 'Last paid', fDate], ['is_overdue', 'Overdue', fYesNo],
  ],
  mortgage: [
    ['next_monthly_payment', 'Monthly payment', fMoney], ['next_payment_due_date', 'Next due', fDate],
    ['loan_term', 'Term', (v) => v || null], ['origination_date', 'Started', fDate], ['origination_principal_amount', 'Original amount', fMoney],
    ['maturity_date', 'Paid off by', fDate], ['escrow_balance', 'Escrow balance', fMoney], ['ytd_interest_paid', 'Interest paid this year', fMoney],
    ['ytd_principal_paid', 'Principal paid this year', fMoney], ['last_payment_amount', 'Last payment', fMoney], ['last_payment_date', 'Last paid', fDate],
    ['past_due_amount', 'Past due', fMoney], ['has_pmi', 'PMI', fYesNo], ['has_prepayment_penalty', 'Prepayment penalty', fYesNo],
  ],
  loan: [
    ['next_payment_amount', 'Next payment', fMoney], ['next_payment_due_date', 'Next due', fDate], ['payoff_amount', 'Payoff amount', fMoney],
    ['origination_date', 'Started', fDate], ['origination_principal_amount', 'Original amount', fMoney], ['maturity_date', 'Paid off by', fDate],
    ['ytd_interest_paid', 'Interest paid this year', fMoney], ['last_payment_amount', 'Last payment', fMoney], ['last_payment_date', 'Last paid', fDate],
    ['loan_term_months', 'Term (months)', (v) => (v != null ? String(v) : null)],
  ],
  student: [
    ['minimum_payment_amount', 'Minimum payment', fMoney], ['next_payment_due_date', 'Next due', fDate], ['expected_payoff_date', 'Expected payoff', fDate],
    ['origination_date', 'Started', fDate], ['origination_principal_amount', 'Original amount', fMoney], ['outstanding_interest_amount', 'Unpaid interest', fMoney],
    ['ytd_interest_paid', 'Interest paid this year', fMoney], ['last_payment_amount', 'Last payment', fMoney], ['last_payment_date', 'Last paid', fDate],
  ],
};
LIAB_FIELDS.line_of_credit = LIAB_FIELDS.loan;

function factsHtml(a: Account) {
  const rows: [string, string][] = [];
  const add = (k: string, v: string | null) => { if (v) rows.push([k, v]); };
  if (a.type === 'depository') { add('Current balance', fMoney(a.current_balance)); add('Available', fMoney(a.available_balance)); }
  if (a.type === 'credit') {
    const lim = limitOf(a);
    add('Credit limit', lim ? `${money(lim)}${a.credit_limit == null ? ' (yours)' : ''}` : null);
    add('Available credit', lim ? money(Math.max(0, lim - Math.max(0, a.current_balance ?? 0))) : null);
    add('Used', lim ? `${Math.round((Math.max(0, a.current_balance ?? 0) / lim) * 100)}%` : null);
    // Minimum payment: yours wins over the bank's. Used by the Debt plan.
    const bankMin = dash.liabilities.find((x) => x.account_id === a.account_id && x.kind === 'credit')?.minimum_payment_amount ?? null;
    rows.push(['Minimum payment', editingMin === a.account_id
      ? `<form class="min-form" data-acct="${esc(a.account_id)}"><input type="number" name="min" min="0" step="0.01" value="${a.min_override ?? bankMin ?? ''}" aria-label="Minimum payment" placeholder="e.g. 35" required><button class="btn small primary">Save</button><button type="button" class="btn small ghost" data-cancel-min>Cancel</button></form>`
      : `${a.min_override != null ? `${money(a.min_override)} <span class="muted small">(yours${bankMin != null ? `, bank says ${money(bankMin)}` : ''})</span>` : bankMin != null ? `${money(bankMin)} <span class="muted small">(bank)</span>` : '<span class="muted">Not shared</span>'}
         <button class="textbtn small" data-edit-min-acct>${a.min_override != null || bankMin != null ? 'Change' : 'Set'}</button>${a.min_override != null ? ` <button class="textbtn small" data-clear-min>Use bank’s</button>` : ''}`]);
  }
  const l = dash.liabilities.find((x) => x.account_id === a.account_id);
  if (l) {
    if (l.kind === 'credit') for (const apr of l.aprs ?? []) add(titleCase(String(apr.apr_type).replace(/_apr$/, '')) + ' APR', fPct(apr.apr_percentage));
    const rate = l.interest_rate_percentage ?? l.interest_rate?.percentage;
    add('Interest rate', rate != null ? `${rate}%${l.interest_rate?.type ? ` ${l.interest_rate.type}` : ''}` : null);
    for (const [k, label, f] of LIAB_FIELDS[l.kind] ?? []) if (!(l.kind === 'credit' && k === 'minimum_payment_amount')) add(label, f(l[k]));
  }
  add('Bank', itemById().get(a.item_id)?.institution_name ?? null);
  add('Bank’s name for it', !privacy && a.nickname ? a.name : null);
  add('Type', [a.type === 'loan' ? LOAN_KIND_LABEL[loanKindOf(a)] : a.subtype, ].filter(Boolean).join('') || null);
  return `<div class="tiles2">${rows.map(([k, v]) => `<div class="tile2"><div class="t2-l">${esc(k)}</div><div class="t2-v num">${v}</div></div>`).join('')}</div>`;
}
let editingMin = '';

// ---------- type modules: each kind of account adds its own section to the shared page ----------
// The page shell (header, balance, history, details, transactions) is the same for every account;
// a module adds what matters for that kind: cash flow and inflation for cash, a payoff plan for cards,
// holdings for investments, purchase and mortgage math for a home, and so on.
const INFLATION = 3; // % a year; a round long-run assumption, shown on the page
const tileM = (l: string, v: string, s = '', cls = '') => `<div class="tile2"><div class="t2-l">${l}</div><div class="t2-v num ${cls}">${v}</div>${s ? `<div class="t2-s">${s}</div>` : ''}</div>`;
const signed = (n: number) => `${n >= 0 ? '+' : '−'}${money(Math.abs(n), 'USD', false)}`;
const longDate = (d: string) => toDate(d).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

function moduleHtml(a: Account) {
  if (a.type === 'depository') return cashModuleHtml(a);
  if (a.type === 'credit') return cardModuleHtml(a);
  if (a.type === 'loan') return loanLinkHtml(`a:${a.account_id}`, Math.max(0, a.current_balance ?? 0), loanKindOf(a));
  if (a.type === 'investment' && dash.holdings.some((h) => h.account_id === a.account_id && Math.abs(h.value ?? 0) >= 0.005)) return investModuleHtml(a);
  return '';
}

// Cash: what came in and went out lately, and what inflation does to money that sits.
function cashModuleHtml(a: Account) {
  const since = iso(new Date(Date.now() - 30 * 86_400_000));
  const tx = all.transactions.filter((t) => t.account_id === a.account_id && !t.pending && t.date >= since);
  const inn = tx.filter((t) => t.amount < 0).reduce((s, t) => s - t.amount, 0);
  const out = tx.filter((t) => t.amount > 0).reduce((s, t) => s + t.amount, 0);
  const h90 = accountHistory(a).filter((p) => p.date >= iso(new Date(Date.now() - 90 * 86_400_000)));
  const avg = h90.length ? h90.reduce((s, p) => s + p.v, 0) / h90.length : null;
  const bal = Math.max(0, a.current_balance ?? 0);
  const loss = (bal * INFLATION) / 100;
  return `<section class="sheet"><div class="sheet-head"><h2>Cash</h2><span class="muted small">Last 30 days</span></div>
    <div class="tiles2">
      ${tileM('Money in', money(inn, 'USD', false), '', 'in')}
      ${tileM('Money out', money(out, 'USD', false))}
      ${tileM('Net', signed(inn - out), '', inn - out >= 0 ? 'in' : 'down')}
      ${avg != null ? tileM('Average balance', money(avg, 'USD', false), 'Last 90 days') : ''}
      ${bal > 0 ? tileM('Inflation cost', `−${money(loss, 'USD', false)}/yr`, `At ${INFLATION}% inflation, if it earns nothing`, 'down') : ''}
    </div></section>`;
}

// Credit card: what paying it off looks like at the minimum, a bit more, or in a year.
function cardModuleHtml(a: Account) {
  const bal = a.current_balance ?? 0;
  const l = dash.liabilities.find((x) => x.account_id === a.account_id && x.kind === 'credit');
  if (bal <= 0.5) return `<section class="sheet"><h2 style="margin-bottom:6px">Paying it off</h2><p class="muted" style="margin:0">Nothing owed on this card.</p></section>`;
  const bankApr = (l?.aprs ?? []).find((x: any) => x.apr_type === 'purchase_apr')?.apr_percentage ?? null;
  const apr = a.apr_override ?? bankApr;
  const bankMin = l?.minimum_payment_amount && l.minimum_payment_amount > 0 ? l.minimum_payment_amount : null;
  // Same fallback as the Debt plan: about 1% of the balance plus a month's interest, at least $25.
  const minEst = a.min_override == null && bankMin == null;
  const min = a.min_override ?? bankMin ?? Math.max(25, Math.round(bal * 0.01 + (bal * (apr ?? 22)) / 1200));
  const r = (apr ?? 0) / 1200;
  const scen = (label: string, pay: number) => {
    const n = monthsToPayoff(bal, r, pay);
    return `<div class="tile2 scen"><div class="t2-l">${label}</div>
      <div class="t2-v">${isFinite(n) ? `Done ${monthYear(addMonthsTo(n))}` : 'Never at this payment'}</div>
      <div class="t2-s">${isFinite(n) ? `${spanText(n)} · ${money(Math.max(0, n * pay - bal), 'USD', false)} interest` : 'It doesn’t cover the interest'}</div></div>`;
  };
  const in12 = amortPayment(bal, r, 12);
  const stmt = l?.last_statement_balance;
  return `<section class="sheet"><div class="sheet-head"><h2>Paying it off</h2><span class="muted small">${apr != null ? `${apr}% APR${a.apr_override != null ? ' (yours)' : ''}` : 'No APR shared: set one on the Debt tab'}</span></div>
    ${stmt && stmt > 0 && l?.next_payment_due_date ? `<p class="card-tip good">Pay the statement balance, <strong class="num">${money(stmt)}</strong>, by ${fmtDue(l.next_payment_due_date)} and new purchases won’t be charged interest.</p>` : ''}
    <div class="tiles2 scen-grid">
      ${scen(`Minimum only, ${money(min, 'USD', false)}/mo${minEst ? ' (estimated)' : ''}`, min)}
      ${scen(`Minimum + $100, ${money(min + 100, 'USD', false)}/mo`, min + 100)}
      ${scen(`${money(in12, 'USD', false)}/mo`, in12).replace('<div class="t2-l">', '<div class="t2-l">Paid off in a year: ')}
    </div>
    <p class="muted small" style="margin:10px 0 0">Assumes the same payment every month and no new purchases. Banks lower the minimum as the balance falls, so paying only the minimum takes longer than shown.${minEst ? ' Your bank doesn’t share a minimum: set yours under Details.' : ''} <a class="alink" href="#/debt">Debt plan</a></p></section>`;
}

// Investment account: what it holds, by type, plus its holdings table.
function investModuleHtml(a: Account) {
  const hs = dash.holdings.filter((h) => h.account_id === a.account_id && Math.abs(h.value ?? 0) >= 0.005);
  const withCost = hs.filter((h) => h.cost_basis != null);
  const gain = withCost.reduce((t, h) => t + (h.value ?? 0) - (h.cost_basis ?? 0), 0);
  const cost = withCost.reduce((t, h) => t + (h.cost_basis ?? 0), 0);
  const total = hs.reduce((t, h) => t + (h.value ?? 0), 0);
  const cash = hs.filter((h) => classOf(h) === 'cash').reduce((t, h) => t + (h.value ?? 0), 0);
  return `<section class="sheet"><div class="sheet-head"><h2>What it holds</h2><a class="alink small" href="#/investments">All investments</a></div>
      <div class="inv-summary"><div class="inv-stats"><div class="tiles2 inv-tiles">
        ${withCost.length ? tileM('Gain or loss', `${signed(gain)}${cost ? ` (${gain >= 0 ? '+' : '−'}${Math.abs((gain / cost) * 100).toFixed(1)}%)` : ''}`, '', gain >= 0 ? 'in' : 'down') : ''}
        ${tileM('Holdings', String(hs.length))}
        ${tileM('Cash waiting to invest', money(cash, 'USD', false), total ? `${Math.round((cash / total) * 100)}% of the account` : '')}
      </div></div>
      <div class="inv-pie">${typeDonutHtml(hs, new Map(), 'inv')}</div></div></section>
    <section class="sheet" id="holdings" data-acct="${esc(a.account_id)}"></section>`;
}

// ---------- things you own: purchase, and for a home, the mortgage ----------
type Details = { purchase_price?: number; purchase_date?: string; loan_start?: number; loan_rate?: number; loan_years?: number; loan_link?: string; loan_links?: string[]; mileage?: number; down_payment?: number };
let editingDetails = false;
let editingValue = false;  // the value box at the top of a thing you own
let ownedPts: ChartPt[] = [];
let planSeries: TimeSeries[] = [];

// The loan you linked to it (a connected loan account or one you entered).
function linkedLoan(ref?: string): { bal: number; name: string; href: string } | null {
  if (!ref) return null;
  if (ref.startsWith('a:')) {
    const a = dash.accounts.find((x) => x.account_id === ref.slice(2));
    return a ? { bal: Math.max(0, a.current_balance ?? 0), name: aName(a), href: `#/account/${encodeURIComponent(a.account_id)}` } : null;
  }
  const m = dash.manual.find((x) => x.id === Number(ref.slice(2)));
  return m ? { bal: m.value, name: mName(m), href: `#/item/${m.id}` } : null;
}

// The mortgage's standard schedule from its starting balance, rate and term.
function mortgageSchedule(d: Details & { loan_date?: string }) {
  const start = d.loan_date ?? d.purchase_date;
  if (!d.loan_start || d.loan_rate == null || !start) return null;
  const L0 = d.loan_start, r = d.loan_rate / 1200, N = (d.loan_years ?? 30) * 12;
  const pmt = amortPayment(L0, r, N);
  const balAt = (k: number) => Math.max(0, r ? L0 * Math.pow(1 + r, k) - (pmt * (Math.pow(1 + r, k) - 1)) / r : L0 - pmt * k);
  const t0 = toDate(start).getTime();
  const k = Math.max(0, Math.min(N, (Date.now() - t0) / (30.4375 * 86_400_000)));
  const end = toDate(start); end.setMonth(end.getMonth() + N);
  return { L0, r, N, pmt, balAt, k, t0, balNow: balAt(k), end, interestSoFar: Math.max(0, pmt * Math.floor(k) - (L0 - balAt(Math.floor(k)))) };
}

// What you typed wins; when the linked loan is a connected account, the lender's own terms
// (original amount, rate, start and end dates) fill in whatever you left blank.
// The loans on a home or car (any number; a loan belongs to one place at most). Older saves kept one in loan_link.
const linksOf = (m: Manual): string[] => {
  const d = m.details ?? {};
  return [...new Set([...(d.loan_links ?? []), ...(d.loan_link && d.loan_link !== 'none' ? [d.loan_link] : [])])];
};
// The primary loan is the one the schedule describes: the first one when you typed the starting
// mortgage yourself, otherwise the first connected loan whose lender shares its terms.
// A connected loan's own terms, when the lender shares them.
// Some lenders leave out the start date but share the payoff date: then the start is the payoff date
// minus the term (yours if you typed one, else the standard term that best fits today's balance).
function lenderTerms(ref: string, yoursYears?: number, yoursStart?: number, yoursDate?: string) {
  if (!ref.startsWith('a:')) return null;
  const l = dash.liabilities.find((x) => x.account_id === ref.slice(2));
  const rate = l?.interest_rate_percentage ?? l?.interest_rate?.percentage;
  if (!l?.origination_principal_amount || rate == null) return null;
  const P0 = yoursStart ?? (l.origination_principal_amount as number);
  if (yoursDate && !l.origination_date) {
    const yrs = yoursYears ?? (l.maturity_date ? Math.round(monthsBetween(yoursDate, l.maturity_date) / 12) : 30);
    return { start: P0, rate: rate as number, years: Math.min(50, Math.max(1, yrs)), date: yoursDate, dateGuessed: false };
  }
  if (l.origination_date) {
    const yrs = l.maturity_date ? Math.round(monthsBetween(l.origination_date, l.maturity_date) / 12) : 30;
    return { start: P0, rate: rate as number, years: Math.min(50, Math.max(1, yrs)), date: l.origination_date as string, dateGuessed: false };
  }
  if (!l.maturity_date) return null;
  const startFor = (y: number) => { const d0 = toDate(l.maturity_date); d0.setMonth(d0.getMonth() - y * 12); return iso(d0); };
  const bal = Math.max(0, dash.accounts.find((a) => a.account_id === ref.slice(2))?.current_balance ?? 0);
  const fit = (y: number) => {
    const r = rate / 1200, N = y * 12, pmt = amortPayment(P0, r, N), k = monthsBetween(startFor(y), todayIso());
    return Math.abs((r ? P0 * Math.pow(1 + r, k) - (pmt * (Math.pow(1 + r, k) - 1)) / r : P0 - pmt * k) - bal);
  };
  const lenderYears = Number(String(l.loan_term ?? '').match(/\d+/)?.[0]) || 0;
  const choices = (yoursYears ? [yoursYears] : lenderYears ? [lenderYears] : [30, 25, 20, 15, 10]).filter((y) => startFor(y) < todayIso());
  if (!choices.length) return null;
  const years = choices.reduce((b, y) => (fit(y) < fit(b) ? y : b));
  return { start: P0, rate: rate as number, years, date: startFor(years), dateGuessed: true };
}
// Field by field: what you typed wins, the lender fills the rest (including the loan's start date).
function effectiveDetails(m: Manual): Details & { loan_date?: string; fromLender?: boolean; primary?: string; dateGuessed?: boolean } {
  const d: Details = { ...(m.details ?? {}) };
  const links = linksOf(m);
  // A typed price and down payment set the starting loan; a typed purchase date sets its start.
  const typedStart = d.loan_start ?? (d.purchase_price != null && d.down_payment != null ? Math.max(0, d.purchase_price - d.down_payment) : undefined);
  for (const ref of links) {
    const t = lenderTerms(ref, d.loan_years, typedStart, d.purchase_date);
    if (!t) continue;
    return { ...d, loan_start: typedStart ?? t.start, loan_rate: d.loan_rate ?? t.rate, loan_years: d.loan_years ?? t.years, loan_date: t.date,
      fromLender: typedStart == null, primary: ref, dateGuessed: t.dateGuessed };
  }
  if (d.loan_start == null && d.purchase_price != null && d.down_payment != null) return { ...d, loan_start: Math.max(0, d.purchase_price - d.down_payment), primary: links[0] };
  return { ...d, primary: links[0] };
}

// Loans that could be on a home or car, best match first (mortgages for a home, auto loans for a car).
function loanChoices(m: Manual): [string, string][] {
  const want = m.kind === 'home' ? ['mortgage', 'heloc'] : m.kind === 'car' ? ['auto'] : [];
  const all2: [string, string, string][] = [
    ...dash.accounts.filter((a) => a.type === 'loan').map((a) => [`a:${a.account_id}`, aName(a), loanKindOf(a)] as [string, string, string]),
    ...dash.manual.filter((x) => x.kind === 'loan').map((x) => [`m:${x.id}`, mName(x), manualLoanKind(x)] as [string, string, string]),
  ];
  return all2.sort((x, y) => Number(want.includes(y[2])) - Number(want.includes(x[2]))).map(([v, l, k]) => [v, `${l} (${LOAN_KIND_LABEL[k as LoanKind]})`]);
}

function ownedModuleHtml(m: Manual) {
  if (m.kind === 'loan') return loanLinkHtml(`m:${m.id}`, m.value, manualLoanKind(m));
  const d = effectiveDetails(m);
  const home = m.kind === 'home', car = m.kind === 'car';
  const links = linksOf(m);
  const hasAny = d.purchase_price != null || d.purchase_date || d.loan_start || d.loan_link || links.length;
  const title = home ? 'Purchase and mortgage' : car ? 'Purchase and loan' : 'Purchase';
  if (editingDetails || !hasAny) return `<section class="sheet"><div class="sheet-head"><h2>${title}</h2>${hasAny ? '' : '<span class="muted small">Optional</span>'}</div>${detailsFormHtml(m, m.details ?? {})}${home || car ? loansBlockHtml(m, links) : ''}</section>`;

  const V = m.value, P = d.purchase_price ?? null;
  const yrs = d.purchase_date ? (Date.now() - toDate(d.purchase_date).getTime()) / (365.25 * 86_400_000) : null;
  const loans = links.map((ref) => ({ ref, ...linkedLoan(ref)! })).filter((x) => x.name);
  const loan = loans.find((x) => x.ref === d.primary) ?? null;   // the one the schedule describes
  // No loan linked (and no starting mortgage typed in) = paid off or bought outright.
  const noLoan = !loans.length && !(m.details ?? {}).loan_start;
  const sched = noLoan ? null : mortgageSchedule(d);
  // The lender's own numbers and your real payments, when the main loan is a connected account.
  const acct = loan && d.primary?.startsWith('a:') ? dash.accounts.find((x) => x.account_id === d.primary!.slice(2)) : undefined;
  const liab = acct ? dash.liabilities.find((x) => x.account_id === acct.account_id) : undefined;
  const model = acct ? loanModel(acct) : null;
  const realPay = model?.paidAvg ? model.paidAvg - model.escrow : null;
  const pace = sched ? (realPay && realPay > sched.pmt ? realPay : sched.pmt) : 0;
  // Everything owed on it: every linked loan, or the schedule's estimate when none is linked.
  const bal = noLoan ? 0 : loans.length ? loans.reduce((t, x) => t + x.bal, 0) : sched?.balNow ?? null;

  // Grouped label/value rows instead of a wall of tiles.
  type Row = [string, string, string?, string?];
  const purchase: Row[] = [], mortgage: Row[] = [];
  if (P != null) purchase.push([isPriced(m) ? 'You paid' : 'Bought for', money(P, 'USD', false), d.purchase_date ? longDate(d.purchase_date) : '']);
  // Down payment: yours if you typed it, otherwise price minus the starting mortgage.
  const down = d.down_payment ?? (sched && P && !d.fromLender ? Math.max(0, P - sched.L0) : null);
  if (down != null && (home || car)) purchase.push(['Down payment', money(down, 'USD', false), P ? `${Math.round((down / P) * 100)}% of the price${d.down_payment == null ? ', price minus the mortgage' : ''}` : '']);
  if (P) {
    const ch = V - P, pct = (ch / P) * 100;
    const perYr = yrs && yrs >= 1 && V > 0 ? (Math.pow(V / P, 1 / yrs) - 1) * 100 : null;
    purchase.push([ch >= 0 ? 'Gained in value' : 'Lost in value', signed(ch), `${pct >= 0 ? '+' : '−'}${Math.abs(pct).toFixed(1)}%${perYr != null ? `, ${perYr >= 0 ? '+' : '−'}${Math.abs(perYr).toFixed(1)}% a year` : ''}`, ch >= 0 ? 'in' : 'down']);
  }
  if (sched) {
    const full = liab ? liab.next_monthly_payment ?? liab.next_payment_amount : null;
    mortgage.push(['Monthly principal and interest', money(sched.pmt), `${d.loan_rate}% for ${d.loan_years ?? 30} years${full && full > sched.pmt * 1.02 ? `; your bill is ${money(full)} with escrow (taxes and insurance)` : ''}`]);
    if (loan) mortgage.push(['Principal paid so far', money(Math.max(0, sched.L0 - loan.bal), 'USD', false), `${Math.round((Math.max(0, sched.L0 - loan.bal) / sched.L0) * 100)}% of ${money(sched.L0, 'USD', false)}`, 'in']);
    mortgage.push(['Interest paid so far', money(sched.interestSoFar, 'USD', false), 'Estimated']);
    if (liab?.ytd_interest_paid != null) mortgage.push(['Interest paid this year', money(liab.ytd_interest_paid, 'USD', false), 'From your lender']);
    if (model && pace > sched.pmt * 1.02) mortgage.push(['You pay toward the loan', money(pace), `${money(pace - sched.pmt)} a month over the required principal and interest, from your payment history`, 'in']);
    if (loan) {
      const n = monthsToPayoff(loan.bal, sched.r, pace);
      const ahead = sched.balNow - loan.bal;
      if (isFinite(n)) mortgage.push(['Paid off around', monthYear(addMonthsTo(n)), `${model ? 'At what you really pay. ' : ''}${Math.abs(ahead) > 500 ? `${money(Math.abs(ahead), 'USD', false)} ${ahead > 0 ? 'ahead of' : 'behind'} schedule; ` : ''}schedule says ${monthYear(sched.end)}`]);
    } else mortgage.push(['Paid off', monthYear(sched.end), 'By the schedule']);
  }
  const group = (h: string, rows: Row[]) => rows.length ? `<div class="kv-group"><h3>${h}</h3>${rows.map(([l, v, sub, cls]) => `<div class="kv"><span class="kv-l">${l}${sub ? `<span class="kv-s">${sub}</span>` : ''}</span><span class="kv-v num ${cls ?? ''}">${v}</span></div>`).join('')}</div>` : '';

  // The headline: equity, as value split into what you own and what you owe.
  let headline = '';
  if (bal != null && V > 0) {
    const eq = V - bal, pctEq = Math.max(0, Math.min(100, (eq / V) * 100));
    headline = `<div class="eq-head"><div class="t2-l">Equity</div><div class="eq-big num${eq < 0 ? ' down' : ''}">${money(eq, 'USD', false)}</div>
      <div class="eq-bar" role="img" aria-label="${Math.round(pctEq)}% yours"><i style="width:${pctEq}%"></i></div>
      <div class="eq-legend"><span><b class="sw own"></b>Yours ${Math.round(pctEq)}%</span><span><b class="sw owe"></b>${noLoan ? 'Nothing owed' : `Owed ${money(bal, 'USD', false)}${loans.length ? '' : ' (estimated)'}`}</span><span class="muted">Value ${money(V, 'USD', false)}</span></div></div>`;
  }
  // Equity over time: value drawn as a straight line from what you paid, the loan by its schedule
  // (bent to land on the linked loan's real balance). Estimated, so dashed.
  let chart = '';
  if (sched && sched.k > 1) {
    // The plan when the loan started vs. what really happened, then the rest at today's pace.
    const now = loan ? loan.bal : sched.balNow;
    const gap = now - sched.balNow;             // below zero = ahead of the plan
    const at = (k: number) => { const d0 = new Date(sched.t0); d0.setMonth(d0.getMonth() + k); return d0.getTime(); };
    const plan = Array.from({ length: sched.N + 1 }, (_, k) => ({ t: at(k), v: sched.balAt(k) }));
    const you = Array.from({ length: Math.floor(sched.k) + 1 }, (_, k) => ({ t: at(k), v: Math.max(0, sched.balAt(k) + gap * (k / sched.k)) }));
    you.push({ t: Date.now(), v: now });
    const ahead: { t: number; v: number }[] = [{ t: Date.now(), v: now }];
    for (let b = now, k = 1; b > 0 && k <= 600; k++) { b = Math.max(0, b * (1 + sched.r) - pace); const d0 = new Date(); d0.setMonth(d0.getMonth() + k); ahead.push({ t: d0.getTime(), v: b }); }
    planSeries = [
      { label: 'Plan when the loan started', pts: plan, color: themeColor('--ink-3', '#8a93a3'), dash: '6 5', width: 2 },
      { label: 'You (estimated before today)', pts: you, color: themeColor('--own', '#008a17') },
      { label: 'At your pace', pts: ahead, color: themeColor('--own', '#008a17'), dash: '2 4', width: 2 },
    ];
    // How far ahead: the plan month that matches today's balance.
    const kMatch = plan.findIndex((p) => p.v <= now);
    const monthsAhead = kMatch >= 0 ? kMatch - sched.k : 0;
    const msg = -gap > 500 && monthsAhead >= 1
      ? `<p class="card-tip good">You’re <strong>${money(-gap, 'USD', false)}</strong> ahead of the original plan, about <strong>${spanText(monthsAhead)}</strong> early. Nice work.</p>`
      : gap > 500 ? `<p class="card-tip">You’re ${money(gap, 'USD', false)} behind the original plan. Extra payments close the gap fastest early on.</p>`
      : '<p class="card-tip good">Right on plan.</p>';
    chart = `<div class="owned-chart"><h3>${home ? 'Mortgage' : 'Loan'}: plan vs. you</h3>
      ${msg}<p class="muted small" style="margin:0 0 4px">From ${money(sched.L0, 'USD', false)} in ${monthYear(new Date(sched.t0))} to ${money(now, 'USD', false)} today: ${money(Math.max(0, sched.L0 - now), 'USD', false)} paid off.</p>
      ${timeChartHtml(planSeries, 'Loan balance: the original plan, your estimated path and today’s pace')}
      <p class="muted small nw-note">The plan is the loan’s amount, rate and term.${!d.fromLender && (m.details ?? {}).loan_start == null && d.down_payment != null ? ` It starts at ${money(sched.L0, 'USD', false)}: your price minus your down payment.` : ''}${d.dateGuessed ? ` Your lender doesn’t share the start date, so it’s estimated as ${monthYear(new Date(sched.t0))}: a ${d.loan_years}-year loan ending when the lender says it does. Type the term under Edit if that’s wrong.` : ''} Your path before today is estimated${loan ? ', ending at today’s real balance' : ''}.</p></div>`;
  } else if (P && d.purchase_date && (noLoan || !loans.length) && yrs && yrs > 0.1) {
    const kNow = yrs * 12;
    const gap = sched && loan ? loan.bal - sched.balNow : 0;
    const pts: ChartPt[] = [];
    const t0 = toDate(d.purchase_date);
    for (let k = 0; k < kNow; k += 1) {
      const dt = new Date(t0); dt.setMonth(dt.getMonth() + k);
      // Months into the loan (a refinance can start after the purchase; before it, use the starting amount).
      const kl = sched ? (dt.getTime() - sched.t0) / (30.4375 * 86_400_000) : 0;
      const owed = sched ? (kl < 0 ? sched.L0 : Math.max(0, sched.balAt(kl) + gap * (sched.k ? kl / sched.k : 0))) : 0;
      pts.push({ date: iso(dt), v: P + (V - P) * (k / kNow) - owed, est: true });
    }
    pts.push({ date: todayIso(), v: V - (bal ?? 0) });
    ownedPts = thin(pts);
    chart = `<div class="owned-chart"><h3>${sched || loan ? 'Equity' : 'Value'} since you bought it</h3>${lineChartHtml(ownedPts, '#008a17', 'Equity')}
      <p class="muted small nw-note">Estimated: value grows in a straight line from what you paid to today’s value${sched ? ', and the mortgage follows its schedule' : ''}.</p></div>`;
  }
  const needDate = !sched && !noLoan && d.loan_start && d.loan_rate != null && !d.purchase_date && !d.loan_date;
  const left = headline + (chart || (headline && P && !d.purchase_date ? '<p class="muted small" style="margin:14px 0 0">Add when you bought it (Edit) to see your equity over time.</p>' : ''));
  const right = group('Purchase', purchase) + group(home ? 'Mortgage' : 'Loan', mortgage);
  return `<section class="sheet"><div class="sheet-head"><h2>${title}</h2><button class="textbtn small" data-edit-details>Edit</button></div>
    ${needDate ? '<p class="card-tip">Add when you bought it (Edit) to see the mortgage schedule, interest paid and payoff date.</p>' : ''}
    <div class="owned-grid${left && right ? '' : ' solo'}">${left ? `<div>${left}</div>` : ''}${right ? `<div>${right}</div>` : ''}</div>
    ${home || car ? loansBlockHtml(m, links) : ''}</section>`;
}

// A small link mark on the Overview: on a loan, the home or car it's on; on a home or car, its loans.
const LINK_ICON = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/></svg>';
function linkMark(ref: string | null, m?: Manual) {
  if (m && (m.kind === 'home' || m.kind === 'car')) {
    const names = linksOf(m).map((x) => linkedLoan(x)?.name).filter(Boolean);
    return names.length ? `<span class="link-badge" title="Loans on it: ${esc(names.join(', '))}">${LINK_ICON}</span>` : '';
  }
  const o = ref ? ownerOf(ref) : null;
  return o ? `<span class="link-badge" title="Linked to ${esc(mName(o))}">${LINK_ICON}</span>` : '';
}

// ---------- linking loans to what they paid for (stored on the home or car as loan_links) ----------
const ownerOf = (ref: string) => dash.manual.find((x) => (x.kind === 'home' || x.kind === 'car') && linksOf(x).includes(ref)) ?? null;
const loanLabelOf = (ref: string) => {
  const a = ref.startsWith('a:') ? dash.accounts.find((x) => x.account_id === ref.slice(2)) : null;
  const mm = ref.startsWith('m:') ? dash.manual.find((x) => x.id === Number(ref.slice(2))) : null;
  return LOAN_KIND_LABEL[a ? loanKindOf(a) : mm ? manualLoanKind(mm) : 'other'];
};

// On a home or car: add a loan (any number), or say there isn't one. Loans already on
// another home or vehicle are marked; picking one asks before moving it.
function linkAskHtml(m: Manual, links: string[]) {
  const opts = loanChoices(m).filter(([v]) => !links.includes(v));
  if (!opts.length) return '';
  const label = (v: string, l: string) => { const o = ownerOf(v); return o ? `${l}, on ${mName(o)}` : l; };
  return `<form class="link-ask" data-link-owner="${m.id}"><span>${links.length ? 'Add another loan' : 'Add a loan'}</span>
    <select name="ref" aria-label="Loan">${opts.map(([v, l]) => `<option value="${esc(v)}">${esc(label(v, l))}</option>`).join('')}</select><button class="btn small primary">Link</button></form>`;
}

// The loans on a home or car: one row each (with Unlink), the total, then a row to add one.
function loansBlockHtml(m: Manual, links: string[]) {
  const loans = links.map((ref) => ({ ref, l: linkedLoan(ref) })).filter((x) => x.l) as { ref: string; l: { bal: number; name: string; href: string } }[];
  const total = loans.reduce((t, x) => t + x.l.bal, 0);
  const rows = loans.map((x) => `<div class="loan-row"><span class="lr-kind muted small">${loanLabelOf(x.ref)}</span><a class="alink lr-name" href="${x.l.href}">${esc(x.l.name)}</a>
      <span class="lr-bal num">${money(x.l.bal, 'USD', false)}</span><button class="btn small ghost" data-unlink-ref="${esc(x.ref)}" data-owner="${m.id}">Unlink</button></div>`).join('');
  return `<div class="loans-block"><h3>${m.kind === 'home' ? 'Mortgage and loans on it' : 'Loans on it'}</h3>
    ${rows || '<p class="muted small lr-none">None linked, so it counts as paid off.</p>'}
    ${loans.length > 1 ? `<div class="loan-row lr-total"><span class="lr-kind"></span><span class="lr-name">Owed in all</span><span class="lr-bal num">${money(total, 'USD', false)}</span><span></span></div>` : ''}
    ${linkAskHtml(m, links)}</div>`;
}

// On a loan (connected or entered): what it paid for, and what that means together.
function loanLinkHtml(ref: string, bal: number, kind: LoanKind) {
  const p = ownerOf(ref);
  if (!p) {
    const want = kind === 'mortgage' || kind === 'heloc' ? 'home' : kind === 'auto' ? 'car' : null;
    const cands = dash.manual.filter((x) => x.kind === 'home' || x.kind === 'car')
      .sort((x, y) => Number(y.kind === want) - Number(x.kind === want));
    if (!cands.length) return want ? `<section class="sheet"><h2 style="margin-bottom:6px">What it pays for</h2><p class="muted small" style="margin:0">Add the ${want === 'home' ? 'home' : 'vehicle'} on the Overview (+ Add asset) and link it here to see equity and how much is paid off.</p></section>` : '';
    return `<section class="sheet"><h2 style="margin-bottom:10px">What it pays for</h2>
      <form class="link-ask" data-link-loan="${esc(ref)}"><span>Link it to</span><select name="owner" aria-label="Home or vehicle">${cands.map((x) => `<option value="${x.id}">${esc(mName(x))}</option>`).join('')}</select><button class="btn small primary">Link</button>
      <span class="muted small">to see equity and how much is paid off on both pages.</span></form></section>`;
  }
  const d = effectiveDetails(p);
  // The schedule describes the primary loan only; for a second loan (say a home equity line) it doesn't apply.
  const sched = d.primary === ref ? mortgageSchedule(d) : null;
  const V = p.value;
  const others = linksOf(p).filter((x) => x !== ref).map((x) => linkedLoan(x)).filter(Boolean) as { bal: number }[];
  const owed = bal + others.reduce((t, x) => t + x.bal, 0);
  const tiles = [
    tileM(p.kind === 'home' ? 'Home value' : 'Vehicle value', money(V, 'USD', false), 'Your estimate'),
    others.length ? tileM('Owed on it in all', money(owed, 'USD', false), `This and ${others.length} other loan${others.length > 1 ? 's' : ''}`) : '',
    tileM('Equity', money(V - owed, 'USD', false), V > 0 ? `${Math.round(((V - owed) / V) * 100)}% of the value${others.length ? ', after all loans' : ''}` : '', V - owed >= 0 ? '' : 'down'),
    V > 0 ? tileM(others.length ? 'Combined loan-to-value' : 'Loan-to-value', `${Math.round((owed / V) * 100)}%`, p.kind === 'home' ? (owed / V <= 0.8 ? 'At or under 80%: PMI can usually come off' : 'Over 80%: lenders may require PMI') : '') : '',
    sched ? tileM('Principal paid so far', money(Math.max(0, sched.L0 - bal), 'USD', false), `${Math.round((Math.max(0, sched.L0 - bal) / sched.L0) * 100)}% of ${money(sched.L0, 'USD', false)}`, 'in') : '',
    sched ? tileM('Interest paid so far', money(sched.interestSoFar, 'USD', false), 'Estimated from the schedule') : '',
  ].join('');
  return `<section class="sheet"><div class="sheet-head"><h2>${p.kind === 'home' ? 'The home' : 'The vehicle'}: <a class="alink" href="#/item/${p.id}">${esc(mName(p))}</a></h2>
    <button class="textbtn small quiet-link" data-unlink-ref="${esc(ref)}" data-owner="${p.id}">Unlink</button></div>
    <div class="tiles2">${tiles}</div>
    ${sched || d.primary ? '' : `<p class="muted small" style="margin:10px 0 0">Add the starting loan amount and rate on <a class="alink" href="#/item/${p.id}">its page</a> to see how much is paid off.</p>`}</section>`;
}

function wireLinks(root: HTMLElement) {
  const byId = (id: string | number) => dash.manual.find((x) => x.id === Number(id))!;
  const put = (m: Manual, links: string[], msg?: string) => api(`/api/manual/${m.id}`, { method: 'PATCH', body: { details: { loan_links: links.length ? links : null, loan_link: null } } }).then(() => msg && toast(msg));
  // A loan belongs to one home or vehicle: linking one that's elsewhere asks first, then moves it.
  const link = async (owner: Manual, ref: string) => {
    const cur = ownerOf(ref);
    if (cur && cur.id === owner.id) return;
    try {
      if (cur) {
        if (!confirm(`${linkedLoan(ref)?.name ?? 'This loan'} is already linked to ${mName(cur)}. A loan can only be on one home or vehicle.\n\nMove it to ${mName(owner)}?`)) return;
        await put(cur, linksOf(cur).filter((x) => x !== ref));
      }
      await put(owner, [...linksOf(owner), ref], cur ? `Moved to ${mName(owner)}.` : 'Linked.');
    } catch (e: any) { toast(e.message, true); }
    await refreshAll();
  };
  root.querySelectorAll<HTMLFormElement>('[data-link-owner]').forEach((f) => (f.onsubmit = (e) => { e.preventDefault(); link(byId(f.dataset.linkOwner!), String(new FormData(f).get('ref'))); }));
  root.querySelectorAll<HTMLFormElement>('[data-link-loan]').forEach((f) => (f.onsubmit = (e) => { e.preventDefault(); link(byId(String(new FormData(f).get('owner'))), f.dataset.linkLoan!); }));
  root.querySelectorAll<HTMLButtonElement>('[data-unlink-ref]').forEach((b) => (b.onclick = async () => {
    const m = byId(b.dataset.owner!);
    try { await put(m, linksOf(m).filter((x) => x !== b.dataset.unlinkRef), 'Unlinked.'); } catch (e: any) { toast(e.message, true); }
    await refreshAll();
  }));
}

function detailsFormHtml(m: Manual, d: Details) {
  const home = m.kind === 'home', car = m.kind === 'car';
  const lt = linksOf(m).map((r) => lenderTerms(r)).find(Boolean) ?? null;   // shown as hints; blank boxes use them
  const f = (name: string, label: string, val: unknown, attrs: string) => `<label class="df"><span>${label}</span><input name="${name}" ${attrs} value="${val ?? ''}"></label>`;
  return `<form class="details-form">
    <div class="df-row">
      ${f('purchase_price', isPriced(m) ? 'What you paid in total' : 'What you paid', d.purchase_price, 'type="number" min="0" step="any" placeholder="$"')}
      ${f('purchase_date', 'When you bought it', d.purchase_date, `type="date" max="${todayIso()}"`)}
      ${home || car ? f('down_payment', 'Down payment', d.down_payment, 'type="number" min="0" step="any" placeholder="$ (optional)"') : ''}
    </div>
    ${home ? `<div class="df-row">
      ${f('loan_start', 'Mortgage at the start', d.loan_start, `type="number" min="0" step="any" placeholder="${lt ? `${Math.round(lt.start).toLocaleString('en-US')} (lender)` : '$'}"`)}
      ${f('loan_rate', 'Interest rate %', d.loan_rate, `type="number" min="0" max="99" step="0.001" placeholder="${lt ? `${lt.rate} (lender)` : 'e.g. 6.5'}"`)}
      ${f('loan_years', 'Term in years', d.loan_years ?? '', `type="number" min="1" max="50" step="1" placeholder="${lt ? `${lt.years} (lender)` : '30'}"`)}
    </div>` : ''}
    <div class="df-actions"><button class="btn small primary">Save</button>${editingDetails ? '<button type="button" class="btn small ghost" data-cancel-details>Cancel</button>' : ''}
      <span class="muted small">${home ? `Fill in what you know${lt ? '; blank mortgage boxes use your lender’s numbers' : ''}. Projector works out equity, the schedule and interest from it; you don’t need past payments.` : 'Fill in what you know; Projector shows how its value has changed.'}</span></div>
  </form>`;
}

function wireOwnedModule(root: HTMLElement, m: Manual) {
  const ed = root.querySelector<HTMLButtonElement>('[data-edit-details]');
  if (ed) ed.onclick = () => { editingDetails = true; render(); };
  const cd = root.querySelector<HTMLButtonElement>('[data-cancel-details]');
  if (cd) cd.onclick = () => { editingDetails = false; render(); };
  const form = root.querySelector<HTMLFormElement>('.details-form');
  if (form) form.onsubmit = (e) => {
    e.preventDefault();
    const fd = new FormData(form), details: Record<string, unknown> = {};
    for (const k of ['purchase_price', 'down_payment', 'loan_start', 'loan_rate', 'loan_years']) if (fd.has(k)) { const v = String(fd.get(k)).trim(); details[k] = v === '' ? null : Number(v); }
    for (const k of ['purchase_date']) if (fd.has(k)) { const v = String(fd.get(k)); details[k] = v || null; }
    editingDetails = false;
    mutate(`/api/manual/${m.id}`, 'PATCH', { details }, 'Saved.');
  };
  wireLineChart(root.querySelector<SVGSVGElement>('.owned-chart .acct-chart:not(.time-chart)'), ownedPts);
  wireTimeChart(root.querySelector<SVGSVGElement>('.owned-chart .time-chart'), planSeries);
  wireLinks(root);
}

function renderDetailPage(r: Route) {
  const main = $('#main');
  if (r.kind === 'holding') { renderHoldingPage(r.id); return; }
  if (r.kind === 'item') {
    const m = dash.manual.find((x) => x.id === r.id);
    if (!m) { main.innerHTML = `<div class="crumbs"><a href="#/">← Dashboard</a></div><section class="sheet"><p class="muted">That item no longer exists.</p></section>`; return; }
    const isLoan = m.kind === 'loan';
    main.innerHTML = `<div class="crumbs"><a href="#/">← Dashboard</a></div>
      <section class="sheet acct-hero"><div class="hero-l"><span class="micon lg">${isLoan ? LOAN_ICONS[manualLoanKind(m)] : ICONS[m.kind]}</span>
        <div>${editingName
          ? `<form class="rename-form item-rename"><input name="name" value="${esc(m.name)}" maxlength="80" aria-label="Name" required><button class="btn small primary">Save</button><button type="button" class="btn small ghost" data-cancel-rename>Cancel</button></form>`
          : `<h1>${esc(mName(m))}</h1>`}
          <div class="muted hero-meta">${isLoan ? loanKindSelect('data-loan-manual', m.id, manualLoanKind(m)) : KIND_LABEL[m.kind]}${isPriced(m) ? ` · ${amountText(m)} × ${priceText(m)}` : ''}${m.kind === 'car' && m.details?.mileage != null ? ` · ${m.details.mileage.toLocaleString('en-US')} miles` : ''} · entered by you, updated ${ago(m.updated_at)}${editingName ? '' : ' · <button class="textbtn" data-rename>Rename</button>'}${m.kind === 'car' ? ` · <button class="textbtn" data-mileage>${m.details?.mileage != null ? 'Change mileage' : 'Add mileage'}</button>` : ''} · <button class="textbtn quiet-link" data-del-item>Delete</button></div></div></div>
        <div class="hero-r">${editingValue
          ? `<form class="value-form">${isPriced(m)
              ? `<label class="small muted">Amount ${m.kind === 'crypto' ? `(${esc(m.symbol ?? '')})` : `(${UNIT_LABEL[m.unit ?? 'oz']})`}<input name="quantity" type="number" min="0" step="any" value="${m.quantity ?? ''}" required></label>
                 <label class="small muted">Price per ${m.kind === 'crypto' ? 'coin' : UNIT_LABEL[m.unit ?? 'oz']}<input name="unit_price" type="number" min="0" step="any" value="${m.unit_price ?? ''}" required></label>`
              : `<input name="value" type="number" min="0" step="1" value="${Math.round(m.value)}" aria-label="${isLoan ? 'Amount owed' : 'Value'}" required>`}
              <button class="btn small primary">Save</button><button type="button" class="btn small ghost" data-cancel-value>Cancel</button></form>`
          : `<div class="big num">${money(m.value, 'USD', false)}</div>`}
          <div class="muted small">${isLoan ? 'owed' : isPriced(m) ? 'amount × price' : 'estimated value'}${editingValue ? '' : ` · <button class="textbtn" data-edit-value>${isLoan ? 'Update balance' : 'Update value'}</button>`}</div></div></section>
      ${ownedModuleHtml(m)}`;
    wireOwnedModule(main, m);
    const ev = main.querySelector<HTMLButtonElement>('[data-edit-value]');
    if (ev) ev.onclick = () => { editingValue = true; render(); main.querySelector<HTMLInputElement>('.value-form input')?.select(); };
    const cv = main.querySelector<HTMLButtonElement>('[data-cancel-value]');
    if (cv) cv.onclick = () => { editingValue = false; render(); };
    const mi = main.querySelector<HTMLButtonElement>('[data-mileage]');
    if (mi) mi.onclick = () => {
      const v = prompt('Mileage (leave empty to clear)', m.details?.mileage != null ? String(m.details.mileage) : '');
      if (v == null) return;
      const n = v.trim() === '' ? null : Math.round(Number(v.replace(/[,\s]/g, '')));
      if (n != null && !(n >= 0 && n < 10_000_000)) { toast('Enter the miles as a number.', true); return; }
      mutate(`/api/manual/${m.id}`, 'PATCH', { details: { mileage: n } }, n == null ? 'Mileage cleared.' : 'Mileage saved.');
    };
    main.querySelectorAll<HTMLSelectElement>('[data-loan-manual]').forEach((x) => (x.onchange = () => mutate(`/api/manual/${x.dataset.loanManual}`, 'PATCH', { loan_kind: x.value }, 'Loan type saved.')));
    const rn = main.querySelector<HTMLButtonElement>('[data-rename]');
    if (rn) rn.onclick = () => { editingName = true; render(); main.querySelector<HTMLInputElement>('.item-rename input')?.select(); };
    const cr = main.querySelector<HTMLButtonElement>('[data-cancel-rename]');
    if (cr) cr.onclick = () => { editingName = false; render(); };
    const rf = main.querySelector<HTMLFormElement>('.item-rename');
    if (rf) rf.onsubmit = (e) => { e.preventDefault(); editingName = false; mutate(`/api/manual/${m.id}`, 'PATCH', { name: String(new FormData(rf).get('name') ?? '').trim() }, 'Renamed.'); };
    const vf = main.querySelector<HTMLFormElement>('.value-form');
    if (vf) vf.onsubmit = (e) => {
      e.preventDefault();
      editingValue = false;
      const d = new FormData(vf);
      const body: Record<string, unknown> = {};
      if (d.has('quantity')) { body.quantity = Number(d.get('quantity')); body.unit_price = Number(d.get('unit_price')); } else body.value = Number(d.get('value'));
      mutate(`/api/manual/${m.id}`, 'PATCH', body, 'Saved.');
    };
    main.querySelector<HTMLButtonElement>('.hero-meta [data-del-item]')!.onclick = () => {
      if (!confirm(`Delete ${m.name}?`)) return;
      location.hash = '#/';
      mutate(`/api/manual/${m.id}`, 'DELETE', undefined, `Deleted ${m.name}.`);
    };
    return;
  }

  const a = all.accounts.find((x) => x.account_id === r.id);
  if (!a) { main.innerHTML = `<div class="crumbs"><a href="#/">← Dashboard</a></div><section class="sheet"><p class="muted">That account isn’t connected anymore.</p></section>`; return; }
  const item = itemById().get(a.item_id);
  const hidden = isHidden(a);
  const debt = a.type === 'credit' || a.type === 'loan';
  const loanHist = a.type === 'loan' ? loanHistory(a) : null;
  const hist: ChartPt[] = loanHist ?? accountHistory(a);
  const ranges = { '1M': 30, '3M': 91, '6M': 182, '1Y': 365, ALL: Infinity } as const;
  const cutoff = acctRange === 'ALL' ? '' : iso(new Date(Date.now() - ranges[acctRange] * 86_400_000));
  const pts = thin(hist.filter((p) => p.date >= cutoff));
  const myStreams = streams.filter((s) => s.account_id === a.account_id);
  const next = nextDates();
  const icon = a.type === 'loan' ? `<span class="micon lg">${LOAN_ICONS[loanKindOf(a)]}</span>` : badge(item, 'md');
  main.innerHTML = `<div class="crumbs"><a href="#/">← Dashboard</a></div>
    ${hidden ? `<div class="alert"><span>This account is hidden, so it’s left out of your totals.</span><button class="btn small primary" data-unhide="${esc(a.account_id)}">Unhide</button></div>` : ''}
    <section class="sheet acct-hero">
      <div class="hero-l">${icon}<div>
        ${editingName
          ? `<form class="rename-form"><input name="nickname" value="${esc(a.nickname ?? '')}" placeholder="${esc(a.name)}" maxlength="60" aria-label="Account name"><button class="btn small primary">Save</button><button type="button" class="btn small ghost" data-cancel-rename>Cancel</button></form>`
          : `<h1>${esc(aName(a))} <span class="muted small hero-mask">${esc(aMask(a))}</span></h1>`}
        <div class="muted hero-meta">${esc(item?.institution_name ?? '')} · ${a.type === 'loan' ? loanKindSelect('data-loan-acct', a.account_id, loanKindOf(a)) : esc(a.subtype ?? a.type)}${editingName ? '' : ` · <button class="textbtn" data-rename>Rename</button>`}${a.type === 'credit' && a.credit_limit == null ? ' · <button class="textbtn" data-goto-limit>Set credit limit</button>' : ''}${hidden ? '' : ` · <button class="textbtn quiet-link" data-hide="${esc(a.account_id)}">Hide account</button>`}</div></div></div>
      <div class="hero-r"><div class="big num">${money(a.current_balance)}</div><div class="muted small">${debt ? 'owed' : a.type === 'depository' && a.available_balance != null ? `${money(a.available_balance)} available` : 'balance'}</div></div>
    </section>
    ${moduleHtml(a)}
    <div class="row-2">
      <section class="sheet"><div class="sheet-head"><h2>Balance over time</h2>
        <div class="nw-ranges" role="group" aria-label="Time range">${(Object.keys(ranges) as (keyof typeof ranges)[]).map((k) => `<button class="rchip${k === acctRange ? ' on' : ''}" data-arange="${k}">${k === 'ALL' ? 'All' : k}</button>`).join('')}</div></div>
        ${lineChartHtml(pts, debt ? themeColor('--alert', '#b42318') : themeColor('--chart-ink', '#0b2545'), `${aName(a)} balance`)}
        ${loanHist ? `<p class="muted small nw-note">${dash.liabilities.find((x) => x.account_id === a.account_id)?.origination_date ? 'Dashed: estimated from the loan’s start date, amount, rate and term, ending at today’s real balance.' : 'Dashed: estimated backward from today’s balance using the rate and your payments (your lender doesn’t share the start date).'}</p>` : a.type === 'investment' ? '<p class="muted small nw-note">Investment history isn’t available, so this shows today’s value.</p>' : ''}</section>
      <section class="sheet">${a.type === 'loan' ? payoffHtml(a) : ''}<h2 style="margin-bottom:10px">Details</h2>${factsHtml(a)}</section>
    </div>
    ${myStreams.length ? `<section class="sheet"><h2 style="margin-bottom:10px">Recurring on this account</h2><table><thead><tr><th>Name</th><th>How often</th><th class="r">Amount</th><th class="r">Next</th></tr></thead><tbody>
      ${myStreams.map((st2) => `<tr><td>${esc(st2.label)}</td><td>${howOften(st2.cadence)}</td><td class="r num${st2.amount < 0 ? ' in' : ''}">${st2.amount < 0 ? '+' : ''}${money(Math.abs(st2.amount))}</td><td class="r">${fmtDue(next.get(st2.key)) || '—'}</td></tr>`).join('')}
      </tbody></table></section>` : ''}
    <section class="sheet" id="txns"></section>`;

  wireLineChart(main.querySelector<SVGSVGElement>('.acct-chart'), pts);
  main.querySelectorAll<HTMLButtonElement>('[data-arange]').forEach((b) => (b.onclick = () => { acctRange = b.dataset.arange as typeof acctRange; render(); }));
  main.querySelectorAll<HTMLButtonElement>('[data-hide]').forEach((x) => (x.onclick = () => mutate(`/api/accounts/${encodeURIComponent(x.dataset.hide!)}`, 'PATCH', { hidden: true }, 'Hidden.')));
  main.querySelectorAll<HTMLButtonElement>('[data-unhide]').forEach((x) => (x.onclick = () => mutate(`/api/accounts/${encodeURIComponent(x.dataset.unhide!)}`, 'PATCH', { hidden: false }, 'Unhidden.')));
  main.querySelectorAll<HTMLSelectElement>('[data-loan-acct]').forEach((x) => (x.onchange = () => mutate(`/api/accounts/${encodeURIComponent(x.dataset.loanAcct!)}`, 'PATCH', { loan_kind: x.value }, 'Loan type saved.')));
  const rn = main.querySelector<HTMLButtonElement>('[data-rename]');
  if (rn) rn.onclick = () => { editingName = true; render(); main.querySelector<HTMLInputElement>('.rename-form input')?.focus(); };
  const cr = main.querySelector<HTMLButtonElement>('[data-cancel-rename]');
  if (cr) cr.onclick = () => { editingName = false; render(); };
  const rf = main.querySelector<HTMLFormElement>('.rename-form');
  if (rf) rf.onsubmit = (e) => { e.preventDefault(); editingName = false; mutate(`/api/accounts/${encodeURIComponent(a.account_id)}`, 'PATCH', { nickname: String(new FormData(rf).get('nickname') ?? '') || null }, 'Name saved.'); };
  const em = main.querySelector<HTMLButtonElement>('[data-edit-min-acct]');
  if (em) em.onclick = () => { editingMin = a.account_id; render(); main.querySelector<HTMLInputElement>('.min-form input')?.focus(); };
  const cm = main.querySelector<HTMLButtonElement>('[data-cancel-min]');
  if (cm) cm.onclick = () => { editingMin = ''; render(); };
  const clm = main.querySelector<HTMLButtonElement>('[data-clear-min]');
  if (clm) clm.onclick = () => mutate(`/api/accounts/${encodeURIComponent(a.account_id)}`, 'PATCH', { min_override: null }, 'Back to the bank’s minimum.');
  const mf = main.querySelector<HTMLFormElement>('.min-form');
  if (mf) mf.onsubmit = (e) => { e.preventDefault(); editingMin = ''; mutate(`/api/accounts/${encodeURIComponent(a.account_id)}`, 'PATCH', { min_override: Number(new FormData(mf).get('min')) }, 'Minimum payment saved.'); };
  const gl = main.querySelector<HTMLButtonElement>('[data-goto-limit]');
  if (gl) gl.onclick = () => { editingLimit = a.account_id; location.hash = '#/'; };
  renderHoldings();
  wireLinks(main);
  renderTxns(a.account_id);
}

// ---------- credit usage ----------
// The bank's limit when it shares one, otherwise the one you entered.
const limitOf = (a: Account) => a.credit_limit ?? a.limit_override ?? null;
const usageLevel = (pct: number) => (pct >= 50 ? 'high' : pct >= 30 ? 'mid' : 'low');
const usageWord = { low: 'Good', mid: 'Getting high', high: 'High' } as const;

function creditUsageHtml() {
  // Most used first (% of limit); cards without a known limit go last, biggest balance first.
  const pctOf = (a: Account) => { const l = limitOf(a); return l ? Math.max(0, a.current_balance ?? 0) / l : -1; };
  const cards = dash.accounts.filter((a) => a.type === 'credit')
    .sort((x, y) => pctOf(y) - pctOf(x) || (y.current_balance ?? 0) - (x.current_balance ?? 0));
  if (!cards.length) return '';
  const items = itemById();
  const known = cards.filter((a) => limitOf(a));
  const used = known.reduce((s, a) => s + Math.max(0, a.current_balance ?? 0), 0);
  const limit = known.reduce((s, a) => s + (limitOf(a) ?? 0), 0);
  const pct = limit ? Math.round((used / limit) * 100) : null;
  const bar = (p: number) => `<div class="ubar" role="img" aria-label="${p}% used"><i class="u-${usageLevel(p)}" style="width:${Math.min(100, p)}%"></i></div>`;
  const rows = cards.map((a) => {
    const lim = limitOf(a);
    const bal = Math.max(0, a.current_balance ?? 0);
    const p = lim ? Math.round((bal / lim) * 100) : null;
    const editing = editingLimit === a.account_id;
    // Three quiet lines: name and balance of limit; the bar with its %; then terms and what's left.
    const terms = [...cardTerms(a),
      lim ? `${money(Math.max(0, lim - bal), 'USD', false)} left` : 'No limit from bank',
      a.credit_limit == null && !editing ? `<button class="textbtn" data-edit-limit="${esc(a.account_id)}">${a.limit_override ? 'edit limit' : 'set limit'}</button>` : ''].filter(Boolean);
    return `<div class="urow">
      <div class="urow-top">${badge(items.get(a.item_id))}<span class="urow-title"><a class="alink" href="#/account/${encodeURIComponent(a.account_id)}">${esc(aName(a))}</a>${maskHtml(a)}</span>
        <span class="urow-amt num">${money(bal, 'USD', false)}<span class="muted"> / ${lim ? money(lim, 'USD', false) : '?'}</span></span></div>
      ${p != null ? `<div class="urow-barline">${bar(p)}<span class="urow-pct num u-${usageLevel(p)}">${p}%${usageLevel(p) !== 'low' ? ` <span class="u-word">${usageWord[usageLevel(p)]}</span>` : ''}</span></div>` : ''}
      <div class="urow-terms">${terms.map((t) => `<span>${t}</span>`).join('<span class="sep">·</span>')}</div>
      ${editing
        ? `<form class="limit-form" data-acct="${esc(a.account_id)}"><input type="number" name="limit" min="1" step="1" placeholder="Credit limit" aria-label="Credit limit for ${esc(aName(a))}" value="${a.limit_override ?? ''}" required><button class="btn small primary">Save</button>${a.limit_override ? `<button type="button" class="btn small ghost quiet" data-clear-limit="${esc(a.account_id)}">Clear</button>` : ''}</form>`
        : ''}
    </div>`;
  }).join('');
  return `<h2 class="side-title">Credit card usage</h2>
    ${pct != null ? `<div class="utotal"><div class="utotal-top"><span class="big num">${pct}%</span><span class="u-word u-${usageLevel(pct)}">${usageWord[usageLevel(pct)]}</span>
        <span class="utotal-amt num">${money(used, 'USD', false)}<span class="muted"> / ${money(limit, 'USD', false)}</span></span></div>
      ${bar(pct)}
      <div class="muted small">${money(Math.max(0, limit - used), 'USD', false)} available${known.length < cards.length ? ` · ${known.length} of ${cards.length} cards` : ''}</div></div>` : ''}
    ${(() => {
      const missing = cards.filter((c) => !limitOf(c));
      const owed = missing.filter((c) => (c.current_balance ?? 0) > 0);
      if (!missing.length) return '';
      return owed.length
        ? `<div class="alert" style="margin:0 0 10px"><span>The total above leaves out <strong>${owed.map((c) => esc(c.name)).join(', ')}</strong> (${money(owed.reduce((t, c) => t + (c.current_balance ?? 0), 0), 'USD', false)} owed) because the bank doesn’t share ${owed.length > 1 ? 'their limits' : 'its limit'}. Set ${owed.length > 1 ? 'them' : 'it'} below for a true number.</span></div>`
        : `<p class="muted small" style="margin:0 0 6px">${missing.length} card${missing.length > 1 ? 's' : ''} with no limit from the bank ${missing.length > 1 ? 'are' : 'is'} left out of the total.</p>`;
    })()}
    <div class="urows">${rows}</div>
    <p class="muted small" style="margin:10px 0 0">Using under 30% of your limits is generally best for your credit score.</p>`;
}

const fmtDue = (d: string | null | undefined) => (d ? new Date(d + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : '');

// One small line per card from Liabilities: interest rate, minimum payment, due date (each may be missing).
function cardTerms(a: Account): string[] {
  const l = dash.liabilities.find((x) => x.account_id === a.account_id && x.kind === 'credit');
  if (!l) return [];
  const apr = (l.aprs ?? []).find((x: any) => x.apr_type === 'purchase_apr');
  return [
    apr ? `<strong class="num">${apr.apr_percentage}%</strong> APR` : '',
    l.next_payment_due_date && (a.current_balance ?? 0) > 0 ? `due ${fmtDue(l.next_payment_due_date)}` : '',
    l.is_overdue ? '<span class="u-word u-high">⚠ Overdue</span>' : '',
  ].filter(Boolean);
}

// Loans: connected loan accounts (with Plaid's loan details when the bank shares them) plus ones you entered.
function loansHtml() {
  const items = itemById();
  const connected = dash.accounts.filter((a) => a.type === 'loan');
  const manual = dash.manual.filter((m) => m.kind === 'loan');
  // Biggest balance first, connected and hand-entered loans together.
  const rows = [
    ...connected.map((a) => {
      const l = dash.liabilities.find((x) => x.account_id === a.account_id);
      const rate = l?.interest_rate_percentage ?? l?.interest_rate?.percentage;
      // Next payment due (mortgage: next_monthly_payment; other loans: next_payment_amount). Not the last payment.
      const pay = l?.next_monthly_payment ?? l?.next_payment_amount ?? l?.minimum_payment_amount;
      const k = loanKindOf(a);
      const inst = items.get(a.item_id)?.institution_name;
      const bits = [rate != null ? `<strong class="num">${rate}%</strong>` : '', pay != null ? `${money(pay)}/mo` : '', l?.next_payment_due_date ? `due ${fmtDue(l.next_payment_due_date)}` : ''].filter(Boolean);
      return { bal: a.current_balance ?? 0, html: `<div class="lrow"><span class="micon lg">${LOAN_ICONS[k]}${linkMark(`a:${a.account_id}`)}</span>
        <div class="acct-main"><div class="l1"><a class="alink" href="#/account/${encodeURIComponent(a.account_id)}">${esc(aName(a))}</a>${maskHtml(a)}</div>
          <div class="l2 muted small">${loanKindSelect('data-loan-acct', a.account_id, k)}${inst ? ` · ${esc(inst)}` : ''}</div>
          ${bits.length ? `<div class="l2 muted small">${bits.join(' · ')}</div>` : ''}</div>
        <span class="num">${money(a.current_balance, 'USD', false)}</span></div>` };
    }),
    ...manual.map((m) => {
      const k = manualLoanKind(m);
      return { bal: m.value, html: `<div class="lrow"><span class="micon lg">${LOAN_ICONS[k]}${linkMark(`m:${m.id}`)}</span><div class="acct-main"><div class="l1"><a class="alink" href="#/item/${m.id}">${esc(mName(m))}</a></div>
        <div class="l2 muted small">${loanKindSelect('data-loan-manual', m.id, k)} · entered by you</div></div><span class="num">${money(m.value, 'USD', false)}</span></div>` };
    }),
  ].sort((x, y) => y.bal - x.bal).map((r) => r.html);
  const total = connected.reduce((t, a) => t + (a.current_balance ?? 0), 0) + manual.reduce((t, m) => t + m.value, 0);
  return `<div class="side-head"><h2 class="side-title">Loans</h2>${rows.length ? `<span class="num">${money(total, 'USD', false)}</span>` : ''}</div>
    ${rows.join('') || '<p class="muted small" style="margin:0">No loans yet. Connect your lender with <strong>+ Connect</strong>, or use <strong>+ Add debt</strong> under Debts to enter one by hand.</p>'}`;
}

function wireCredit() {
  const el = document.getElementById('credit');
  if (!el) return;
  const rerender = () => { el.innerHTML = creditUsageHtml(); wireCredit(); };
  el.querySelectorAll<HTMLButtonElement>('[data-edit-limit]').forEach((x) => (x.onclick = () => {
    editingLimit = x.dataset.editLimit!; rerender();
    el.querySelector<HTMLInputElement>('.limit-form input')?.focus();
  }));
  el.querySelectorAll<HTMLButtonElement>('[data-clear-limit]').forEach((x) => (x.onclick = () => {
    editingLimit = ''; mutate(`/api/accounts/${encodeURIComponent(x.dataset.clearLimit!)}`, 'PATCH', { credit_limit: null }, 'Limit cleared.');
  }));
  el.querySelectorAll<HTMLFormElement>('.limit-form').forEach((f) => (f.onsubmit = (e) => {
    e.preventDefault();
    const v = Number(new FormData(f).get('limit'));
    editingLimit = '';
    mutate(`/api/accounts/${encodeURIComponent(f.dataset.acct!)}`, 'PATCH', { credit_limit: v }, 'Limit saved.');
  }));
}

// ---------- today ----------
function txnLine(t: Txn, accts: Map<string, Account>) {
  const inflow = t.amount < 0;
  const a = accts.get(t.account_id);
  return `<div class="dayline">${t.logo_url ? `<img class="lg" src="${esc(t.logo_url)}" alt="">` : '<span class="lg"></span>'}
    <span><span class="tl-name">${esc(t.merchant_name ?? t.name ?? '')}${t.pending ? ' <span class="pill">Pending</span>' : ''}</span><span class="tl-sub muted">${esc(titleCase(t.pfc_primary))}, ${esc(a ? aName(a) : '')}</span></span>
    <span class="num${inflow ? ' in' : ''}">${inflow ? '+' : ''}${money(Math.abs(t.amount))}</span></div>`;
}

// One compact list for today and yesterday, newest first, each row tagged with its day.
function recentHtml() {
  const accts = new Map(dash.accounts.map((a) => [a.account_id, a]));
  const today = todayIso();
  const yest = iso(new Date(Date.now() - 86_400_000));
  const recent = dash.transactions.filter((t) => t.date === today || t.date === yest)
    .sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount));
  // Category pills: one per category in the last 48 hours, with counts; click to filter.
  const counts = new Map<string, number>();
  for (const t of recent) counts.set(t.pfc_primary ?? '', (counts.get(t.pfc_primary ?? '') ?? 0) + 1);
  if (recentCat && !counts.has(recentCat)) recentCat = '';
  const pills = counts.size > 1 ? `<div class="rpills" role="group" aria-label="Filter by category">
      <button class="rpill${recentCat === '' ? ' on' : ''}" data-rcat="">All <span>${recent.length}</span></button>
      ${[...counts.entries()].sort((a, b) => b[1] - a[1]).map(([c, n]) => `<button class="rpill${recentCat === c ? ' on' : ''}" data-rcat="${esc(c)}">${esc(titleCase(c || null))} <span>${n}</span></button>`).join('')}
    </div>` : '';
  const list = recentCat ? recent.filter((t) => (t.pfc_primary ?? '') === recentCat) : recent;
  const shown = list.slice(0, 10);   // the 10 biggest
  const rows = shown.map((t) => {
    const inflow = t.amount < 0;
    const a = accts.get(t.account_id);
    return `<div class="rline">
      <span class="rname">${esc(privacy ? titleCase(t.pfc_primary) : t.merchant_name ?? t.name ?? '')}${t.pending ? ' <span class="pill">Pending</span>' : ''}</span>
      <span class="ramt num${inflow ? ' in' : ''}">${inflow ? '+' : ''}${money(Math.abs(t.amount))}</span>
      <span class="rsub muted">${t.date === today ? 'Today' : 'Yesterday'} · ${esc(a ? aName(a) : '')}</span>
    </div>`;
  }).join('');
  return `<h2 class="side-title">Last 48 hours</h2>${pills}
    ${rows || '<p class="muted small" style="margin:0">Nothing has posted in the last two days.</p>'}
`;
}
const isSpendingOrPending = (t: Txn) => !NOT_SPENDING.has(t.pfc_primary ?? '');

// ---------- bill calendar ----------
type BillDay = { paid: { t: Txn; s: Stream }[]; due: Stream[] };

const ym = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
const addMonths = (key: string, n: number) => {
  const [y, m] = key.split('-').map(Number);
  return ym(new Date(y, m - 1 + n, 1));
};
const todayIso = () => iso(new Date());

function billMap(): Map<string, BillDay> {
  const map = new Map<string, BillDay>();
  const get = (d: string) => map.get(d) ?? map.set(d, { paid: [], due: [] }).get(d)!;
  const byId = new Map(dash.transactions.map((t) => [t.transaction_id, t]));
  for (const s of streams) for (const id of s.txnIds) { const t = byId.get(id); if (t) get(t.date).paid.push({ t, s }); }
  const [fy, fm] = calMonth.split('-').map(Number);
  const [ty, tm] = addMonths(calMonth, 1).split('-').map(Number);
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  for (const p of project(streams, new Date(fy, fm - 1, 1), new Date(ty, tm, 0, 23))) {
    // Detected bills: only future dates are "expected"; past ones show as paid transactions.
    if (p.stream.customId == null && toDate(p.date) < tomorrow) continue;
    get(p.date).due.push(p.stream);
  }
  return map;
}

function monthCells(key: string) {
  const [y, m] = key.split('-').map(Number);
  const first = new Date(y, m - 1, 1);
  const days = new Date(y, m, 0).getDate();
  const cells: (string | null)[] = Array(first.getDay()).fill(null);
  for (let d = 1; d <= days; d++) cells.push(`${key}-${String(d).padStart(2, '0')}`);
  while (cells.length % 7) cells.push(null);
  return cells;
}

// $1,332 -> $1.3k so it fits a narrow day cell.
const chipAmt = (n: number) => { if (privacy) return '$••'; const v = Math.abs(n); return v >= 1000 ? `$${(v / 1000).toFixed(1).replace(/\.0$/, '')}k` : `$${Math.round(v)}`; };

const DOW = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];

function monthHtml(key: string, map: Map<string, BillDay>) {
  const today = todayIso();
  let paid = 0, due = 0;
  for (const [d, v] of map) if (d.startsWith(key)) {
    paid += v.paid.filter((x) => x.t.amount > 0).reduce((s, x) => s + x.t.amount, 0);
    due += v.due.filter((s) => s.amount > 0).reduce((s, x) => s + x.amount, 0);
  }
  const cells = monthCells(key).map((d) => {
    if (!d) return '<div class="bd blank" aria-hidden="true"></div>';
    const info = map.get(d);
    // Quiet cells: at most three small totals per day (bills paid, bills expected, money in).
    const paidOut = (info?.paid ?? []).filter((x) => x.t.amount > 0).reduce((t, x) => t + x.t.amount, 0);
    const dueOut = (info?.due ?? []).filter((x) => x.amount > 0).reduce((t, x) => t + x.amount, 0);
    const moneyIn = (info?.paid ?? []).filter((x) => x.t.amount < 0).reduce((t, x) => t - x.t.amount, 0)
      + (info?.due ?? []).filter((x) => x.amount < 0).reduce((t, x) => t - x.amount, 0);
    const names = [...(info?.paid ?? []).map((x) => x.s.label), ...(info?.due ?? []).map((x) => x.label)];
    const marks = [
      paidOut ? `<span class="dv out">−${chipAmt(paidOut)}</span>` : '',
      dueOut ? `<span class="dv due">~${chipAmt(dueOut)}</span>` : '',
      moneyIn ? `<span class="dv inc">+${chipAmt(moneyIn)}</span>` : '',
    ].join('');
    const aria = `${new Date(d + 'T12:00:00').toLocaleDateString('en-US', { month: 'long', day: 'numeric' })}: ${names.length ? names.join(', ') : 'nothing recurring'}`;
    return `<button class="bd${d === today ? ' today' : ''}${d === calDay ? ' selected' : ''}${d > today ? ' future' : ''}" data-day="${d}" aria-label="${esc(aria)}"${names.length ? ` title="${esc(names.join(', '))}"` : ''}>
      <span class="d">${Number(d.slice(8))}</span>${marks}</button>`;
  }).join('');
  const sum = [paid ? `${money(paid, 'USD', false)} paid` : '', due ? `~${money(due, 'USD', false)} expected` : ''].filter(Boolean).join(', ') || 'No bills';
  return `<div class="cal-month"><div class="cal-month-head"><h3>${monthLabel(key, true)}</h3><span class="muted small">${sum}</span></div>
    <div class="dow">${DOW.map((d) => `<span>${d}</span>`).join('')}</div><div class="grid">${cells}</div></div>`;
}

function renderCalendar() {
  const el = $('#calendar');
  const map = billMap();
  const isCur = calMonth === ym(new Date());
  el.innerHTML = `
    <div class="sheet-head">
      <h2>Bill calendar</h2>
      <div class="cal-nav">
        <button class="btn ghost icon" id="cal-prev" aria-label="Earlier months">‹</button>
        ${isCur ? '' : '<button class="btn small ghost" id="cal-today">This month</button>'}
        <button class="btn ghost icon" id="cal-next" aria-label="Later months">›</button>
      </div>
    </div>
    <div class="cal2">${[0, 1].map((n) => monthHtml(addMonths(calMonth, n), map)).join('')}</div>
    <div class="cal-legend">
      <span><span class="dv out">−$</span> bill paid</span>
      <span><span class="dv due">~$</span> bill expected</span>
      <span><span class="dv inc">+$</span> money in</span>
      <span>Hover or click a day for names</span>
    </div>
    <div class="daypanel" id="daypanel"></div>`;
  const go = (k: string) => { calMonth = k; renderCalendar(); };
  $('#cal-prev').onclick = () => go(addMonths(calMonth, -1));
  $('#cal-next').onclick = () => go(addMonths(calMonth, 1));
  const td = document.getElementById('cal-today');
  if (td) td.onclick = () => { calDay = ''; go(ym(new Date())); };
  el.querySelectorAll<HTMLButtonElement>('.bd[data-day]').forEach((x) => (x.onclick = () => { calDay = calDay === x.dataset.day ? '' : x.dataset.day!; renderCalendar(); }));
  // The detail panel only appears after you click a day; click it again to close.
  if (!calDay) { $('#daypanel').hidden = true; return; }
  $('#daypanel').hidden = false;
  const info = map.get(calDay);
  const title = new Date(calDay + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
  const lines = [
    ...(info?.paid ?? []).map(({ t, s }) => `<div class="dayline"><span class="lg"></span><span>${esc(s.label)} <span class="muted small">paid, ${s.cadence}</span></span>
      <span class="num${t.amount < 0 ? ' in' : ''}">${t.amount < 0 ? '+' : ''}${money(Math.abs(t.amount))}</span></div>`),
    ...(info?.due ?? []).map((s) => `<div class="dayline due"><span class="lg"></span><span>${esc(s.label)} <span class="muted small">expected, ${s.cadence}${s.customId != null ? ', added by you' : ''}</span></span>
      <span class="num${s.amount < 0 ? ' in' : ''}">${s.amount < 0 ? '+' : ''}~${money(Math.abs(s.amount))}</span></div>`),
  ];
  $('#daypanel').innerHTML = `<h3>${title}</h3>${lines.join('') || '<p class="muted small" style="margin:0">No recurring bills on this day.</p>'}`;
}

// ---------- recurring bills ----------
function nextDates() {
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  const horizon = new Date();
  horizon.setDate(horizon.getDate() + 400);
  const next = new Map<string, string>();
  for (const p of project(streams, tomorrow, horizon)) if (!next.has(p.stream.key)) next.set(p.stream.key, p.date);
  return next;
}

const howOften = (c: Cadence) =>
  ({ weekly: 'Weekly', biweekly: 'Every 2 weeks', semimonthly: 'Twice a month', monthly: 'Monthly', quarterly: 'Every 3 months', yearly: 'Yearly' })[c];

// Two separate sections: bills (money out) and income (money in), each with its own add form.
function renderRecurring(kind: 'bills' | 'income') {
  const el = $(`#${kind}`);
  const isIncome = kind === 'income';
  const next = nextDates();
  const fmt = (d?: string) => (d ? new Date(d + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : '—');
  const sort = recSort[kind];
  const sortVal = (x: Stream): string | number =>
    sort.key === 'name' ? x.label.toLowerCase()
    : sort.key === 'cadence' ? x.intervalDays
    : sort.key === 'amount' ? Math.abs(x.amount)
    : sort.key === 'next' ? next.get(x.key) ?? '9999'
    : x.customId != null ? 0 : x.count;
  const list = streams.filter((s) => (isIncome ? s.amount < 0 : s.amount > 0)).sort((a, b) => {
    const va = sortVal(a), vb = sortVal(b);
    return (typeof va === 'number' && typeof vb === 'number' ? va - vb : String(va).localeCompare(String(vb))) * sort.dir;
  });
  const th = (key: typeof sort.key, label: string, right = false) =>
    `<th class="${right ? 'r ' : ''}sortable${sort.key === key ? ' sorted' : ''}" aria-sort="${sort.key === key ? (sort.dir === 1 ? 'ascending' : 'descending') : 'none'}"><button class="sortbtn" data-sort="${key}">${label}<span class="sortarrow">${sort.key === key ? (sort.dir === 1 ? '▲' : '▼') : '↕'}</span></button></th>`;
  const perMonth = list.reduce((t, s) => t + Math.abs(s.amount) * (30.4 / s.intervalDays), 0);
  const dismissed = recurringCfg.dismissed.filter((d) => d.stream_key.endsWith(isIncome ? '|in' : '|out'));
  const byId = new Map(all.transactions.map((t) => [t.transaction_id, t]));
  const acctName = new Map(all.accounts.map((a) => [a.account_id, `${aName(a)} ${aMask(a)}`.trim()]));
  const history = (s: Stream) => {
    const txns = s.txnIds.map((id) => byId.get(id)).filter((t): t is Txn => !!t).sort((a, b) => b.date.localeCompare(a.date));
    if (!txns.length) return `<p class="muted small" style="margin:0">You added this one, so there’s no payment history from your bank.</p>`;
    return `<table class="hist"><thead><tr><th>Date</th><th>As your bank describes it</th><th>Category</th><th>Paid from</th><th class="r">Amount</th></tr></thead><tbody>
      ${txns.map((t) => `<tr><td class="num">${new Date(t.date + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}</td>
        <td>${esc(t.name ?? '')}${t.merchant_name && t.merchant_name !== t.name ? ` <span class="muted small">(${esc(t.merchant_name)})</span>` : ''}</td>
        <td class="muted small">${esc(titleCase(t.pfc_detailed?.replace(`${t.pfc_primary}_`, '') ?? t.pfc_primary))}</td>
        <td class="muted small">${esc(acctName.get(t.account_id) ?? '')}</td>
        <td class="r num${t.amount < 0 ? ' in' : ''}">${t.amount < 0 ? '+' : ''}${money(Math.abs(t.amount))}</td></tr>`).join('')}
      </tbody></table>`;
  };
  const row = (s: Stream) => `<tr class="rec-row${openStream === s.key ? ' open' : ''}">
    <td><button class="textbtn rec-toggle" data-open-stream="${esc(s.key)}" aria-expanded="${openStream === s.key}">${esc(s.label)}</button></td>
    <td>${howOften(s.cadence)}</td>
    <td class="r num${isIncome ? ' in' : ''}">${isIncome ? '+' : ''}${money(Math.abs(s.amount))}${s.amountVaries ? '<span class="avg" title="The amount changes month to month; this is the typical amount">avg</span>' : ''}</td>
    <td class="r">${fmt(next.get(s.key))}</td>
    <td class="muted small">${s.customId != null ? 'Added by you' : `Found in history, ${s.count}×`}</td>
    <td class="r"><button class="btn small ghost quiet" data-rm-stream="${esc(s.key)}" data-label="${esc(s.label)}" aria-label="Remove ${esc(s.label)}">Remove</button></td></tr>
    ${openStream === s.key ? `<tr class="rec-detail"><td colspan="6">${history(s)}</td></tr>` : ''}`;
  el.innerHTML = `
    <div class="rec-head ${kind}">
      <div><h2>${isIncome ? 'Recurring income' : 'Recurring bills'}</h2>
        <span class="muted small">${isIncome ? 'Paychecks, rent and other regular deposits' : 'Subscriptions, utilities, loans and other regular charges'}. Click a name to see every payment.</span></div>
      <div class="rec-total"><span class="num${isIncome ? ' in' : ''}">${isIncome ? '+' : ''}${money(perMonth, 'USD', false)}</span><span class="muted small">a month</span></div>
    </div>
    <div class="table-wrap"><table class="rec-table">
      <thead><tr>${th('name', isIncome ? 'From' : 'Bill')}${th('cadence', 'How often')}${th('amount', 'Amount', true)}${th('next', 'Next', true)}${th('source', 'Source')}<th></th></tr></thead>
      <tbody>${list.map(row).join('') || `<tr><td colspan="6" class="muted">${isIncome ? 'No regular deposits found yet. Paychecks and rent show up after a couple of months of history, or add one below.' : 'No recurring bills found yet. Add one below.'}</td></tr>`}</tbody>
    </table></div>
    <details class="add-wrap"${addOpen[kind] ? ' open' : ''}>
    <summary class="btn small ghost">+ ${isIncome ? 'Add income' : 'Add a bill'}</summary>
    <form class="add-bill" autocomplete="off">
      <input name="label" placeholder="${isIncome ? 'From, e.g. Paycheck or Rent' : 'Bill name, e.g. Netflix'}" aria-label="Name" required maxlength="80" />
      <input name="amount" type="number" step="0.01" min="0.01" placeholder="Amount" aria-label="Amount" required />
      <select name="cadence" aria-label="How often">
        <option value="monthly">Monthly</option><option value="weekly">Weekly</option><option value="biweekly">Every 2 weeks</option>
        <option value="semimonthly">Twice a month</option><option value="quarterly">Every 3 months</option><option value="yearly">Yearly</option>
      </select>
      <input name="anchor_date" type="date" aria-label="Next date" required value="${todayIso()}" />
      <button class="btn primary small" type="submit">${isIncome ? 'Add income' : 'Add bill'}</button>
    </form></details>
    ${dismissed.length ? `<details class="removed"><summary class="muted small">Removed (${dismissed.length}): put any back</summary>
      ${dismissed.map((d) => `<div class="removed-row"><span>${esc(d.label || d.stream_key)}</span><button class="btn small ghost" data-restore="${esc(d.stream_key)}">Put back</button></div>`).join('')}</details>` : ''}
    ${isIncome ? '' : '<p class="muted small" style="margin:10px 0 0">Found in history = an estimate from the same merchant, a similar amount and regular timing. Remove anything that isn’t really recurring.</p>'}`;

  el.querySelectorAll<HTMLButtonElement>('[data-sort]').forEach((x) => (x.onclick = () => {
    const k = x.dataset.sort as typeof sort.key;
    // Same column flips direction; a new column starts high-to-low for numbers, A-Z for names.
    recSort[kind] = sort.key === k ? { key: k, dir: (sort.dir * -1) as 1 | -1 } : { key: k, dir: k === 'name' || k === 'next' ? 1 : -1 };
    renderRecurring(kind);
  }));
  el.querySelectorAll<HTMLButtonElement>('[data-open-stream]').forEach((x) => (x.onclick = () => {
    openStream = openStream === x.dataset.openStream ? '' : x.dataset.openStream!;
    renderRecurring('bills'); renderRecurring('income');
  }));
  el.querySelectorAll<HTMLButtonElement>('[data-rm-stream]').forEach((x) => (x.onclick = () => {
    const key = x.dataset.rmStream!;
    if (key.startsWith('custom:')) {
      if (!confirm(`Delete ${x.dataset.label}? You added this one yourself, so it can't be put back (you can add it again).`)) return;
      mutate(`/api/recurring/custom/${key.slice(7)}`, 'DELETE', undefined, `Deleted ${x.dataset.label}.`);
    } else mutate('/api/recurring/dismissed', 'POST', { stream_key: key, label: x.dataset.label }, `Removed ${x.dataset.label}.`);
  }));
  $<HTMLDetailsElement>('.add-wrap', el).ontoggle = (e) => { addOpen[kind] = (e.target as HTMLDetailsElement).open; };
  el.querySelectorAll<HTMLButtonElement>('[data-restore]').forEach((x) => (x.onclick = () => mutate('/api/recurring/dismissed', 'DELETE', { stream_key: x.dataset.restore })));
  $<HTMLFormElement>('form', el).onsubmit = (e) => {
    e.preventDefault();
    const f = new FormData(e.target as HTMLFormElement);
    const amt = Number(f.get('amount'));
    mutate('/api/recurring/custom', 'POST', {
      label: String(f.get('label')), amount: isIncome ? -amt : amt,
      cadence: String(f.get('cadence')), anchor_date: String(f.get('anchor_date')),
    }, `Added ${f.get('label')}.`);
  };
}

// ---------- spending charts ----------
function monthlySpending() {
  const by = new Map<string, number>();
  for (const t of dash.transactions) if (isSpending(t)) by.set(monthKey(t.date), (by.get(monthKey(t.date)) ?? 0) + t.amount);
  const out: { key: string; total: number }[] = [];
  const cur = ym(new Date());
  for (let i = 11; i >= 0; i--) {
    const key = addMonths(cur, -i);
    out.push({ key, total: Math.max(0, by.get(key) ?? 0) });
  }
  const firstTx = dash.transactions.length ? monthKey(dash.transactions[dash.transactions.length - 1].date) : cur;
  return out.filter((m) => m.key >= firstTx);
}

function renderMonthly() {
  const el = $('#monthly');
  const data = monthlySpending();
  if (!selectedMonth || !data.some((d) => d.key === selectedMonth)) selectedMonth = data[data.length - 1].key;
  const W = 640, H = 400, padL = 46, padB = 22, padT = 10;
  const max = Math.max(1, ...data.map((d) => d.total));
  const step = niceStep(max);
  const top = Math.ceil(max / step) * step;
  const bw = (W - padL) / Math.max(data.length, 6);
  const y = (v: number) => padT + (H - padT - padB) * (1 - v / top);
  let grid = '';
  for (let v = 0; v <= top + 0.001; v += step) grid += `<line class="gridline" x1="${padL}" x2="${W}" y1="${y(v)}" y2="${y(v)}"/><text x="${padL - 6}" y="${y(v) + 4}" text-anchor="end">${compact(v)}</text>`;
  const bars = data.map((d, i) => {
    const w = Math.min(bw * 0.62, 44);
    const x = padL + i * bw + (bw - w) / 2;
    const h = Math.max(0, y(0) - y(d.total));
    const r = Math.min(4, w / 2, h);
    const path = h <= 0 ? '' : `M${x},${y(0)} V${y(0) - h + r} Q${x},${y(0) - h} ${x + r},${y(0) - h} H${x + w - r} Q${x + w},${y(0) - h} ${x + w},${y(0) - h + r} V${y(0)} Z`;
    return `<g><rect class="bar-hit" x="${padL + i * bw}" y="${padT}" width="${bw}" height="${H - padT - padB}" data-i="${i}" tabindex="0" role="button" aria-label="${monthLabel(d.key, true)}: ${money(d.total)}"/>
      <path class="bar${d.key === selectedMonth ? '' : ' dim'}" d="${path}"/>
      <text x="${padL + i * bw + bw / 2}" y="${H - 6}" text-anchor="middle">${monthLabel(d.key)}</text></g>`;
  });
  el.innerHTML = `<div class="sheet-head"><h2>Spending by month</h2><span class="muted small">Pick a month to see where it went</span></div>
    <svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="Spending per month">${grid}${bars.join('')}</svg>`;
  el.querySelectorAll<SVGRectElement>('.bar-hit').forEach((r) => {
    const d = data[Number(r.dataset.i)];
    const html = `<strong>${monthLabel(d.key, true)}</strong><br>${money(d.total)}`;
    r.addEventListener('mousemove', (e) => showTip(e, html));
    r.addEventListener('focus', (e) => showTip(e, html));
    r.addEventListener('mouseleave', hideTip);
    r.addEventListener('blur', hideTip);
    const pick = () => { selectedMonth = d.key; openCat = null; hideTip(); renderMonthly(); renderCategories(); };
    r.addEventListener('click', pick);
    r.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } });
  });
}

function niceStep(max: number) {
  const raw = max / 4;
  const p = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 2.5, 5, 10].map((m) => m * p).find((s) => s >= raw) ?? p * 10;
}

function renderCategories() {
  const el = $('#categories');
  const by = new Map<string, number>();
  const txByCat = new Map<string, Txn[]>();
  for (const t of dash.transactions) if (isSpending(t) && monthKey(t.date) === selectedMonth) {
    const k = t.pfc_primary ?? '';
    by.set(k, (by.get(k) ?? 0) + t.amount);
    (txByCat.get(k) ?? txByCat.set(k, []).get(k)!).push(t);
  }
  const rows = [...by.entries()].filter(([, v]) => v > 0.005).sort((a, b) => b[1] - a[1]);
  const total = rows.reduce((s, [, v]) => s + v, 0);
  const max = rows[0]?.[1] ?? 1;
  if (openCat && !by.has(openCat)) openCat = null;
  const accts = new Map(dash.accounts.map((a) => [a.account_id, a]));
  // Click a category to see its charges for the month, biggest first (like the recurring dropdowns).
  const detail = (k: string) => {
    const list = (txByCat.get(k) ?? []).sort((a, b) => b.amount - a.amount);
    return `<div class="cat-detail">${list.map((t) => {
      const a = accts.get(t.account_id);
      return `<div class="cd-row"><span class="num muted">${new Date(t.date + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}</span>
        <span class="cd-name">${esc(privacy ? titleCase(t.pfc_detailed?.replace(`${t.pfc_primary}_`, '') ?? null) : t.merchant_name ?? t.name ?? '')}<span class="muted small"> · ${esc(a ? aName(a) : '')}</span></span>
        <span class="num${t.amount < 0 ? ' in' : ''}">${t.amount < 0 ? '+' : ''}${money(Math.abs(t.amount))}</span></div>`;
    }).join('')}</div>`;
  };
  el.innerHTML = `<div class="sheet-head"><h2>Where it went</h2><span class="muted small">${monthLabel(selectedMonth, true)} · click a category</span></div>
    ${rows.length ? rows.map(([k, v]) => `<button class="cat-row cat-btn${openCat === k ? ' open' : ''}" data-cat="${esc(k)}" aria-expanded="${openCat === k}">
        <span class="cat-name">${esc(titleCase(k))}</span>
        <div><div class="cat-fill" style="width:${(v / max) * 100}%"></div></div>
        <span class="amt num">${money(v, 'USD', false)}</span></button>${openCat === k ? detail(k) : ''}`).join('')
      : '<p class="muted">No spending recorded this month yet.</p>'}
    ${rows.length ? `<div class="cat-row cat-total"><strong>Total</strong><span></span><strong class="amt num">${money(total, 'USD', false)}</strong></div>` : ''}`;
  el.querySelectorAll<HTMLButtonElement>('.cat-btn').forEach((r) => {
    const k = r.dataset.cat!;
    const v = by.get(k) ?? 0;
    const html = `<strong>${esc(titleCase(k))}</strong><br>${money(v)}, ${Math.round((v / total) * 100)}% of ${monthLabel(selectedMonth)}`;
    r.addEventListener('mousemove', (e) => showTip(e, html));
    r.addEventListener('mouseleave', hideTip);
    r.addEventListener('click', () => { hideTip(); openCat = openCat === k ? null : k; renderCategories(); });
  });
}

// ---------- cards, holdings ----------
// Investments: one row per holding with a value (zero-value leftovers are hidden), sortable columns.
const holdSort: { key: 'ticker' | 'name' | 'cls' | 'account' | 'quantity' | 'price' | 'value' | 'gain'; dir: 1 | -1 } = { key: 'value', dir: -1 };
let holdPill = 'all';
function renderHoldings() {
  const el = document.getElementById('holdings');
  if (!el) return;
  const accts = new Map(dash.accounts.map((a) => [a.account_id, a]));
  const gainOf = (h: Holding) => (h.value != null && h.cost_basis != null ? h.value - h.cost_basis : null);
  const val = (h: Holding): string | number | null =>
    holdSort.key === 'ticker' ? (h.ticker ?? '').toLowerCase() : holdSort.key === 'name' ? (h.name ?? '').toLowerCase()
    : holdSort.key === 'cls' ? ASSET_CLASS_ORDER.indexOf(classOf(h))
    : holdSort.key === 'account' ? (accts.get(h.account_id)?.name ?? '').toLowerCase()
    : holdSort.key === 'gain' ? gainOf(h) : (h[holdSort.key] as number | null);
  // Filter pills: an asset class, or single stocks vs ETFs and funds.
  // On an account's page (data-acct) only that account's holdings.
  const onlyAcct = el.dataset.acct;
  const allHs = dash.holdings.filter((h) => Math.abs(h.value ?? 0) >= 0.005 && (!onlyAcct || h.account_id === onlyAcct));
  const pillTest: Record<string, (h: Holding) => boolean> = {
    all: () => true,
    single: (h) => h.type === 'equity',
    funds: (h) => h.type === 'etf' || h.type === 'mutual fund',
    ...Object.fromEntries(ASSET_CLASS_ORDER.map((c) => [c, (h: Holding) => classOf(h) === c])),
  };
  const pills: [string, string][] = [['all', 'All'], ...ASSET_CLASS_ORDER.map((c) => [c, ASSET_CLASS_LABEL[c]] as [string, string]), ['single', 'Single stocks'], ['funds', 'ETFs & funds']];
  const shown = pills.filter(([k]) => k === 'all' || allHs.some(pillTest[k]));
  if (!shown.some(([k]) => k === holdPill)) holdPill = 'all';
  const list = allHs.filter(pillTest[holdPill]).sort((x, y) => {
    const a = val(x), b = val(y);
    if (a == null) return 1; if (b == null) return -1;
    return (typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b))) * holdSort.dir;
  });
  const total = list.reduce((t, h) => t + (h.value ?? 0), 0);
  const th = (key: typeof holdSort.key, label: string, right = false) =>
    `<th class="${right ? 'r ' : ''}sortable${holdSort.key === key ? ' sorted' : ''}" aria-sort="${holdSort.key === key ? (holdSort.dir === 1 ? 'ascending' : 'descending') : 'none'}"><button class="sortbtn" data-hsort="${key}">${label}<span class="sortarrow">${holdSort.key === key ? (holdSort.dir === 1 ? '▲' : '▼') : '↕'}</span></button></th>`;
  const rows = list.map((h) => {
    const g = gainOf(h);
    const a = accts.get(h.account_id);
    return `<tr><td class="sym">${h.ticker ? `<a class="alink" href="#/holding/${encodeURIComponent(h.ticker)}">${esc(h.ticker)}</a>` : '—'}</td><td class="hname">${esc(h.name ?? '')}</td>
      <td class="nowrap">${classSelect(h)}</td>
      <td class="muted small">${a ? `<a class="alink" href="#/account/${encodeURIComponent(a.account_id)}">${esc(aName(a))}</a>` : ''}</td>
      <td class="r num">${h.quantity != null ? h.quantity.toLocaleString('en-US', { maximumFractionDigits: 4 }) : '—'}</td>
      <td class="r num">${money(h.price)}</td><td class="r num">${money(h.value)}</td>
      <td class="r num${g == null ? '' : g >= 0 ? ' in' : ' down'}">${g == null ? '—' : `${g >= 0 ? '+' : '−'}${money(Math.abs(g))}`}</td></tr>`;
  });
  const pillHtml = (k: string, l: string) => { const n = allHs.filter(pillTest[k]).length; return `<button class="rchip${k === holdPill ? ' on' : ''}" data-hpill="${k}" aria-pressed="${k === holdPill}">${l} <span class="pill-n">${n}</span></button>`; };
  el.innerHTML = `<div class="sheet-head"><h2>Investments</h2><span class="muted small num">${list.length} holdings · ${money(total, 'USD', false)}</span></div>
    <div class="hold-pills">${shown.filter(([k]) => k !== 'single' && k !== 'funds').map(([k, l]) => pillHtml(k, l)).join('')}${shown.some(([k]) => k === 'single' || k === 'funds') ? `<span class="pill-sep" aria-hidden="true"></span>${shown.filter(([k]) => k === 'single' || k === 'funds').map(([k, l]) => pillHtml(k, l)).join('')}` : ''}</div>
    <div class="table-wrap"><table class="hold-table">
    <thead><tr>${th('ticker', 'Symbol')}${th('name', 'Name')}${th('cls', 'Type')}${th('account', 'Account')}${th('quantity', 'Shares', true)}${th('price', 'Price', true)}${th('value', 'Value', true)}${th('gain', 'Gain or loss', true)}</tr></thead>
    <tbody>${rows.join('')}</tbody></table></div>`;
  el.querySelectorAll<HTMLButtonElement>('[data-hpill]').forEach((b) => (b.onclick = () => { holdPill = b.dataset.hpill!; renderHoldings(); }));
  el.querySelectorAll<HTMLButtonElement>('[data-hsort]').forEach((b) => (b.onclick = () => {
    const k = b.dataset.hsort as typeof holdSort.key;
    if (holdSort.key === k) holdSort.dir = (holdSort.dir * -1) as 1 | -1;
    else { holdSort.key = k; holdSort.dir = ['ticker', 'name', 'account', 'cls'].includes(k) ? 1 : -1; }
    renderHoldings();
  }));
  el.querySelectorAll<HTMLSelectElement>('.clssel').forEach((x) => (x.onchange = () => {
    const t = x.dataset.ticker!;
    const back = guessClass({ ticker: t, type: dash.holdings.find((h) => h.ticker === t)?.type ?? null } as Holding) === x.value;
    mutate('/api/asset-class', 'POST', { ticker: t, class: back ? null : x.value }, `${t} counted as ${ASSET_CLASS_LABEL[x.value as AssetClass]}.`);
  }));
}

// ---------- holding page (#/holding/<ticker>): your positions + TradingView chart ----------
let tvLoaded = false;
function renderHoldingPage(ticker: string) {
  const main = $('#main');
  const accts = new Map(dash.accounts.map((a) => [a.account_id, a]));
  const rows = dash.holdings.filter((h) => h.ticker === ticker && Math.abs(h.value ?? 0) >= 0.005);
  const name = rows[0]?.name ?? '';
  const qty = rows.reduce((t, h) => t + (h.quantity ?? 0), 0);
  const value = rows.reduce((t, h) => t + (h.value ?? 0), 0);
  const cost = rows.every((h) => h.cost_basis != null) ? rows.reduce((t, h) => t + (h.cost_basis ?? 0), 0) : null;
  const gain = cost != null ? value - cost : null;
  // Cash lines and money-market funds have no meaningful chart.
  const chartable = !/^CUR:|^(SPAXX|FDRXX|SWVXX|VMFXX|SPRXX|FZFXX)$/i.test(ticker) && rows.every((h) => h.type !== 'cash');
  const tile = (l: string, v: string, cls = '') => `<div class="tile2"><div class="t2-l">${l}</div><div class="t2-v num ${cls}">${v}</div></div>`;
  main.innerHTML = `<div class="crumbs"><a href="#/">← Dashboard</a></div>
    <section class="sheet acct-hero">
      <div class="hero-l"><span class="micon lg sym-badge">${esc(ticker.slice(0, 4))}</span><div><h1>${esc(ticker)}</h1><div class="muted">${esc(name)}</div></div></div>
      <div class="hero-r"><div class="big num">${money(value)}</div><div class="muted small">your value${rows.length > 1 ? ` across ${rows.length} accounts` : ''}</div></div>
    </section>
    <div class="tiles2 hold-tiles">
      ${tile('Shares', privacy ? '•••' : fmtQty(qty))}
      ${tile('Price', money(rows[0]?.price ?? null))}
      ${tile('Cost basis', cost != null ? money(cost) : '—')}
      ${tile('Gain or loss', gain == null ? '—' : `${gain >= 0 ? '+' : '−'}${money(Math.abs(gain))}${cost ? ` (${gain >= 0 ? '+' : '−'}${Math.abs((gain / cost) * 100).toFixed(1)}%)` : ''}`, gain == null ? '' : gain >= 0 ? 'in' : 'down')}
    </div>
    ${chartable ? `<section class="sheet tv-sheet"><tv-advanced-chart symbol="${esc(ticker)}" timezone="America/New_York" studies='["STD;VWAP"]' allow-symbol-change></tv-advanced-chart>
      <p class="muted small" style="margin:8px 0 0">Chart by TradingView. It loads from TradingView and only receives the ticker symbol.</p></section>` : ''}
    <section class="sheet"><h2 style="margin-bottom:10px">Your positions</h2><div class="table-wrap"><table>
      <thead><tr><th>Account</th><th class="r">Shares</th><th class="r">Value</th><th class="r">Cost basis</th><th class="r">Gain or loss</th></tr></thead>
      <tbody>${rows.map((h) => {
        const a = accts.get(h.account_id);
        const g = h.value != null && h.cost_basis != null ? h.value - h.cost_basis : null;
        return `<tr><td>${a ? `<a class="alink" href="#/account/${encodeURIComponent(a.account_id)}">${esc(aName(a))}</a> <span class="muted small">${esc(itemById().get(a.item_id)?.institution_name ?? '')}</span>` : ''}</td>
          <td class="r num">${privacy ? '•••' : fmtQty(h.quantity)}</td><td class="r num">${money(h.value)}</td><td class="r num">${money(h.cost_basis)}</td>
          <td class="r num${g == null ? '' : g >= 0 ? ' in' : ' down'}">${g == null ? '—' : `${g >= 0 ? '+' : '−'}${money(Math.abs(g))}`}</td></tr>`;
      }).join('') || '<tr><td colspan="5" class="muted">You don’t hold this right now.</td></tr>'}</tbody></table></div></section>`;
  if (chartable && !tvLoaded) {
    tvLoaded = true;
    const sc = document.createElement('script');
    sc.type = 'module';
    sc.src = 'https://widgets.tradingview-widget.com/w/en/tv-advanced-chart.js';
    document.head.appendChild(sc);
  }
}

// ---------- category picker (applies to every transaction from that merchant) ----------
const CATEGORIES = ['FOOD_AND_DRINK', 'GENERAL_MERCHANDISE', 'GENERAL_SERVICES', 'ENTERTAINMENT', 'TRANSPORTATION', 'TRAVEL',
  'RENT_AND_UTILITIES', 'HOME_IMPROVEMENT', 'PERSONAL_CARE', 'MEDICAL', 'GOVERNMENT_AND_NON_PROFIT', 'BANK_FEES',
  'INCOME', 'TRANSFER_IN', 'TRANSFER_OUT', 'LOAN_PAYMENTS', 'OTHER'];
function catSelect(t: Txn) {
  const cur = t.pfc_primary ?? 'OTHER';
  if (!t.merchant_key) return `<span class="pill">${esc(titleCase(cur))}</span>`;
  return `<select class="catsel${cur === 'OTHER' ? ' other' : ''}" data-mkey="${esc(t.merchant_key)}" data-mname="${esc(t.merchant_name ?? t.name ?? '')}" aria-label="Category for ${esc(t.merchant_name ?? t.name ?? '')}" title="Changes every transaction from this merchant">
    ${CATEGORIES.map((c) => `<option value="${c}"${c === cur ? ' selected' : ''}>${esc(titleCase(c))}</option>`).join('')}</select>`;
}
function wireCatSelects(root: ParentNode) {
  root.querySelectorAll<HTMLSelectElement>('.catsel').forEach((x) => (x.onchange = () =>
    mutate('/api/categories', 'POST', { items: [{ key: x.dataset.mkey, category: x.value }], source: 'user' },
      `All ${x.dataset.mname} transactions are now ${titleCase(x.value)}.`)));
}

// ---------- transactions ----------
function renderTxns(onlyAcct = '') {
  const el = $('#txns');
  const base = onlyAcct ? dash.transactions.filter((t) => t.account_id === onlyAcct) : dash.transactions;
  const accts = new Map(dash.accounts.map((a) => [a.account_id, a]));
  const items = itemById();
  const months = [...new Set(base.map((t) => monthKey(t.date)))].sort().reverse();
  if (txMonth !== 'all' && !months.includes(txMonth)) txMonth = months[0] ?? 'all';
  const cats = [...new Set(base.map((t) => t.pfc_primary ?? ''))].sort();
  el.innerHTML = `<div class="sheet-head"><h2>Transactions</h2>
      <div class="exports"${onlyAcct ? ' hidden' : ''}><a class="btn small ghost" href="/api/export/transactions.csv" download>Export transactions (CSV)</a>
      <a class="btn small ghost" href="/api/export/accounts.csv" download>Export accounts (CSV)</a></div></div>
    <div class="months" role="tablist" aria-label="Month">
      ${months.map((m) => `<button role="tab" class="mchip${m === txMonth ? ' on' : ''}" aria-selected="${m === txMonth}" data-m="${m}">${new Date(m + '-15T12:00:00').toLocaleDateString('en-US', { month: 'short', year: '2-digit' })}</button>`).join('')}
      <button role="tab" class="mchip${txMonth === 'all' ? ' on' : ''}" aria-selected="${txMonth === 'all'}" data-m="all">All</button>
    </div>
    <div class="tools">
      <input id="tx-q" type="search" placeholder="Search merchants" aria-label="Search transactions" />
      <select id="tx-acct" aria-label="Account"${onlyAcct ? ' hidden' : ''}><option value="">All accounts</option>${dash.accounts.filter((a) => a.type !== 'investment').map((a) => `<option value="${esc(a.account_id)}">${esc(aName(a))} ${esc(aMask(a))}</option>`).join('')}</select>
      <select id="tx-cat" aria-label="Category"><option value="">All categories</option>${cats.map((c) => `<option value="${esc(c)}">${esc(titleCase(c || null))}</option>`).join('')}</select>
      <span class="muted small num" id="tx-sum"></span>
    </div>
    <div class="table-wrap"><table class="tx-table"><thead><tr><th>Date</th><th>Merchant</th><th>Category</th><th>Account</th><th class="r">Amount</th></tr></thead><tbody id="tx-body"></tbody></table></div>
    <div class="more" id="tx-more"></div>`;
  el.querySelectorAll<HTMLButtonElement>('.mchip').forEach((x) => (x.onclick = () => { txMonth = x.dataset.m!; txnLimit = 100; renderTxns(onlyAcct); }));
  const draw = () => {
    const q = $<HTMLInputElement>('#tx-q').value.trim().toLowerCase();
    const acct = $<HTMLSelectElement>('#tx-acct').value;
    const cat = $<HTMLSelectElement>('#tx-cat').value;
    const list = base.filter(
      (t) => (txMonth === 'all' || monthKey(t.date) === txMonth) && (!acct || t.account_id === acct) && (!cat || (t.pfc_primary ?? '') === cat) &&
        (!q || `${t.merchant_name ?? ''} ${t.name ?? ''}`.toLowerCase().includes(q)),
    );
    const out = list.filter((t) => t.amount > 0).reduce((s, t) => s + t.amount, 0);
    const inn = list.filter((t) => t.amount < 0).reduce((s, t) => s - t.amount, 0);
    $('#tx-sum').textContent = `${list.length} transactions: ${money(out, 'USD', false)} out, ${money(inn, 'USD', false)} in`;
    $('#tx-body').innerHTML = list.slice(0, txnLimit).map((t) => {
      const a = accts.get(t.account_id);
      const inflow = t.amount < 0; // Plaid: negative = money in
      return `<tr>
        <td class="num" style="white-space:nowrap">${esc(new Date(t.date + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' }))}</td>
        <td><div class="merchant">${t.logo_url ? `<img src="${esc(t.logo_url)}" alt="" loading="lazy">` : ''}<span>${esc(t.merchant_name ?? t.name ?? '')}</span>${t.pending ? '<span class="pill">Pending</span>' : ''}</div></td>
        <td>${catSelect(t)}</td>
        <td><div class="merchant small">${badge(a ? items.get(a.item_id) : undefined)}<span class="muted">${esc(a ? `${aName(a)} ${aMask(a)}` : '')}</span></div></td>
        <td class="r num${inflow ? ' in' : ''}">${inflow ? '+' : ''}${money(Math.abs(t.amount), t.currency ?? 'USD')}</td></tr>`;
    }).join('') || '<tr><td colspan="5" class="muted">No transactions match.</td></tr>';
    $('#tx-more').innerHTML = list.length > txnLimit ? `<button class="btn ghost small" id="tx-more-btn">Show ${Math.min(200, list.length - txnLimit)} more</button>` : '';
    wireCatSelects($('#tx-body'));
    const more = document.getElementById('tx-more-btn');
    if (more) more.onclick = () => { txnLimit += 200; draw(); };
  };
  ['#tx-q', '#tx-acct', '#tx-cat'].forEach((s) => $(s).addEventListener('input', () => { txnLimit = 100; draw(); }));
  draw();
}

// ---------- connected banks ----------
function syncLine(i: Item, importing: boolean | '' | null) {
  const p = liveProgress?.state[i.item_id];
  if (p?.status === 'waiting') return '<span class="sp-wait">Waiting…</span>';
  if (p?.status === 'syncing') return '<span class="sp-run">Syncing…</span>';
  if (p?.status === 'error') return `<span class="sp-err">⚠ Didn’t update${p.error ? ` (${esc(p.error)})` : ''}</span>`;
  if (p?.status === 'ok') return `<span class="sp-ok">✓ Updated${p.added ? ` · ${p.added} new` : ''}</span>`;
  return i.error_code ? 'needs you to sign in again' : importing ? 'importing history' : `synced ${ago(i.last_synced_at)}`;
}

// Connected banks live in the top bar: small logos that open a menu with status and actions.
function bankMenuHtml() {
  const counts = new Map<string, number>();
  for (const a of all.accounts) counts.set(a.item_id, (counts.get(a.item_id) ?? 0) + 1);
  const broken = st.items.some((i) => i.error_code);
  return `<details class="bankmenu">
    <summary aria-label="Connected banks (${st.items.length})"><span class="bm-icon" aria-hidden="true"><svg class="ico" viewBox="0 0 24 24"><path d="M3 10 12 4l9 6M5 10v8M9.5 10v8M14.5 10v8M19 10v8M3 20h18"/></svg><b>${st.items.length}</b></span>${st.items.length > 3 ? `<span class="bm-more">+${st.items.length - 3}</span>` : ''}${st.items.map((i) => `<span class="bm-badge${i.error_code ? ' err' : ''}${liveProgress?.running ? ` sync-${liveProgress.state[i.item_id]?.status ?? 'ok'}` : liveProgress?.state[i.item_id]?.status === 'error' ? ' sync-error' : ''}">${badge(i)}</span>`).join('')}${broken ? '<span class="bm-dot" aria-hidden="true"></span>' : ''}</summary>
    <div class="bm-panel">
      <h3>Connected banks</h3>
      ${st.items.map((i) => {
        const name = i.institution_name ?? 'Bank';
        const importing = i.tx_status && i.tx_status !== 'HISTORICAL_UPDATE_COMPLETE';
        const notes = i.product_notes ? Object.keys(JSON.parse(i.product_notes)) : [];
        return `<div class="bankrow${i.error_code ? ' err' : ''}">
          ${badge(i, 'md')}
          <div class="acct-main"><div class="l1"><strong>${esc(name)}</strong></div>
            <div class="l2 muted small">${counts.get(i.item_id) ?? 0} accounts · ${syncLine(i, importing)}${notes.length ? ` · ${esc(notes.join(', '))} unavailable` : ''}</div></div>
          ${i.error_code ? `<button class="btn small primary" data-reconnect="${esc(i.item_id)}">Reconnect</button>` : ''}
          <button class="btn small ghost quiet" data-remove="${esc(i.item_id)}" data-name="${esc(name)}">Disconnect</button>
        </div>`;
      }).join('')}
      <p class="muted small" style="margin:10px 0 0">Disconnecting stops Plaid access for that bank and removes its accounts and transactions from Projector.</p>
    </div>
  </details>`;
}

// ---------- boot ----------
async function boot() {
  $('#add-bank-btn').onclick = openLink;
  $('#refresh-btn').onclick = () => sync();
  mountThemeMenu($('#theme-menu'), () => render());
  window.addEventListener('hashchange', () => { txMonth = 'all'; txnLimit = 100; editingName = false; editingDetails = false; editingValue = false; render(); window.scrollTo(0, 0); });
  const pb = $<HTMLButtonElement>('#privacy-btn');
  const showPrivacy = () => {
    pb.setAttribute('aria-pressed', String(privacy));
    pb.title = privacy ? 'Show amounts' : 'Hide amounts (privacy mode)';
    pb.classList.toggle('on', privacy);
  };
  showPrivacy();
  pb.onclick = () => {
    privacy = !privacy;
    localStorage.setItem('projector_privacy', privacy ? '1' : '0');
    showPrivacy();
    hideTip();
    render();
  };
  await refreshAll();
  if (!st.configured) return;

  // OAuth return: resume the same Link session with the persisted token and the full URL.
  if (location.pathname === '/oauth-return' && location.search.includes('oauth_state_id')) {
    const token = localStorage.getItem('projector_link_token');
    if (token) {
      linkHandler = createHandler(token, location.href, true);
      return;
    }
  }
  await initLink(); // pre-initialize Link so it opens instantly
}

boot().catch((e) => {
  $('#main').innerHTML = `<div class="sheet"><h2>Something went wrong</h2><p class="muted">${esc(e.message)}</p></div>`;
});
