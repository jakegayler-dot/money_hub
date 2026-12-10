// An investment account's value by day (Jake, Dec 8, #388: "not liking how the wealthsimple balance shows a massive loss over the
// longer time scale now. not a very professional way of doing things bud"). The Wealthsimple account books every fill as cash and
// keeps its holdings as ONE "Market value adjustment" entry that the Grok bot edits in place and re-dates to its latest valuation.
// So the running balance, worked back from today's, held the holdings only on the newest day: every earlier day was cash and margin
// alone (about -$29,099 in mid November).
//
// Now Money Hub keeps a dated valuation a day (account_valuations, never rewritten for another day):
//   adjustment  the market-value entry as it stood on its date (captured every hour, so each day the bot re-dates it is kept)
//   fills       worked out from the trading journal's fills for the days before: each position open at that day's close, stocks
//               at Yahoo's close, options at the bot's own close mark for that day (trade_days) or, where none was sent, the price
//               the contract last filled at, marked estimated; US$ to CAD at the Bank of Canada's rate for the day
// and an account with a market-value entry runs its balance as cash on that date + the holdings' value on that date. Today's balance
// is unchanged (the entry itself is today's holdings value), and nothing here is income, spending or a transaction.
import { pool } from '../db.js';
import { toISODate } from './dates.js';
import { keyOf } from './trading.js';

const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

/** SQL true for a market-value entry (t = transactions, c = its expense_categories row). */
export const MV_SQL = (t = 't', c = 'c') => `(${t}.description ILIKE 'market value adj%' OR COALESCE(${c}.name, '') ILIKE 'market value adj%')`;

/** The account's market-value entries, oldest first: [{ id, date, amount }]. */
export async function mvEntries(db, accountId) {
  const { rows } = await db.query(
    `SELECT t.id, t.date, t.amount FROM transactions t LEFT JOIN expense_categories c ON c.id = t.category_id
     WHERE t.account_id = $1 AND ${MV_SQL()} ORDER BY t.date, t.id`, [accountId]);
  return rows.map((r) => ({ id: r.id, date: toISODate(r.date), amount: Number(r.amount) }));
}

/** Accounts holding a market-value entry: [account_id]. */
export async function valuedAccounts(db = pool) {
  const { rows } = await db.query(
    `SELECT DISTINCT t.account_id FROM transactions t LEFT JOIN expense_categories c ON c.id = t.category_id
     WHERE t.account_id IS NOT NULL AND ${MV_SQL()} ORDER BY t.account_id`);
  return rows.map((r) => r.account_id);
}

/** Keep each account's market-value entry as that day's valuation. The entry's date and amount, as they stand now; an earlier
 *  day's row is never touched, so re-dating the entry keeps every day it held. */
export async function captureAdjustments(db = pool) {
  let n = 0;
  for (const id of await valuedAccounts(db)) {
    const mv = await mvEntries(db, id);
    if (!mv.length) continue;
    const date = mv.at(-1).date;
    const total = r2(mv.reduce((a, e) => a + e.amount, 0));
    await db.query(
      `INSERT INTO account_valuations (account_id, date, market_value, estimated, source, detail)
       VALUES ($1, $2, $3, false, 'adjustment', $4)
       ON CONFLICT (account_id, date) DO UPDATE SET market_value = EXCLUDED.market_value, estimated = false, source = 'adjustment',
         detail = EXCLUDED.detail, updated_at = now()`,
      [id, date, total, JSON.stringify({ transactions: mv.map((e) => e.id) })]);
    n += 1;
  }
  return n;
}

/** The holdings' value on each day the account's history needs: { latest, at(date) → { value, estimated, date, source } }. Pure
 *  over the entries and the kept valuations. On or after the newest entry's date it is the entry (today's balance stays as it is);
 *  before it, the latest valuation on or before the day; before any, nothing held (value 0, none: true). */
export function valueLine(mv = [], valuations = []) {
  const latest = mv.length ? mv.reduce((a, e) => (e.date > a ? e.date : a), mv[0].date) : null;
  const total = r2(mv.reduce((a, e) => a + e.amount, 0));
  const kept = valuations.map((v) => ({ ...v, date: toISODate(v.date), market_value: Number(v.market_value) }))
    .filter((v) => !latest || v.date < latest).sort((a, b) => (a.date < b.date ? -1 : 1));
  return {
    latest, total,
    at(date) {
      const d = toISODate(date);
      if (latest && d >= latest) return { value: total, estimated: false, date: latest, source: 'adjustment' };
      let hit = null;
      for (const v of kept) { if (v.date <= d) hit = v; else break; }
      return hit ? { value: hit.market_value, estimated: !!hit.estimated, date: hit.date, source: hit.source } : { value: 0, estimated: false, date: null, source: null, none: true };
    },
  };
}

/** The account's line: null when it holds no market-value entry. */
export async function accountLine(db, accountId) {
  const mv = await mvEntries(db, accountId);
  if (!mv.length) return null;
  const { rows } = await db.query('SELECT date, market_value, estimated, source FROM account_valuations WHERE account_id = $1', [accountId]);
  return { mv, line: valueLine(mv, rows), mvIds: new Set(mv.map((e) => e.id)) };
}

/** The account's value at the end of each day from `from` to the newest entry's date: [{ date, value, cash, holdings,
 *  estimated, holdings_from }]. value = cash then + holdings then. */
export async function valueHistory(db, accountId, { from = null } = {}) {
  const got = await accountLine(db, accountId);
  if (!got) return null;
  const { rows: [a] } = await db.query('SELECT opening_balance FROM accounts WHERE id = $1', [accountId]);
  const { rows } = await db.query('SELECT id, date, amount FROM transactions WHERE account_id = $1 ORDER BY date, id', [accountId]);
  const cashNow = Number(a.opening_balance) - got.line.total;
  const txs = rows.filter((t) => !got.mvIds.has(t.id)).map((t) => ({ date: toISODate(t.date), amount: Number(t.amount) }));
  const cashAt = (d) => r2(cashNow - txs.filter((t) => t.date > d).reduce((s, t) => s + t.amount, 0));
  const start = from || txs[0]?.date || got.line.latest;
  const out = [];
  for (let d = start; d <= got.line.latest; d = nextDay(d)) {
    const h = got.line.at(d);
    const cash = cashAt(d);
    out.push({ date: d, value: r2(cash + h.value), cash, holdings: h.value, estimated: h.estimated, holdings_from: h.source || 'none' });
  }
  return out;
}

const nextDay = (d) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + 1); return x.toISOString().slice(0, 10); };
const mult = (kind) => (kind === 'option' ? 100 : 1);
const onOrBefore = (sortedDates, map, d) => { let hit = null; for (const x of sortedDates) { if (x <= d) hit = x; else break; } return hit ? { date: hit, value: map.get(hit) } : null; };

/** The holdings at each day's close, from the fills (pure). fills: [{ trade_date, symbol, kind, opt_type, strike, expiry, side,
 *  quantity, price }]; closes: symbol → Map(date → close US$); marks: date → Map(key → mark a share US$); fx: Map(date → CAD a US$).
 *  Returns [{ date, usd, value (CAD), estimated, positions: [{ key, quantity, price, priced: close | mark | last_fill }] }]. */
export function holdingsByDay(fills, dates, { closes = new Map(), marks = new Map(), fx = new Map(), fxNow = null } = {}) {
  const sorted = [...fills].map((f) => ({ ...f, trade_date: toISODate(f.trade_date), expiry: f.expiry ? toISODate(f.expiry) : null }))
    .sort((a, b) => (a.trade_date < b.trade_date ? -1 : a.trade_date > b.trade_date ? 1 : 0));
  const closeDates = new Map([...closes].map(([s, m]) => [s, [...m.keys()].sort()]));
  const markDates = [...marks.keys()].sort();
  const fxDates = [...fx.keys()].sort();
  const held = new Map(); // key → { fill, qty, last }
  let i = 0;
  const out = [];
  for (const d of dates) {
    for (; i < sorted.length && sorted[i].trade_date <= d; i += 1) {
      const f = sorted[i];
      const key = keyOf({ ...f, strike: f.strike == null ? null : Number(f.strike) });
      const h = held.get(key) || { f, qty: 0, last: null };
      h.qty += (f.side === 'buy' ? 1 : -1) * Number(f.quantity);
      h.last = Number(f.price);
      held.set(key, h);
    }
    let usd = 0;
    let estimated = false;
    const positions = [];
    for (const [key, h] of held) {
      if (Math.abs(h.qty) < 1e-9) continue;
      if (h.f.kind === 'option' && h.f.expiry && h.f.expiry < d) continue; // expired
      let price = null; let priced = null;
      if (h.f.kind === 'stock') {
        const c = closes.get(h.f.symbol) ? onOrBefore(closeDates.get(h.f.symbol), closes.get(h.f.symbol), d) : null;
        if (c) { price = c.value; priced = 'close'; }
      } else {
        const m = onOrBefore(markDates, marks, d);
        const mk = m && m.value.get(key);
        if (mk != null) { price = mk; priced = 'mark'; }
      }
      if (price == null) { price = h.last; priced = 'last_fill'; estimated = true; }
      usd += h.qty * price * mult(h.f.kind);
      positions.push({ key, quantity: h.qty, price, priced });
    }
    const rate = onOrBefore(fxDates, fx, d);
    const cad = rate ? rate.value : fxNow;
    if (!rate) estimated = true;
    out.push({ date: d, usd: r2(usd), value: cad ? r2(usd * cad) : null, fx: cad, estimated: positions.length ? estimated : false, positions });
  }
  return out;
}

/** The Bank of Canada's daily US$ rate between two dates: Map(date → CAD a US$). */
export async function fxRange(start, end, { fetchImpl = fetch } = {}) {
  const res = await fetchImpl(`https://www.bankofcanada.ca/valet/observations/FXUSDCAD/json?start_date=${start}&end_date=${end}`,
    { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`Bank of Canada ${res.status}`);
  const j = await res.json();
  const out = new Map();
  for (const o of j?.observations || []) { const v = Number(o?.FXUSDCAD?.v); if (o?.d && v > 0.5 && v < 3) out.set(o.d, v); }
  return out;
}

/** Fill in the days before the account's newest market-value entry from the trading journal's fills (the fills carry no account,
 *  so this runs only when one account holds a market-value entry, or the one named Wealthsimple). A day already kept from the
 *  entry is never replaced; a day worked out before is worked out again (a fill or a mark may have come in since). */
export async function fillFromFills(db = pool, { fetchImpl = fetch, history = null, fxNow = null } = {}) {
  const ids = await valuedAccounts(db);
  let accountId = ids.length === 1 ? ids[0] : null;
  if (!accountId && ids.length) {
    const { rows } = await db.query(`SELECT id FROM accounts WHERE id = ANY($1) AND name ILIKE '%wealthsimple%' ORDER BY id`, [ids]);
    if (rows.length === 1) accountId = rows[0].id;
  }
  if (!accountId) return { account_id: null, days: 0 };
  const mv = await mvEntries(db, accountId);
  const latest = mv.at(-1).date;
  const { rows: fills } = await db.query('SELECT trade_date, symbol, kind, opt_type, strike, expiry, side, quantity, price FROM trade_fills ORDER BY filled_at, id');
  if (!fills.length) return { account_id: accountId, days: 0 };
  const start = fills.map((f) => toISODate(f.trade_date)).sort()[0];
  const dates = [];
  for (let d = start; d < latest; d = nextDay(d)) dates.push(d);
  if (!dates.length) return { account_id: accountId, days: 0 };
  const { rows: kept } = await db.query(`SELECT date FROM account_valuations WHERE account_id = $1 AND source <> 'fills'`, [accountId]);
  const keep = new Set(kept.map((r) => toISODate(r.date)));

  const closes = new Map();
  const hist = history || (await import('./options/market.js')).history;
  for (const s of [...new Set(fills.filter((f) => f.kind === 'stock').map((f) => f.symbol))]) {
    try { closes.set(s, new Map((await hist(s, 125, { fetchImpl })).map((x) => [x.date, x.close]))); } catch { /* priced at its last fill, estimated */ }
  }
  const marks = new Map();
  const { rows: eods } = await db.query('SELECT day, positions FROM trade_days WHERE positions IS NOT NULL');
  for (const e of eods) {
    const m = new Map();
    for (const p of Array.isArray(e.positions) ? e.positions : []) {
      if (p.kind !== 'option') continue;
      const qty = Number(p.quantity);
      const mark = p.mark != null ? Number(p.mark) : p.market_value != null && qty ? Number(p.market_value) / (qty * 100) : null;
      if (Number.isFinite(mark)) m.set(keyOf({ ...p, strike: Number(p.strike), expiry: toISODate(p.expiry) }), mark);
    }
    if (m.size) marks.set(toISODate(e.day), m);
  }
  let fx = new Map();
  try { fx = await fxRange(`${start.slice(0, 8)}01`, latest, { fetchImpl }); } catch { /* the latest rate, estimated */ }
  if (fxNow == null) fxNow = (await import('./options/fx.js').then((m) => m.usdCad({ fetchImpl })).catch(() => null))?.rate ?? null;

  let n = 0;
  for (const day of holdingsByDay(fills, dates, { closes, marks, fx, fxNow })) {
    if (keep.has(day.date) || day.value == null) continue;
    await db.query(
      `INSERT INTO account_valuations (account_id, date, market_value, estimated, source, detail)
       VALUES ($1, $2, $3, $4, 'fills', $5)
       ON CONFLICT (account_id, date) DO UPDATE SET market_value = EXCLUDED.market_value, estimated = EXCLUDED.estimated, detail = EXCLUDED.detail, updated_at = now()
       WHERE account_valuations.source = 'fills'`,
      [accountId, day.date, day.value, day.estimated, JSON.stringify({ usd: day.usd, fx: day.fx, positions: day.positions })]);
    n += 1;
  }
  return { account_id: accountId, days: n, from: start, to: dates.at(-1) };
}

// ---------- Realized (Jake, Dec 10: "It keeps trying to estimate the unrealized gains of the positions! ... just stick to realized
// performance. So take the balance from option credits and deduct any losses or gain etc, working backwards. Don't show historical
// corrections in balance as a gain or loss. I want it to show how the account is actually evolving") ----------
// The account on a realized basis, day by day: the ledger's cash on that day (every credit taken in, every debit and close paid,
// fees, distributions; never the market-value entry) + the shares held that day AT WHAT THEY COST. Open options carry no value:
// a credit counts the day it's taken, a loss the day it's paid to close. Dated by each entry's own date, so a trade booked late
// lands on its day and never shows as today's gain. Money moved in or out (a deposit, a withdrawal, a balance correction) is a
// flow, not performance: the reader takes the flows off the change between two days.

/** A ledger entry that is money moved in or out, not performance. Pure. */
export function isFlow(t) {
  const cat = String(t.category || '');
  const text = `${t.description || ''} ${cat}`;
  if (/market value adj/i.test(text)) return false;
  if (/correction|reconcil|balance adjust|opening balance|starting balance/i.test(text)) return true;
  if (/investment buy\/sell|distribution|dividend|interest|fee/i.test(cat)) return false;
  return !!t.is_transfer;
}

/** Shares held at cost, day by day (pure). fills: stock fills [{ trade_date, symbol, side, quantity, price, fees }]; cad: Set of
 *  symbols priced in CAD; fx: Map(date → CAD a US$), fxNow the fallback. Average cost: a sale takes its shares off at their
 *  average cost. Returns Map(date → CAD). */
export function costByDay(fills, dates, { cad = new Set(), fx = new Map(), fxNow = null } = {}) {
  const sorted = fills.filter((f) => f.kind === 'stock').map((f) => ({ ...f, trade_date: toISODate(f.trade_date) }))
    .sort((a, b) => (a.trade_date < b.trade_date ? -1 : a.trade_date > b.trade_date ? 1 : 0));
  const fxDates = [...fx.keys()].sort();
  const rate = (d) => onOrBefore(fxDates, fx, d)?.value ?? fxNow ?? 1;
  const held = new Map(); // symbol → { qty, cost (CAD) }
  const out = new Map();
  let i = 0;
  for (const d of dates) {
    for (; i < sorted.length && sorted[i].trade_date <= d; i += 1) {
      const f = sorted[i];
      const toCad = cad.has(f.symbol) ? 1 : rate(f.trade_date);
      const h = held.get(f.symbol) || { qty: 0, cost: 0 };
      const q = Number(f.quantity);
      if (f.side === 'buy') { h.qty += q; h.cost += (q * Number(f.price) + Number(f.fees || 0)) * toCad; }
      else if (h.qty > 1e-9) { const take = Math.min(q, h.qty); h.cost -= (h.cost / h.qty) * take; h.qty -= take; }
      if (h.qty < 1e-9) { h.qty = 0; h.cost = 0; }
      held.set(f.symbol, h);
    }
    out.set(d, r2([...held.values()].reduce((a, h) => a + h.cost, 0)));
  }
  return out;
}

/** The account's realized line (pure over its entries), worked BACKWARDS from today's cash: cashNow = the account's balance less the
 *  market-value entry; a day's cash = cashNow less every entry after it. [{ date, realized, cash, cost, flow }] from the first entry
 *  to `to`. */
export function realizedLine(txs, { cashNow = 0, costAt = () => 0, to }) {
  const rows = txs.map((t) => ({ ...t, date: toISODate(t.date), amount: Number(t.amount) })).sort((a, b) => (a.date < b.date ? -1 : 1));
  if (!rows.length) return [];
  let cash = Number(cashNow) - rows.reduce((a, t) => a + t.amount, 0); // before the first entry
  const out = [];
  let j = 0;
  for (let d = rows[0].date; d <= to; d = nextDay(d)) {
    let flow = 0;
    for (; j < rows.length && rows[j].date <= d; j += 1) { cash += rows[j].amount; if (isFlow(rows[j])) flow += rows[j].amount; }
    const cost = costAt(d);
    out.push({ date: d, realized: r2(cash + cost), cash: r2(cash), cost, flow: r2(flow) });
  }
  return out;
}

/** The realized line for an account from Money Hub's own records. */
export async function realizedHistory(db, accountId, { today = toISODate(new Date()), fetchImpl = fetch } = {}) {
  const { rows: [a] } = await db.query('SELECT opening_balance, name FROM accounts WHERE id = $1', [accountId]);
  if (!a) return [];
  const { rows: txs } = await db.query(
    `SELECT t.id, t.date, t.amount, t.description, t.is_transfer, c.name AS category FROM transactions t
     LEFT JOIN expense_categories c ON c.id = t.category_id WHERE t.account_id = $1 AND NOT ${MV_SQL()} ORDER BY t.date, t.id`, [accountId]);
  if (!txs.length) return [];
  // accounts.opening_balance is the account's balance NOW (each entry moves it); the market-value entry comes off it.
  const mvTotal = (await mvEntries(db, accountId)).reduce((x, e) => x + e.amount, 0);
  const { rows: fills } = /wealthsimple/i.test(a.name || '')
    ? await db.query("SELECT trade_date, symbol, kind, side, quantity, price, fees FROM trade_fills WHERE kind = 'stock' ORDER BY filled_at, id").catch(() => ({ rows: [] }))
    : { rows: [] };
  const cad = new Set(fills.map((f) => f.symbol).filter((s) => txs.some((t) => new RegExp(`\b${s.replace(/[^A-Z0-9.]/gi, '')}\b`).test(t.description || '') && /C\$/.test(t.description || ''))));
  const start = toISODate(txs[0].date);
  const dates = [];
  for (let d = start; d <= today; d = nextDay(d)) dates.push(d);
  let fx = new Map(); let fxNow = null;
  if (fills.some((f) => !cad.has(f.symbol))) {
    try { fx = await fxRange(start, today, { fetchImpl }); } catch { /* the latest rate */ }
    fxNow = (await import('./options/fx.js').then((m) => m.usdCad({ fetchImpl })).catch(() => null))?.rate ?? null;
  }
  const cost = costByDay(fills, dates, { cad, fx, fxNow });
  return realizedLine(txs, { cashNow: Number(a.opening_balance) - mvTotal, costAt: (d) => cost.get(d) || 0, to: today });
}
