// The Wealthsimple market-value entry re-marked after each close (#528, Jake, Dec 21: "make sure you are updating moneyhub with my
// Wealthsimple positions"). The account keeps its holdings in ONE market-value entry (tx 2491) that the Grok bot's script edited in
// place every day; the bots were retired Dec 17, so it sat at Dec 15's value and Andrew's account_values went blank after it.
//
// Now Money Hub marks it itself, once a trading day after the New York close, from exactly what the Trading book holds and values
// (book.js tradingBook: the positions on record and every one the journal's booked fills hold open, as Mike marked it by hand on
// Dec 21): shares at the feed's price (a Toronto-listed one, HYLD, at its .TO price in C$), option structures at the book's own
// model (Black-Scholes at each leg's volatility, 50% where none is known) and so said as estimates; US$ to C$ at the Bank of
// Canada's rate. The entry is edited in place (never a second one) and the account balance moves by the same difference, in one
// database transaction. It holds back, and keeps why in settings ws_mark, when anything held has no price, when the account has
// other than one market-value entry, or when the value would move more than half at once (a position missing from the book is
// likelier than a market that moved so far); then Andrew's data gaps say "Wealthsimple not updated since <date>". A mark already
// dated today (Mike's by hand) stands.
import { pool, withTransaction } from '../../db.js';
import { nyDate } from '../trading.js';
import { usdCad } from './fx.js';
import { isTradingDay, EARLY_CLOSES } from './strategy.js';
import { mvEntries, valuedAccounts } from '../accountValues.js';

const KEY = 'ws_mark';
const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

/**
 * The holdings' value from the Trading book (pure): its stocks' market value and its open (not staged) structures' value now
 * (pnl_now less the credit taken in), US$, at `rate` C$ a US$. Returns { value (C$), usd, estimated, lines: [{ what, value_usd,
 * priced: quote | model }], missing: [what had no price] }.
 */
export function markOf(book, rate) {
  const lines = []; const missing = [];
  let usd = 0; let estimated = false;
  for (const s of book?.stocks || []) {
    if (s.market_value == null) { missing.push(`${s.symbol} shares`); continue; }
    usd += Number(s.market_value);
    lines.push({ what: `${s.shares} ${s.symbol}${s.listed_currency === 'CAD' ? ` at C$${s.price}` : ` at US$${s.price}`}`, value_usd: r2(s.market_value), priced: 'quote' });
  }
  for (const g of book?.underlyings || []) for (const st of g.structures || []) {
    if (st.staged) continue;
    const what = `${g.symbol} ${st.expiry} ${st.label}${st.contracts > 1 ? ` x${st.contracts}` : ''}`;
    if (st.pnl_now == null) { missing.push(what); continue; }
    const v = Number(st.pnl_now) - Number(st.net);
    usd += v; estimated = true;
    lines.push({ what, value_usd: r2(v), priced: 'model' });
  }
  const fx = Number(rate) > 0 ? Number(rate) : null;
  if (!fx && lines.length) missing.push('the exchange rate');
  return { value: fx ? r2(usd * fx) : null, usd: r2(usd), estimated, lines, missing };
}

const nyClock = (now) => new Intl.DateTimeFormat('en-GB', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now);
/** The time a day's mark may be taken, New York: a quarter hour after the close. */
const markAfter = (day) => (EARLY_CLOSES[day] ? `${EARLY_CLOSES[day].slice(0, 2)}:15` : '16:15');

async function wealthsimpleAccount(db) {
  const ids = await valuedAccounts(db);
  if (!ids.length) return null;
  const { rows } = await db.query(`SELECT id FROM accounts WHERE id = ANY($1) AND name ILIKE '%wealthsimple%' ORDER BY id`, [ids]);
  return rows.length === 1 ? rows[0].id : null;
}

async function keep(db, status) {
  await db.query(`INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2`, [KEY, JSON.stringify(status)]).catch(() => {});
  return status;
}

/** Re-mark the Wealthsimple market-value entry at today's close. Returns { marked, ... }, { held, why, ... } or { skipped, why }. */
export async function remarkWealthsimple({ db = pool, transact = withTransaction, now = new Date(), book = null, fx = () => usdCad({ keep: false }) } = {}) {
  const today = nyDate(now);
  if (!isTradingDay(today)) return { skipped: true, why: 'not a trading day' };
  if (nyClock(now) < markAfter(today)) return { skipped: true, why: 'before the close' };
  const accountId = await wealthsimpleAccount(db);
  if (!accountId) return { skipped: true, why: 'no single Wealthsimple account with a market-value entry' };
  const mv = await mvEntries(db, accountId);
  if (mv.length && mv.at(-1).date >= today) return { skipped: true, why: 'already marked today' };
  const base = { date: today, account_id: accountId, at: now.toISOString() };
  if (mv.length !== 1) return keep(db, { ...base, held: true, why: `the account has ${mv.length} market-value entries; one is edited in place` });
  const entry = mv[0];
  const b = book ? await book() : await (await import('./book.js')).tradingBook(now);
  const rate = Number((await Promise.resolve().then(fx).catch(() => null))?.rate) || null;
  const m = markOf(b, rate);
  const detail = { ...base, value: m.value, was: entry.amount, was_date: entry.date, estimated: m.estimated, usd_cad: rate, lines: m.lines };
  if (m.missing.length) return keep(db, { ...detail, held: true, why: `no price for ${m.missing.join('; ')}` });
  const move = r2(m.value - entry.amount);
  if (Math.abs(move) > Math.max(500, Math.abs(entry.amount) * 0.5)) {
    return keep(db, { ...detail, held: true, why: `the value would move C$${move} from C$${r2(entry.amount)} at once; check the Trading book holds every position (a fill not booked?)` });
  }
  const description = `Market value adjustment: Money Hub's mark at the ${today} close (shares at the close${m.estimated ? '; options modelled, estimates' : ''})`;
  await transact(async (c) => {
    await c.query('UPDATE transactions SET amount = $1, date = $2, description = $3 WHERE id = $4', [m.value, today, description, entry.id]);
    await c.query('UPDATE accounts SET opening_balance = opening_balance + $1 WHERE id = $2', [move, accountId]);
  });
  return keep(db, { ...detail, marked: true, transaction_id: entry.id });
}
