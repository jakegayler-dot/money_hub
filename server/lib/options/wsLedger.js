// The Wealthsimple account as a plain ledger (Jake, Dec 9: "please dont estimate my wealthsimple account value change, it should be
// updated using a simple x +/- days realized gains method"). No model, no marks of open positions:
//   x      the starting value: the newest of Wealthsimple's own account value at a close (the bot's submit_close), the size he set
//          on the Trading book, or (neither) Money Hub's Wealthsimple account as it stood the first time the ledger was read, kept
//          in settings so it stays x
//   a day  + the trades closed that day (realized P&L, the trading journal's fills, New York trade dates)
//          + money he moved in, - money moved out (Money Hub transfers on that account, not trades, market value, distributions
//          or fees)
// A day with neither carries the value over unchanged. US$, as the account trades; CAD amounts (Money Hub's own) are turned at the
// Bank of Canada's rate.
import { pool, getSetting } from '../../db.js';
import { toISODate } from '../dates.js';
import { nyDate, accountNow } from '../trading.js';
import { bookSettings } from './book.js';
import { usdCad } from './fx.js';

const START_KEY = 'ws_ledger_start';
const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const nextDay = (d) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + 1); return x.toISOString().slice(0, 10); };
const minusDays = (d, n) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() - n); return x.toISOString().slice(0, 10); };
// Transfers that aren't money moved in or out: the account's own trading lines.
const TRADING_CATS = /^investment (buy\/sell|market value|distributions|fees)/i;

/** The starting value: the newest of the candidates [{ date, value (US$), source, label, inclusive }]. Pure. */
export function pickStart(cands = []) {
  return cands.filter((c) => c && c.date && Number.isFinite(Number(c.value))).sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))[0] || null;
}

/** Money he moved in (+) or out (-) of the account by day, in the account's currency: [{ date, amount, description, category,
 *  is_transfer }] → { date: amount }. Pure. */
export function flowsByDay(txs = []) {
  const out = {};
  for (const t of txs) {
    if (!t.is_transfer || TRADING_CATS.test(String(t.category || '')) || /^market value adj/i.test(String(t.description || ''))) continue;
    const d = toISODate(t.date);
    out[d] = r2((out[d] || 0) + Number(t.amount || 0));
  }
  return out;
}

/**
 * The ledger. start: { date, value, source, label, inclusive } (inclusive: the start date's own trades count, as for a size he typed
 * that day, which can't hold trades closed later that day; a close or a balance already holds them). realizedByDay: { date: US$ };
 * flowsByDay: { date: US$ }; today: YYYY-MM-DD (New York). Returns { start, days: [{ date, realized, flows, change, value }] oldest
 * first, value, change: { d, w, m } }, or null with no start. Pure.
 */
export function buildLedger({ start, realizedByDay = {}, flowsByDay: flows = {}, today }) {
  if (!start) return null;
  const counts = (d) => (start.inclusive ? d >= start.date : d > start.date) && d <= today;
  const days = [];
  let value = r2(start.value);
  for (let d = start.date; d <= today; d = nextDay(d)) {
    const realized = counts(d) ? r2(Number(realizedByDay[d]) || 0) : 0;
    const flow = counts(d) ? r2(Number(flows[d]) || 0) : 0;
    const change = r2(realized + flow);
    value = r2(value + change);
    days.push({ date: d, realized, flows: flow, change, value });
    if (days.length > 800) break; // about two years; a start older than that is a mistake
  }
  const sumSince = (from) => r2(days.filter((x) => x.date > from).reduce((a, x) => a + x.change, 0));
  return {
    start: { ...start, value: r2(start.value) }, days, value,
    change: { d: r2(days.filter((x) => x.date === today).reduce((a, x) => a + x.change, 0)), w: sumSince(minusDays(today, 7)), m: sumSince(minusDays(today, 30)) },
  };
}

/** Money Hub's Wealthsimple investment account: { id, name, balance (CAD) } or null. */
async function wsAccount(db) {
  const { rows } = await db.query(`SELECT id, name, opening_balance AS balance FROM accounts WHERE name ILIKE '%wealthsimple%' AND account_type = 'investment' ORDER BY id`);
  return rows[0] ? { id: rows[0].id, name: rows[0].name, balance: Number(rows[0].balance) } : null;
}

/** The ledger as it stands, with the rate it used: { ...buildLedger, usd_cad, account }. */
export async function wealthsimpleLedger({ db = pool, now = new Date() } = {}) {
  const today = nyDate(now);
  const [acct, settings, fx, account] = await Promise.all([
    accountNow().catch(() => ({ close: null, realizedByDay: {} })), bookSettings(), usdCad().catch(() => null), wsAccount(db).catch(() => null),
  ]);
  const rate = Number(fx?.rate) || null;
  const cands = [];
  if (acct.close?.value != null) cands.push({ date: acct.close.date, value: Number(acct.close.value), source: 'broker', label: "Wealthsimple's own account value at the close", inclusive: false });
  if (settings.account_set_at) cands.push({ date: nyDate(settings.account_set_at), value: Number(settings.account_usd), source: 'set', label: 'the account size you set on the Trading book', inclusive: true });
  let kept = await getSetting(START_KEY, null).catch(() => null);
  if (!cands.length && !kept && account && rate) {
    // Nothing from the broker and nothing set: Money Hub's account as it stands now is x, once, and stays x.
    kept = { date: today, value: r2(account.balance / rate), cad: account.balance, usd_cad: rate, source: 'money_hub', label: `${account.name} in Money Hub`, inclusive: false };
    await db.query(`INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING`, [START_KEY, JSON.stringify(kept)]).catch(() => {});
  }
  if (kept) cands.push(kept);
  const start = pickStart(cands);
  if (!start) return { start: null, days: [], value: null, change: null, usd_cad: rate, account: account ? { id: account.id, name: account.name } : null,
    note: 'No starting value: set the account size on the Trading book, or have the trading bot send the account value at a close.' };
  let flows = {};
  if (account) {
    const { rows } = await db.query(
      `SELECT t.date, t.amount, t.description, t.is_transfer, c.name AS category FROM transactions t LEFT JOIN expense_categories c ON c.id = t.category_id
       WHERE t.account_id = $1 AND t.date >= $2 AND t.is_transfer ORDER BY t.date, t.id`, [account.id, start.date]);
    const cad = flowsByDay(rows);
    // Money Hub's amounts are CAD; the ledger is US$. Without a rate the moves can't be counted, and that's said.
    flows = rate ? Object.fromEntries(Object.entries(cad).map(([d, v]) => [d, r2(v / rate)])) : {};
    if (!rate && Object.keys(cad).length) start.flows_uncounted = true;
  }
  return { ...buildLedger({ start, realizedByDay: acct.realizedByDay, flowsByDay: flows, today }), usd_cad: rate, account: account ? { id: account.id, name: account.name } : null };
}
