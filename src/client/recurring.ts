// Free recurring-transaction estimate, computed in the browser from synced history.
// The developer chose this over Plaid's paid Recurring Transactions add-on (2026-12-21).
// It's a heuristic: same merchant, similar amount, regular gap. Treat results as estimates.

export type TxnLike = {
  transaction_id: string; account_id: string; date: string; amount: number; name: string | null;
  merchant_name: string | null; pfc_primary: string | null; pending: number; logo_url: string | null;
};

export type Cadence = 'weekly' | 'biweekly' | 'semimonthly' | 'monthly' | 'quarterly' | 'yearly';

export type Stream = {
  key: string;
  label: string;            // merchant shown to the user
  account_id: string;
  category: string | null;
  cadence: Cadence;
  intervalDays: number;
  amount: number;           // typical amount, Plaid sign (positive = out)
  amountVaries: boolean;
  lastDate: string;
  count: number;
  logo_url: string | null;
  txnIds: string[];         // past transactions that belong to this stream
  customId?: number;        // set for bills you added yourself
};

export type Projected = { date: string; stream: Stream };

const CADENCES: { name: Cadence; days: number; tol: number }[] = [
  { name: 'weekly', days: 7, tol: 1.5 },
  { name: 'biweekly', days: 14, tol: 1.5 },
  { name: 'semimonthly', days: 15.2, tol: 2.5 }, // e.g. paid on the 1st and 15th
  { name: 'monthly', days: 30.4, tol: 4 },
  { name: 'quarterly', days: 91, tol: 8 },
];

const DAY = 86_400_000;
export const CADENCE_DAYS: Record<Cadence, number> = { weekly: 7, biweekly: 14, semimonthly: 15.2, monthly: 30.4, quarterly: 91, yearly: 365 };
export const toDate = (s: string) => new Date(`${s}T12:00:00`);
export const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

// "AMAZON MKTPL*2K4 #1234" and "Amazon Mktpl*9Z1" should group together.
function normalize(t: TxnLike): string {
  const raw = (t.merchant_name || t.name || '').toLowerCase();
  return raw.replace(/[#*].*$/, '').replace(/\d{3,}/g, '').replace(/[^a-z& ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

export function detectStreams(txns: TxnLike[], today = new Date()): Stream[] {
  const groups = new Map<string, TxnLike[]>();
  for (const t of txns) {
    // Money in from transfers is kept (rent paid by Zelle, etc.); the user can remove false hits.
    if (t.pending) continue;
    const n = normalize(t);
    if (!n) continue;
    // Same merchant, same account, same direction (a refund is not the subscription).
    const key = `${t.account_id}|${n}|${t.amount >= 0 ? 'out' : 'in'}`;
    (groups.get(key) ?? groups.set(key, []).get(key)!).push(t);
  }

  const out: Stream[] = [];
  for (const [key, list] of groups) {
    if (list.length < 2) continue;
    list.sort((a, b) => a.date.localeCompare(b.date));
    // Payments a few days apart are one occurrence (e.g. rent from two tenants, split charges).
    const occ: { date: string; amount: number }[] = [];
    for (const t of list) {
      const prev = occ[occ.length - 1];
      if (prev && (toDate(t.date).getTime() - toDate(prev.date).getTime()) / DAY <= 3) prev.amount += t.amount;
      else occ.push({ date: t.date, amount: t.amount });
    }
    if (occ.length < 2) continue;
    const days = occ.map((o) => o.date);
    const gaps = days.slice(1).map((d, i) => (toDate(d).getTime() - toDate(days[i]).getTime()) / DAY);
    const gap = median(gaps);
    const cad = CADENCES.find((c) => Math.abs(gap - c.days) <= c.tol);
    if (!cad) continue;
    // Most gaps must agree with the cadence.
    const regular = gaps.filter((g) => Math.abs(g - cad.days) <= cad.tol * 1.5).length;
    if (regular / gaps.length < 0.7) continue;
    // Short-cadence streams need more evidence; two monthly hits is enough (Capital One only shares ~90 days).
    const minHits = cad.name === 'weekly' ? 4 : cad.name === 'biweekly' || cad.name === 'semimonthly' ? 3 : 2;
    if (days.length < minHits) continue;

    const amounts = occ.map((o) => o.amount);
    const typical = median(amounts);
    const dev = (a: number) => Math.abs(a - typical) / Math.max(1, Math.abs(typical));
    const spread = Math.max(...amounts.map(dev));
    // Paychecks wander more than bills (overtime, taxes), so income gets more room.
    const income = typical < 0;
    const tol = income ? 0.3 : 0.15;
    if (days.length === 2 && spread > tol) continue;
    // With 3+ occurrences, one odd month (an extra payment) is fine as long as most match.
    if (days.length > 2 && amounts.filter((a) => dev(a) <= tol * 1.7).length / amounts.length < 0.65) continue;
    // Pennies (interest on a checking account) aren't worth listing.
    if (Math.abs(typical) < 1) continue;

    const last = days[days.length - 1];
    // Stale: missed more than ~1.6 cycles.
    if ((today.getTime() - toDate(last).getTime()) / DAY > cad.days * 1.6 + cad.tol) continue;

    const lastTxn = list[list.length - 1];
    out.push({
      key,
      label: lastTxn.merchant_name || lastTxn.name || 'Unknown',
      account_id: lastTxn.account_id,
      category: lastTxn.pfc_primary,
      cadence: cad.name,
      intervalDays: cad.days,
      amount: typical,
      amountVaries: spread > 0.1,
      lastDate: last,
      count: days.length,
      logo_url: lastTxn.logo_url,
      txnIds: list.map((t) => t.transaction_id),
    });
  }
  return out.sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount));
}

// Next occurrences of each stream between `from` (exclusive of already-seen dates) and `to`.
export function project(streams: Stream[], from: Date, to: Date): Projected[] {
  const res: Projected[] = [];
  for (const s of streams) {
    let d = toDate(s.lastDate);
    const dom = d.getDate();
    // Bills you added: the anchor date itself is an occurrence. Detected: the anchor was the last payment.
    if (s.customId != null && d >= from && d <= to) res.push({ date: iso(d), stream: s });
    for (let i = 0; i < 400; i++) {
      d = s.cadence === 'monthly' ? addMonthsClamped(d, 1, dom)
        : s.cadence === 'quarterly' ? addMonthsClamped(d, 3, dom)
        : s.cadence === 'yearly' ? addMonthsClamped(d, 12, dom)
        : new Date(d.getTime() + s.intervalDays * DAY);
      if (d > to) break;
      if (d >= from) res.push({ date: iso(d), stream: s });
    }
  }
  return res.sort((a, b) => a.date.localeCompare(b.date));
}

// Monthly bills land on the same day-of-month (clamped to month length), not every 30.4 days.
function addMonthsClamped(d: Date, n: number, dom: number) {
  const y = d.getFullYear();
  const m = d.getMonth() + n;
  const last = new Date(y, m + 1, 0).getDate();
  return new Date(y, m, Math.min(dom, last), 12);
}
