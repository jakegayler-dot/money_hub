// The trading book (Jake, Nov 24: "a dedicated trading book section on moneyhub, with the ability to simulate returns by sliding
// the price ticker on each stock in the position", with his options income brief). Every open position's legs sorted into what
// they are (put credit spread, call credit spread, iron condor, debit spreads, single legs), each with its credit or debit, most it
// can lose and make, breakevens and how far price is from each sold strike; his management rules (brief 1.8) checked against
// today; and the book against his sizing caps (1.7: all max loss 30% of the account, one position 5%, one underlying 10%, one
// sector 15%). The page slides each stock's price and the date and works the P&L itself (Black-Scholes at each leg's implied
// volatility, 50% when none is known, said). Money Hub never trades: staged positions are his plans (status 'planned').
import { pool, getSetting } from '../../db.js';
import { days, listedIn } from './market.js';
import { usdCad } from './fx.js';
import { daysTo, bsPrice, EARLY_CLOSES, isTradingDay, positionGreeks, cleanRules } from './strategy.js';
import { toISODate } from '../dates.js';
import { journalFills, positionsAt } from '../trading.js';
import { ledgerLines, mergeFills, closedAfter } from './ledgerFills.js';

const KEY = 'trading_book';
const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
// Sectors as his brief names them (silver, crypto, equity index, energy, financials ...); his own map wins (settings).
export const DEFAULT_SECTORS = {
  SLV: 'Silver', SIL: 'Silver', PSLV: 'Silver', GLD: 'Gold', IAU: 'Gold', GDX: 'Gold',
  IBIT: 'Crypto', FBTC: 'Crypto', ETHA: 'Crypto', MSTR: 'Crypto', COIN: 'Crypto',
  SPY: 'Equity index', QQQ: 'Equity index', IWM: 'Equity index', DIA: 'Equity index', VOO: 'Equity index',
  XLE: 'Energy', OXY: 'Energy', XOM: 'Energy', CVX: 'Energy', USO: 'Energy',
  XLF: 'Financials', BAC: 'Financials', JPM: 'Financials',
  NVDA: 'Semiconductors', AMD: 'Semiconductors', MU: 'Semiconductors', AVGO: 'Semiconductors', SMH: 'Semiconductors',
  AAPL: 'Mega-cap tech', MSFT: 'Mega-cap tech', GOOGL: 'Mega-cap tech', META: 'Mega-cap tech', AMZN: 'Mega-cap tech', TSLA: 'Mega-cap tech',
  EWZ: 'Emerging markets', NTR: 'Agriculture', MOS: 'Agriculture', GOLD: 'Gold',
};
// His brief's caps and management levels (1.7, 1.8); the account size is his to keep current.
export const DEFAULTS = { account_usd: 17700, total_pct: 30, position_pct: 5, underlying_pct: 10, sector_pct: 15, profit_take_pct: 50, stop_multiple: 2,
  near_pct: 1, sectors: {}, blocks: [{ symbol: 'SPCX', until: '2026-12-23', why: 'superficial loss (30 days)' }] };

export async function bookSettings() {
  const s = await getSetting(KEY, {});
  return { ...DEFAULTS, ...(s && typeof s === 'object' ? s : {}), sectors: { ...(s?.sectors || {}) } };
}
export async function saveBookSettings(c = {}) {
  const s = await bookSettings();
  const n = (k, lo, hi) => {
    if (c[k] == null) return;
    const v = Number(c[k]);
    if (!(v >= lo && v <= hi)) throw Object.assign(new Error(`${k} is ${lo} to ${hi}`), { status: 422 });
    s[k] = v;
  };
  // The size is the Wealthsimple ledger's starting value (wsLedger.js), so its date moves only when the size itself changes: saving
  // the sectors with the same size isn't a new start.
  const sizeWas = s.account_usd;
  n('account_usd', 100, 1e8); if (c.account_usd != null && Number(c.account_usd) !== Number(sizeWas)) s.account_set_at = new Date().toISOString(); n('total_pct', 1, 100); n('position_pct', 0.5, 100); n('underlying_pct', 0.5, 100); n('sector_pct', 0.5, 100);
  n('profit_take_pct', 5, 100); n('stop_multiple', 1, 10); n('near_pct', 0.1, 10);
  if (c.sectors && typeof c.sectors === 'object') {
    for (const [k, v] of Object.entries(c.sectors)) {
      const sym = String(k).trim().toUpperCase();
      if (!/^[A-Z]{1,6}$/.test(sym)) continue;
      if (v == null || v === '') delete s.sectors[sym]; else s.sectors[sym] = String(v).trim().slice(0, 40);
    }
  }
  if (Array.isArray(c.blocks)) {
    s.blocks = c.blocks.filter((b) => b && /^[A-Z]{1,6}$/.test(String(b.symbol || '').toUpperCase()) && /^\d{4}-\d{2}-\d{2}$/.test(String(b.until || '')))
      .map((b) => ({ symbol: String(b.symbol).toUpperCase(), until: b.until, why: String(b.why || '').slice(0, 80) }));
  }
  const { sectors, ...rest } = s;
  await pool.query(`INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2`, [KEY, JSON.stringify({ ...rest, sectors })]);
  return bookSettings();
}
export const sectorOf = (symbol, s = {}) => s.sectors?.[symbol] || DEFAULT_SECTORS[symbol] || symbol;

/**
 * One underlying's legs sorted into structures, by expiry (pure). Puts: a sold put paired with a bought put below it is a put
 * credit spread; with one above it, a put debit spread. Calls: a sold call with a bought call above it is a call credit spread;
 * below it, a call debit spread. A put credit spread and a call credit spread on the same expiry are an iron condor (only one side
 * can lose: max loss is the wider side less the whole credit); two debit spreads, a long iron condor. Anything left is a single
 * leg (a sold one is naked, said).
 */
export function structures(legs = []) {
  const byExp = new Map();
  for (const l of legs) {
    if (!l || !(Number(l.strike) > 0) || !(Number(l.contracts) > 0)) continue;
    const e = String(l.expiry);
    if (!byExp.has(e)) byExp.set(e, []);
    byExp.get(e).push({ type: l.type, side: l.side === 'long' ? 'long' : 'short', strike: Number(l.strike), expiry: e, premium: Number(l.premium) || 0,
      contracts: Math.round(Number(l.contracts)), left: Math.round(Number(l.contracts)), iv: Number(l.iv) > 0 ? Number(l.iv) : null, since: l.since || null, ...(l.net_priced ? { net_priced: true } : {}) });
  }
  const out = [];
  for (const [expiry, ls] of [...byExp.entries()].sort()) {
    const verticals = [];
    for (const type of ['put', 'call']) {
      const shorts = ls.filter((l) => l.type === type && l.side === 'short').sort((a, b) => (type === 'put' ? b.strike - a.strike : a.strike - b.strike));
      const longs = ls.filter((l) => l.type === type && l.side === 'long');
      for (const s of shorts) {
        // nearest bought leg on the protective side first (a credit spread), else on the other (a debit spread)
        const away = longs.filter((l) => l.left && (type === 'put' ? l.strike < s.strike : l.strike > s.strike)).sort((a, b) => Math.abs(a.strike - s.strike) - Math.abs(b.strike - s.strike));
        const toward = longs.filter((l) => l.left && (type === 'put' ? l.strike > s.strike : l.strike < s.strike)).sort((a, b) => Math.abs(a.strike - s.strike) - Math.abs(b.strike - s.strike));
        for (const l of [...away, ...toward]) {
          if (!s.left) break;
          if (!l.left) continue;
          const n = Math.min(s.left, l.left); s.left -= n; l.left -= n;
          const credit = (type === 'put' ? l.strike < s.strike : l.strike > s.strike);
          verticals.push({ type, credit, contracts: n, legs: [{ ...s, contracts: n }, { ...l, contracts: n }], width: Math.abs(l.strike - s.strike), net: s.premium - l.premium });
        }
      }
    }
    const used = [];
    const pcs = verticals.filter((v) => v.type === 'put' && v.credit); const ccs = verticals.filter((v) => v.type === 'call' && v.credit);
    const pds = verticals.filter((v) => v.type === 'put' && !v.credit); const cds = verticals.filter((v) => v.type === 'call' && !v.credit);
    const pairUp = (a, b, kind) => {
      for (const p of a) for (const c of b) {
        if (used.includes(p) || used.includes(c) || p.contracts !== c.contracts) continue;
        used.push(p, c);
        out.push(make(kind, expiry, [p, c]));
      }
    };
    pairUp(pcs, ccs, 'iron_condor');
    pairUp(pds, cds, 'long_iron_condor');
    for (const v of verticals.filter((x) => !used.includes(x))) out.push(make(`${v.type}_${v.credit ? 'credit' : 'debit'}_spread`, expiry, [v]));
    for (const l of ls.filter((x) => x.left > 0)) out.push(make(`${l.side}_${l.type}`, expiry, [{ type: l.type, credit: l.side === 'short', contracts: l.left, legs: [{ ...l, contracts: l.left }], width: null, net: l.side === 'short' ? l.premium : -l.premium }]));
  }
  return out;
}

const LABEL = { iron_condor: 'Iron condor', long_iron_condor: 'Long iron condor (debit)', put_credit_spread: 'Put credit spread', call_credit_spread: 'Call credit spread',
  put_debit_spread: 'Put debit spread', call_debit_spread: 'Call debit spread', short_put: 'Sold put (naked)', short_call: 'Sold call (naked)', long_put: 'Bought put', long_call: 'Bought call' };
const CORE = new Set(['iron_condor', 'put_credit_spread', 'call_credit_spread']); // brief 1.4

/** A structure's money (pure): net credit (+) or debit (−) in US$, the most it can lose and make at expiry, breakevens. */
function make(kind, expiry, parts) {
  const legs = parts.flatMap((p) => p.legs).map(({ left, ...l }) => l);
  const n = parts[0].contracts;
  const net = parts.reduce((t, p) => t + p.net, 0); // per share
  const at = (S) => legs.reduce((t, l) => t + (l.side === 'long' ? 1 : -1) * Math.max(0, l.type === 'call' ? S - l.strike : l.strike - S) * l.contracts * 100, 0) + net * n * 100;
  const strikes = [...new Set(legs.map((l) => l.strike))].sort((a, b) => a - b);
  const probe = [0, ...strikes, strikes.at(-1) * 3];
  const vals = probe.map(at);
  const naked = kind === 'short_call';
  const maxLoss = naked ? null : Math.min(...vals);
  const maxGain = kind === 'long_call' ? null : Math.max(...vals);
  const breakevens = [];
  const grid = []; for (let i = 0; i <= 600; i++) grid.push((strikes.at(-1) * 1.6 * i) / 600);
  for (let i = 1; i < grid.length; i++) { const a = at(grid[i - 1]); const b = at(grid[i]); if ((a < 0 && b >= 0) || (a >= 0 && b < 0)) breakevens.push(r2(grid[i - 1] + ((0 - a) * (grid[i] - grid[i - 1])) / (b - a))); }
  return {
    kind, label: LABEL[kind] || kind, core: CORE.has(kind), expiry, contracts: n, legs,
    net: r2(net * n * 100), credit: net > 0 ? r2(net * n * 100) : 0, debit: net < 0 ? r2(-net * n * 100) : 0,
    max_loss: maxLoss == null ? null : r2(Math.max(0, -maxLoss)), max_gain: maxGain == null ? null : r2(maxGain),
    breakevens, short_strikes: legs.filter((l) => l.side === 'short').map((l) => ({ type: l.type, strike: l.strike })),
    missing_premium: legs.some((l) => !(l.premium > 0.005) && !l.net_priced), // net_priced: a 0 that is the other leg's net price
  };
}

/** What the structure is worth now and at a price and date (pure; the page does the same). */
export function valueNow(st, S, now = new Date()) {
  const T = Math.max(0, daysTo(st.expiry, now)) / 365;
  return st.legs.reduce((t, l) => t + (l.side === 'long' ? 1 : -1) * bsPrice(l.type, S, l.strike, T, l.iv || 0.5) * l.contracts * 100, 0);
}

const nyDay = (now) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(now);
/** His management rules against one structure today (brief 1.8; pure). */
export function ruleChecks(st, S, { now = new Date(), settings = DEFAULTS } = {}) {
  const out = [];
  const today = nyDay(now);
  const near = settings.near_pct;
  const value = valueNow(st, S, now); // + what the bought legs are worth less the sold ones; for a credit spread, minus what it costs to close
  const closeCost = -value; // what buying it back costs (credit structures)
  const pnl = r2(st.net + value);
  const d0 = (v) => `US$${Math.round(v).toLocaleString('en-US')}`;
  if (st.credit > 0) {
    if (pnl >= st.credit * settings.profit_take_pct / 100) out.push({ level: 'good', rule: 'profit', text: `${settings.profit_take_pct}% of the credit is in (${d0(pnl)} of ${d0(st.credit)}): your rule is to close it.` });
    if (closeCost >= st.credit * settings.stop_multiple) out.push({ level: 'bad', rule: 'stop', ...(st.legs.some((l) => !(l.iv > 0))
      // No option prices for it: the cost is the model's at an assumed volatility, so it's a reason to look, not a fact (#592).
      ? { level: 'warn', modelled: true, text: `Modelled, not a live price: at an assumed 50% volatility it would cost about ${d0(closeCost)} to close, over ${settings.stop_multiple}× the ${d0(st.credit)} credit (your stop). Check the live option quotes before acting.` }
      : { text: `It would cost ${d0(closeCost)} to close, over ${settings.stop_multiple}× the ${d0(st.credit)} credit: your stop.` }) });
  }
  for (const k of st.short_strikes) {
    const through = k.type === 'put' ? S < k.strike : S > k.strike;
    const dist = ((S - k.strike) / k.strike) * 100;
    if (through) out.push({ level: 'bad', rule: 'through', text: `Price ${r2(S)} is through the sold ${k.strike} ${k.type}: your rule is to roll out and away for a net credit, or close at ${settings.stop_multiple}× the credit if the trend has turned.` });
    else if (Math.abs(dist) <= near) out.push({ level: 'warn', rule: 'near', text: `Price is ${Math.abs(dist).toFixed(2)}% from the sold ${k.strike} ${k.type}.` });
  }
  const dte = daysTo(st.expiry, now);
  if (st.expiry === today && st.short_strikes.some((k) => Math.abs((S - k.strike) / k.strike) * 100 <= near || (k.type === 'put' ? S < k.strike : S > k.strike)))
    out.push({ level: 'bad', rule: 'expiry', text: 'Expires today with a sold strike in or near the money: roll or close this morning (never hold it through the close).' });
  const half = Object.keys(EARLY_CLOSES).find((d) => d >= today && d <= st.expiry && daysTo(d, now) <= 7);
  if (half) out.push({ level: 'warn', rule: 'half_day', text: `Open into the ${half} half-day (the market closes ${EARLY_CLOSES[half]} New York, ${String(Number(EARLY_CLOSES[half].slice(0, 2)) - 1).padStart(2, '0')}:00 Regina): decide before the close.` });
  if (!st.core) out.push({ level: st.kind.startsWith('short') ? 'bad' : 'info', rule: 'structure', text: `${st.label} isn't one of the brief's core structures (put or call credit spread, iron condor).` });
  if (st.missing_premium) out.push({ level: 'warn', rule: 'data', text: 'A leg has no fill price from the broker, so its credit, max loss and P&L are off until it\'s entered.' });
  return { pnl_now: pnl, close_cost: r2(closeCost), dte: r2(dte), checks: out };
}

/**
 * A structure's delta (share-equivalents) and theta (US$ a calendar day, as the covered-call page shows it), at each leg's IV, 50%
 * when none is known (pure). Dec 3: Vince's risk strip on Andrew's markets card. No price, no greeks.
 */
export function structureGreeks(st, price, now = new Date()) {
  if (!(Number(price) > 0)) return { delta: null, theta: null };
  const g = positionGreeks({ price, shares: 0, legs: st.legs }, now);
  return { delta: g.delta, theta: g.theta };
}

/** The book against his caps (pure). groups: [{ symbol, sector, structures: [{ max_loss, staged }] }] */
export function capCheck(groups, s = DEFAULTS, { withStaged = false } = {}) {
  const acct = s.account_usd;
  const caps = { total: acct * s.total_pct / 100, position: acct * s.position_pct / 100, underlying: acct * s.underlying_pct / 100, sector: acct * s.sector_pct / 100 };
  const count = (st) => (withStaged || !st.staged) && st.max_loss != null;
  const bySym = {}; const bySector = {}; const breaches = [];
  let total = 0; let naked = 0;
  for (const g of groups) for (const st of g.structures) {
    if (!(withStaged || !st.staged)) continue;
    if (st.max_loss == null) { naked++; continue; }
    total += st.max_loss;
    bySym[g.symbol] = (bySym[g.symbol] || 0) + st.max_loss;
    bySector[g.sector] = (bySector[g.sector] || 0) + st.max_loss;
    if (st.max_loss > caps.position) breaches.push({ cap: 'position', what: `${g.symbol} ${st.label} ${st.expiry}${st.staged ? ' (staged)' : ''}`, used: r2(st.max_loss), limit: r2(caps.position) });
  }
  for (const [k, v] of Object.entries(bySym)) if (v > caps.underlying) breaches.push({ cap: 'underlying', what: k, used: r2(v), limit: r2(caps.underlying) });
  for (const [k, v] of Object.entries(bySector)) if (v > caps.sector) breaches.push({ cap: 'sector', what: k, used: r2(v), limit: r2(caps.sector) });
  if (total > caps.total) breaches.push({ cap: 'total', what: 'the whole book', used: r2(total), limit: r2(caps.total) });
  if (naked) breaches.push({ cap: 'naked', what: `${naked} sold call${naked === 1 ? '' : 's'} with no limit to the loss`, used: null, limit: null });
  return { account_usd: acct, caps: Object.fromEntries(Object.entries(caps).map(([k, v]) => [k, r2(v)])), total: r2(total),
    by_underlying: Object.entries(bySym).map(([k, v]) => ({ symbol: k, used: r2(v) })), by_sector: Object.entries(bySector).map(([k, v]) => ({ sector: k, used: r2(v) })), breaches, counted: count };
}

const legKey = (l) => `${l.type}|${l.side}|${Number(l.strike)}|${l.expiry}`;
/**
 * The journal against the positions on record (pure). #480 (Dec 15): the book read only options_positions, which the broker
 * snapshot fills, so a spread opened after the last snapshot (PLTR's Dec 31 170/165, opened Dec 14 after the 175/170 closed
 * Dec 11) never reached the book, its max loss or the caps. held: positionsAt's lines; rows: the open positions on record.
 * Returns { rows: one 'journal' position a stock with the option contracts the record doesn't hold (contract by contract, keyed
 * by strike, type, side and expiry), stocks: the journal's stock lines on a symbol the record holds no shares of }.
 */
export function journalOnly(held = [], rows = []) {
  const had = new Map();
  for (const r of rows) for (const l of r.legs || []) {
    const k = `${r.symbol}|${legKey(l)}`;
    had.set(k, (had.get(k) || 0) + (Number(l.contracts) || 0));
  }
  const bySym = new Map();
  for (const p of held.filter((x) => x.kind === 'option')) {
    const leg = { type: p.opt_type, side: p.quantity < 0 ? 'short' : 'long', strike: Number(p.strike), expiry: p.expiry, premium: Number(p.entry) || 0, contracts: Math.abs(Math.round(p.quantity)), since: p.opened, ...(p.net_priced ? { net_priced: true } : {}) };
    const k = `${p.symbol}|${legKey(leg)}`;
    const have = had.get(k) || 0;
    had.set(k, Math.max(0, have - leg.contracts));
    const left = leg.contracts - have;
    if (left <= 0) continue;
    if (!bySym.has(p.symbol)) bySym.set(p.symbol, []);
    bySym.get(p.symbol).push({ ...leg, contracts: left });
  }
  const sharesOn = new Set(rows.filter((r) => Number(r.shares) > 0).map((r) => r.symbol));
  return {
    rows: [...bySym].map(([symbol, legs]) => ({ id: `journal:${symbol}`, symbol, shares: 0, cost: 0, legs, status: 'open', source: 'journal' })),
    stocks: held.filter((x) => x.kind === 'stock' && !sharesOn.has(x.symbol))
      .map((x) => ({ symbol: x.symbol, shares: x.quantity, cost: x.entry, opened_on: x.opened, source: 'journal' })),
  };
}

/**
 * One stock holding priced, with what it is (pure). #477 (Dec 15): NVDA and AAPL, bought on margin Dec 11, were held but the
 * book showed only option structures. Shares have no stop and no defined most-it-can-lose: said on every one, and margin when his
 * rules buy on it. Money in US$; cost and price a share.
 */
export function stockLine(st, price, { day = null, marginPct = 100, listed = 'USD', rate = null } = {}) {
  const shares = Number(st.shares); const cost = Number(st.cost);
  // A Toronto-listed holding (#528: HYLD): its price and cost a share are C$ as quoted; its money goes into the book's US$ at
  // today's rate (none known: no money figures rather than C$ counted as US$).
  const toUsd = listed === 'CAD' ? (Number(rate) > 0 ? 1 / Number(rate) : null) : 1;
  const has = Number(price) > 0 && toUsd != null;
  const basis = toUsd == null ? null : r2(shares * cost * toUsd);
  const onMargin = marginPct < 100;
  const checks = [
    { level: 'bad', rule: 'no_stop', text: 'No stop: nothing closes it if it falls.' },
    { level: 'bad', rule: 'max_loss', text: `No defined max loss: ${shares < 0 ? 'a short stock can lose without limit' : 'the whole cost can go'}, and it isn't in the caps above.` },
  ];
  if (onMargin) checks.push({ level: 'warn', rule: 'margin', text: `Bought on margin (your rule: ${marginPct}% of the cost is yours, the rest borrowed): a fall comes out of your part first, and the broker can call for more.` });
  if (st.source === 'journal') checks.push({ level: 'info', rule: 'journal', text: "From the trading journal's fills: not in the last broker snapshot." });
  return {
    symbol: st.symbol, shares, cost: Math.round(cost * 10000) / 10000, cost_basis: basis, opened_on: st.opened_on || null, source: st.source || 'manual', with_options: !!st.with_options,
    listed_currency: listed,
    price: Number(price) > 0 ? r2(price) : null, day, market_value: has ? r2(shares * price * toUsd) : null, pnl_now: has ? r2((price - cost) * shares * toUsd) : null,
    pnl_pct: has && cost > 0 ? r2(((price - cost) / cost) * 100 * Math.sign(shares)) : null,
    pnl_day: has && day?.change != null ? r2(Number(day.change) * shares * toUsd) : null,
    no_stop: true, max_loss: null, max_loss_defined: false, on_margin: onMargin, margin_pct: marginPct, checks,
  };
}

/** The whole book, priced now. */
export async function tradingBook(now = new Date(), { held = null } = {}) {
  const s = await bookSettings();
  const today = nyDay(now);
  const { rows: onRecord } = await pool.query(`SELECT * FROM options_positions WHERE status IN ('open', 'planned') ORDER BY symbol, id`);
  // The fills Mike books into the Wealthsimple ledger count with the journal's (#530): from the journal's first day, else from the
  // last snapshot, never older history the snapshot already holds.
  const snapAt = onRecord.map((r) => r.synced_at).filter(Boolean).map((d) => new Date(d).toISOString()).sort().at(-1) || null;
  let ledger = { read: [], unread: [] }; let fills = null;
  if (!held) {
    const jf = await journalFills().catch(() => []);
    const since = jf.map((f) => f.trade_date).sort()[0] || (snapAt ? nyDay(new Date(snapAt)) : today);
    ledger = await ledgerLines({ since }).catch(() => ({ read: [], unread: [] }));
    // Lines it couldn't read are said only from where the bots' journal and snapshot stopped covering (older ones they hold).
    const covered = [snapAt ? nyDay(new Date(snapAt)) : null, jf.map((f) => f.trade_date).sort().at(-1) || null].filter(Boolean).sort()[0] || since;
    ledger.unread = ledger.unread.filter((x) => x.date >= covered);
    fills = mergeFills(jf, ledger.read, { since, record: onRecord.filter((r) => r.status === 'open') }).fills;
  }
  // What the fills after the broker snapshot closed comes off it (#530: QQQ, PLTR and UBER closed Dec 15-17, still shown Dec 21).
  const cut = closedAfter(fills || [], onRecord.filter((r) => r.status === 'open'));
  const recorded = [...cut.rows.filter((r) => (r.legs || []).length || Number(r.shares) > 0), ...onRecord.filter((r) => r.status !== 'open')];
  // Every position the journal holds open, not only what the last broker snapshot held (#480); the snapshot as it was is what the
  // journal is checked against, so a spread in both and closed since is neither counted twice nor left behind.
  const journal = journalOnly(held ?? positionsAt(fills, today), onRecord.filter((r) => r.status === 'open'));
  const rows = [...recorded, ...journal.rows];
  const live = rows.map((r) => ({ ...r, legs: (r.legs || []).filter((l) => daysTo(l.expiry, now) > 0) })).filter((r) => r.legs.length);
  // His stocks (#477): shares held on record and in the journal, their own section.
  const stockRows = [...recorded.filter((r) => r.status === 'open' && Number(r.shares) > 0)
    .map((r) => ({ symbol: r.symbol, shares: Number(r.shares), cost: Number(r.cost), opened_on: toISODate(r.opened_on), source: r.source || 'manual', with_options: (r.legs || []).length > 0 })), ...journal.stocks];
  const dmap = await days([...new Set([...live.map((r) => r.symbol), ...stockRows.map((x) => x.symbol)])]).catch(() => new Map());
  const marginPct = cleanRules(await getSetting('covered_call_rules', {}).catch(() => ({}))).margin_pct;
  const rate = stockRows.some((x) => listedIn(x.symbol) === 'CAD') ? Number((await usdCad({ keep: false }).catch(() => null))?.rate) || null : null;
  const stocks = stockRows.map((x) => {
    const d = dmap.get(x.symbol);
    return { ...stockLine(x, d?.quote?.price ?? null, { day: d ? { change: d.quote.change, change_pct: d.quote.change_pct, as_of: d.quote.as_of } : null, marginPct, listed: listedIn(x.symbol), rate }), sector: sectorOf(x.symbol, s) };
  });
  const groups = new Map();
  for (const r of live) {
    const d = dmap.get(r.symbol);
    const price = d?.quote?.price ?? null;
    if (!groups.has(r.symbol)) groups.set(r.symbol, { symbol: r.symbol, sector: sectorOf(r.symbol, s), price, day: d ? { change: d.quote.change, change_pct: d.quote.change_pct, as_of: d.quote.as_of } : null, structures: [], shares: 0 });
    const g = groups.get(r.symbol);
    g.shares += Number(r.shares) || 0;
    for (const st of structures(r.legs)) {
      const staged = r.status === 'planned';
      const rc = price ? ruleChecks(st, price, { now, settings: s }) : { pnl_now: null, close_cost: null, dte: r2(daysTo(st.expiry, now)), checks: [] };
      // The P&L at the previous close (modelled the same way, a day earlier), so a day's change can be shown (Andrew's markets tile).
      const prev = price != null && d?.quote?.change != null ? price - Number(d.quote.change) : null;
      const pnlPrev = prev > 0 ? r2(st.net + valueNow(st, prev, new Date(now.getTime() - 86400e3))) : null;
      g.structures.push({ ...st, position_id: r.id, staged, source: r.source || 'manual', iv_assumed: st.legs.some((l) => !l.iv), ...rc, pnl_prev: pnlPrev,
        ...structureGreeks(st, price, now),
        distance: price ? st.short_strikes.map((k) => ({ ...k, pct: r2(((price - k.strike) / k.strike) * 100) })) : [] });
    }
  }
  const rank = (g) => (g.structures.some((x) => x.checks.some((c) => c.level === 'bad')) ? 0 : g.structures.some((x) => x.checks.some((c) => c.level === 'warn')) ? 1 : 2);
  const list = [...groups.values()];
  const block = (s.blocks || []).filter((b) => b.until >= today);
  for (const g of list) {
    const b = block.find((x) => x.symbol === g.symbol);
    if (b) for (const st of g.structures) st.checks.push({ level: 'bad', rule: 'superficial', text: `${g.symbol} is blocked until ${b.until} (${b.why || 'superficial loss'}).` });
    if (g.shares) for (const st of g.structures) st.checks.push({ level: 'info', rule: 'shares', text: `${g.shares} shares held with it: the payoff here is the options alone.` });
    for (const st of g.structures) if (st.source === 'journal') st.checks.push({ level: 'info', rule: 'journal', text: "From the trading journal's fills: not in the last broker snapshot." });
  }
  list.sort((a, b) => rank(a) - rank(b) || (a.structures.map((x) => x.expiry).sort()[0] || '').localeCompare(b.structures.map((x) => x.expiry).sort()[0] || ''));
  const open = capCheck(list, s); const withStaged = capCheck(list, s, { withStaged: true });
  delete open.counted; delete withStaged.counted;
  const sum = (k, f = () => true) => r2(list.flatMap((g) => g.structures).filter((x) => !x.staged && f(x)).reduce((t, x) => t + (Number(x[k]) || 0), 0));
  return {
    as_of: now.toISOString(), today, settings: s, sectors_known: DEFAULT_SECTORS,
    underlyings: list,
    stocks,
    stock_totals: { count: stocks.length, cost_basis: r2(stocks.reduce((t, x) => t + x.cost_basis, 0)), market_value: stocks.every((x) => x.market_value != null) ? r2(stocks.reduce((t, x) => t + x.market_value, 0)) : null,
      pnl_now: stocks.every((x) => x.pnl_now != null) ? r2(stocks.reduce((t, x) => t + x.pnl_now, 0)) : null },
    totals: { credit: sum('credit'), debit: sum('debit'), max_loss: sum('max_loss'), pnl_now: sum('pnl_now'), delta: sum('delta'), theta: sum('theta'), structures: list.flatMap((g) => g.structures).filter((x) => !x.staged).length,
      staged: list.flatMap((g) => g.structures).filter((x) => x.staged).length },
    caps: open, caps_with_staged: withStaged,
    half_days: Object.entries(EARLY_CLOSES).filter(([d]) => d >= today).map(([date, ny]) => ({ date, closes_ny: ny })),
    market_open_today: isTradingDay(today),
    // #530: what the fills booked since the last broker snapshot closed, and the Wealthsimple ledger lines that read as trades but
    // couldn't be read whole (their positions aren't in the book: he or Mike rewords them, e.g. "sell to open 3 NFLX Jan 15 2027 $63 call").
    snapshot_at: snapAt, closed_since_snapshot: cut.closed_after,
    ledger_fills: ledger.read.length, ledger_unread: ledger.unread.map((x) => ({ transaction_id: x.id, date: x.date, words: x.words })),
  };
}
