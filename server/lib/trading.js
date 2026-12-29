// The trading journal (Jake, Dec 3: "a calendar of P & L for that day (unrealized and realized), and a trading journal
// showing exactly what worked and didnt. My grok bot will enter the trade information daily"). Kept apart from the rest of
// Money Hub, on the hidden desk.
//
// What comes in:
//   the Grok bot   every fill (readFills) and the account's positions at the close (readEod), daily
//   Moretti/Claude why a trade was taken (setWhy, on its opening fill) and a judgement of each day (setJudgement)
// What's worked out here, never stored: the round trips (a contract or stock from flat back to flat), what each made, each
// day's realized P&L (on the day of the closing fill), the change in unrealized at each close, and the stats by setup,
// structure, stock and holding time. Money in US$, as the account is.
import { pool } from '../db.js';
import { parseOcc, history } from './options/market.js';
import { usdCad, convert } from './options/fx.js';
import { toISODate } from './dates.js';

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const r2 = (n) => Math.round(n * 100) / 100;
const lower = (v) => String(v ?? '').trim().toLowerCase();
const num = (v) => (v == null || v === '' ? null : Number(v));
export const nyDate = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date(d));
const mult = (kind) => (kind === 'option' ? 100 : 1);

/** One instrument line from the bot (a fill or a position), shaped: { symbol, kind, opt_type, strike, expiry } or { error }. Pure. */
function instrument(r) {
  const occ = parseOcc(String(r.occ || r.option_symbol || '').replace(/\s+/g, '')) || parseOcc(String(r.symbol || '').replace(/\s+/g, ''));
  const t = lower(r.type || r.right);
  const kind = lower(r.kind) === 'option' || occ || t.startsWith('c') || t.startsWith('p') ? 'option' : 'stock';
  if (kind === 'stock') {
    const symbol = String(r.symbol || '').trim().toUpperCase();
    if (!/^[A-Z]{1,6}(\.[A-Z])?$/.test(symbol)) return { error: 'symbol, like NVDA' };
    return { symbol, kind, opt_type: null, strike: null, expiry: null };
  }
  const symbol = String(r.underlying || occ?.root || r.symbol || '').trim().toUpperCase();
  const opt_type = occ?.type || (t.startsWith('p') ? 'put' : t.startsWith('c') ? 'call' : null);
  const strike = occ?.strike ?? Number(r.strike);
  const expiry = occ?.expiry ?? String(r.expiry || '').slice(0, 10);
  if (!/^[A-Z]{1,6}$/.test(symbol)) return { error: 'underlying, the stock the option is on' };
  if (!opt_type) return { error: 'type, call or put' };
  if (!(strike > 0)) return { error: 'strike' };
  if (!ISO.test(expiry)) return { error: 'expiry, YYYY-MM-DD' };
  return { symbol, kind, opt_type, strike, expiry };
}
export const keyOf = (f) => (f.kind === 'option' ? `${f.symbol} ${f.expiry} ${Number(f.strike)} ${f.opt_type}` : f.symbol);

/** Check and shape a batch of fills (pure): { fills, errors }. Any error and nothing is saved. */
export function readFills(body = {}) {
  const rows = Array.isArray(body.fills) ? body.fills : null;
  if (!rows) return { fills: [], errors: ['fills: a list of every fill'] };
  const errors = [];
  const fills = [];
  const seen = new Set();
  rows.forEach((r, i) => {
    const at = `fills[${i}]`;
    const ins = instrument(r);
    if (ins.error) { errors.push(`${at}: ${ins.error}`); return; }
    const id = String(r.id ?? r.fill_id ?? r.execution_id ?? '').trim();
    if (!id) { errors.push(`${at}: id, the broker's execution id (so a fill sent twice is kept once)`); return; }
    if (seen.has(id)) { errors.push(`${at}: id ${id} is in the list twice`); return; }
    seen.add(id);
    const time = Date.parse(r.time ?? r.filled_at ?? '');
    if (!Number.isFinite(time)) { errors.push(`${at}: time, when it filled (ISO, e.g. 2026-12-03T14:31:07-05:00)`); return; }
    let qty = Number(r.quantity);
    let side = lower(r.side);
    if (side.startsWith('b')) side = 'buy'; else if (side.startsWith('s')) side = 'sell';
    else if (Number.isFinite(qty) && qty !== 0) side = qty > 0 ? 'buy' : 'sell';
    else side = null;
    qty = Math.abs(qty);
    if (!side) { errors.push(`${at}: side, buy or sell`); return; }
    if (!(qty > 0)) { errors.push(`${at}: quantity (shares, or contracts)`); return; }
    const price = Number(r.price);
    if (!(price >= 0)) { errors.push(`${at}: price, a share (an option's premium a share, e.g. 1.82)`); return; }
    const fees = num(r.fees ?? r.commission) ?? 0;
    if (!Number.isFinite(fees) || fees < 0) { errors.push(`${at}: fees, in dollars`); return; }
    const effect = lower(r.effect || r.open_close);
    const realized = num(r.realized_pnl ?? r.realized);
    if (realized != null && !Number.isFinite(realized)) { errors.push(`${at}: realized_pnl, a number`); return; }
    fills.push({
      fill_id: id.slice(0, 120), filled_at: new Date(time).toISOString(), trade_date: nyDate(time), ...ins, side, quantity: qty, price, fees: r2(fees),
      effect: effect.startsWith('o') ? 'open' : effect.startsWith('c') ? 'close' : null, realized: realized == null ? null : r2(realized),
      account: r.account ? String(r.account).slice(0, 80) : (body.account ? String(body.account).slice(0, 80) : null),
    });
  });
  return { fills, errors };
}

/** Check and shape the positions at a close (pure): { day, unrealized, account_value, positions, errors }. */
export function readEod(body = {}, now = new Date()) {
  const errors = [];
  const rows = Array.isArray(body.positions) ? body.positions : null;
  if (!rows) return { errors: ['positions: every stock and option line held at the close ([] when nothing)'] };
  const day = body.date ?? body.as_of;
  if (day != null && !ISO.test(String(day))) errors.push('date: YYYY-MM-DD, the trading day these are the close of');
  const positions = [];
  let sum = 0;
  let known = true;
  rows.forEach((r, i) => {
    const at = `positions[${i}]`;
    const ins = instrument(r);
    if (ins.error) { errors.push(`${at}: ${ins.error}`); return; }
    const qty = Number(r.quantity);
    if (!Number.isFinite(qty) || qty === 0) { errors.push(`${at}: quantity (negative = sold/short)`); return; }
    const cost = num(r.avg_cost ?? r.avg_price);
    const mark = num(r.mark ?? r.last ?? r.price);
    let u = num(r.unrealized_pnl ?? r.unrealized);
    if (u == null && Number.isFinite(cost) && Number.isFinite(mark)) u = (mark - cost) * qty * mult(ins.kind);
    if (u != null && !Number.isFinite(u)) { errors.push(`${at}: unrealized_pnl, a number`); return; }
    if (u == null) known = false; else sum += u;
    positions.push({ ...ins, quantity: qty, avg_cost: cost, mark, market_value: num(r.market_value), unrealized: u == null ? null : r2(u) });
  });
  const total = num(body.unrealized_pnl ?? body.unrealized);
  if (total != null && !Number.isFinite(total)) errors.push('unrealized_pnl: the account\'s open P&L, a number');
  if (total == null && !known) errors.push('each position needs unrealized_pnl, or avg_cost and mark; or send the total as unrealized_pnl');
  const av = num(body.account_value);
  if (av != null && !Number.isFinite(av)) errors.push('account_value: a number');
  return { day: day ? String(day) : nyDate(now), unrealized: total != null ? r2(total) : r2(sum), account_value: av, positions, errors };
}

/**
 * The round trips from the fills (pure). Each contract or stock is followed from flat to flat, lots matched first in first out;
 * a fill marked effect "close" with nothing open (its opening fill came before the journal) is a trade of its own, with the
 * broker's realized P&L. An option still open after its expiry closed worthless that day. Returns { trades, realizedByDay }:
 * each trade { key, symbol, kind, opt_type, strike, expiry, direction long|short, opened_at, open_date, closed_at, close_date,
 * status open|closed, expired, quantity, entry, exit, pnl, fees, fills: [ids], why, setup, why_by, hold_days }.
 */
export function roundTrips(fills, asOf = nyDate(new Date())) {
  const sorted = [...fills].sort((a, b) => String(a.filled_at).localeCompare(String(b.filled_at)) || (a.id || 0) - (b.id || 0));
  const books = new Map(); // key → { pos (signed), lots: [{ qty, price, fee }], trade }
  const trades = [];
  const realizedByDay = {};
  const addDay = (d, v) => { realizedByDay[d] = r2((realizedByDay[d] || 0) + v); };
  const start = (f, dir) => {
    const t = { key: keyOf(f), symbol: f.symbol, kind: f.kind, opt_type: f.opt_type, strike: f.strike == null ? null : Number(f.strike), expiry: f.expiry,
      direction: dir > 0 ? 'long' : 'short', opened_at: f.filled_at, open_date: f.trade_date, closed_at: null, close_date: null, status: 'open', expired: false,
      quantity: 0, inQty: 0, inAmt: 0, outQty: 0, outAmt: 0, pnl: 0, fees: 0, fills: [], why: null, setup: null, why_by: null, why_fill: f.id ?? null, why_fill_id: f.fill_id };
    trades.push(t);
    return t;
  };
  const note = (t, f) => { if (!t.why && f.why) { t.why = f.why; t.setup = f.setup || null; t.why_by = f.why_by || null; t.why_fill = f.id ?? null; t.why_fill_id = f.fill_id; } };
  const finish = (t, at, date) => { t.status = 'closed'; t.closed_at = at; t.close_date = date; };

  for (const f of sorted) {
    const key = keyOf(f);
    const m = mult(f.kind);
    const q = f.side === 'buy' ? Number(f.quantity) : -Number(f.quantity);
    const price = Number(f.price);
    const fee = Number(f.fees) || 0;
    let b = books.get(key);
    if (!b) { b = { pos: 0, lots: [], trade: null }; books.set(key, b); }

    // Closing a position that opened before the journal began: the broker's figure is all there is.
    if (b.pos === 0 && f.effect === 'close') {
      const t = start(f, -Math.sign(q));
      t.fills.push(f.fill_id); t.fees = fee; t.quantity = Math.abs(q); t.outQty = Math.abs(q); t.outAmt = price * Math.abs(q);
      t.pnl = f.realized != null ? Number(f.realized) : null; t.unmatched = true;
      finish(t, f.filled_at, f.trade_date);
      if (t.pnl != null) addDay(f.trade_date, t.pnl);
      continue;
    }

    let left = q;
    let feeLeft = fee;
    let realized = 0;
    let closedQty = 0;
    if (b.pos !== 0 && Math.sign(left) !== Math.sign(b.pos)) {
      const t = b.trade;
      const dir = Math.sign(b.pos);
      t.fills.push(f.fill_id);
      while (left !== 0 && b.lots.length) {
        const lot = b.lots[0];
        const take = Math.min(Math.abs(left), lot.qty);
        const lotFee = lot.fee * (take / lot.qty);
        realized += (price - lot.price) * take * m * dir - lotFee;
        lot.fee -= lotFee; lot.qty -= take;
        if (lot.qty <= 1e-9) b.lots.shift();
        left += dir * take; // toward zero
        closedQty += take;
        b.pos -= dir * take;
      }
      const closeFee = fee * (closedQty / Math.abs(q));
      feeLeft = fee - closeFee;
      realized -= closeFee;
      t.outQty += closedQty; t.outAmt += price * closedQty; t.fees += closeFee;
      // The broker's own figure for a closing fill wins when it sends one (whole fill closing, no flip).
      const r = f.realized != null && left === 0 ? Number(f.realized) : realized;
      t.pnl += r;
      addDay(f.trade_date, r);
      if (Math.abs(b.pos) < 1e-9) { b.pos = 0; b.lots = []; finish(t, f.filled_at, f.trade_date); b.trade = null; }
    }
    if (left !== 0) { // opening, adding, or the far side of a flip
      if (!b.trade) b.trade = start(f, Math.sign(left));
      const t = b.trade;
      if (t.fills.at(-1) !== f.fill_id) t.fills.push(f.fill_id);
      b.lots.push({ qty: Math.abs(left), price, fee: feeLeft });
      b.pos += left;
      t.inQty += Math.abs(left); t.inAmt += price * Math.abs(left); t.fees += feeLeft;
      t.quantity = Math.max(t.quantity, Math.abs(b.pos));
      note(t, f);
    }
  }
  // Options left open past their expiry: expired worthless at that day's close.
  for (const [, b] of books) {
    const t = b.trade;
    if (!t || t.kind !== 'option' || !(t.expiry < asOf) || !b.pos) continue;
    const dir = Math.sign(b.pos);
    let r = 0;
    for (const lot of b.lots) r += (0 - lot.price) * lot.qty * 100 * dir - lot.fee;
    t.outQty += Math.abs(b.pos); t.pnl += r; t.expired = true;
    addDay(t.expiry, r);
    finish(t, `${t.expiry}T21:00:00.000Z`, t.expiry);
  }
  for (const t of trades) {
    t.entry = t.inQty ? t.inAmt / t.inQty : null;
    t.exit = t.outQty ? t.outAmt / t.outQty : (t.expired ? 0 : null);
    if (t.expired && t.outAmt === 0) t.exit = 0;
    t.pnl = t.pnl == null ? null : r2(t.pnl);
    t.fees = r2(t.fees);
    t.hold_days = t.close_date ? Math.round((Date.parse(t.close_date) - Date.parse(t.open_date)) / 864e5) : null;
    t.structure = structureOf(t);
    for (const k of ['inQty', 'inAmt', 'outQty', 'outAmt']) delete t[k];
  }
  return { trades, realizedByDay };
}

/**
 * What was held at a day's close, from the journal's fills (pure). #477/#480 (Dec 15, Jake to Vince: "So fix it"): the day view
 * showed positions: [] for Dec 11 and Dec 14 because it only ever read the bot's close (trade_days), which never came, while the
 * same day's opened[] listed NVDA, AAPL and two spreads still open. Each stock or contract is followed from flat through the fills
 * up to that day, lots first in first out, as roundTrips does; a closing fill with nothing open (opened before the journal) is left
 * out; an option past its expiry is gone (one expiring that day was held into the close). Each contract is its own line, keyed by
 * strike, type and expiry, so a spread closed earlier on the same stock never hides a new one.
 * Returns [{ key, symbol, kind, opt_type, strike, expiry, direction, quantity (negative = sold), entry (a share, US$), opened }].
 */
export function positionsAt(fills, date) {
  const sorted = fills.filter((f) => f.trade_date <= date)
    .sort((a, b) => String(a.filled_at).localeCompare(String(b.filled_at)) || (a.id || 0) - (b.id || 0));
  // Wealthsimple's email gives a spread one net price, kept on the leg the cash follows, with 0 on the other ("<email>:1", "<email>:2").
  // That 0 is known, not missing (Dec 22: a spread entered with its price still said it had none).
  const orderOf = (f) => (/^(.+):\d+$/.exec(String(f.fill_id || '')) || [])[1] || null;
  const priced = new Set(sorted.filter((f) => f.kind === 'option' && Number(f.price) > 0 && f.source !== 'ledger').map(orderOf).filter(Boolean));
  const books = new Map(); // key → { f, pos (signed), lots: [{ qty, price, net }], opened }
  for (const f of sorted) {
    const key = keyOf(f);
    let b = books.get(key);
    if (!b) { b = { f, pos: 0, lots: [], opened: null }; books.set(key, b); }
    const q = f.side === 'buy' ? Number(f.quantity) : -Number(f.quantity);
    if (b.pos === 0 && f.effect === 'close') continue;
    let left = q;
    if (b.pos !== 0 && Math.sign(left) !== Math.sign(b.pos)) {
      const dir = Math.sign(b.pos);
      while (left !== 0 && b.lots.length) {
        const lot = b.lots[0];
        const take = Math.min(Math.abs(left), lot.qty);
        lot.qty -= take;
        if (lot.qty <= 1e-9) b.lots.shift();
        left += dir * take;
        b.pos -= dir * take;
      }
      if (Math.abs(b.pos) < 1e-9) { b.pos = 0; b.lots = []; b.opened = null; }
    }
    if (left !== 0) {
      if (b.pos === 0) { b.opened = f.trade_date; b.f = f; }
      b.lots.push({ qty: Math.abs(left), price: Number(f.price), net: priced.has(orderOf(f)) });
      b.pos += left;
    }
  }
  const out = [];
  for (const [key, b] of books) {
    if (!b.pos || (b.f.kind === 'option' && b.f.expiry < date)) continue;
    const qty = b.lots.reduce((t, l) => t + l.qty, 0);
    const entry = qty ? b.lots.reduce((t, l) => t + l.qty * l.price, 0) / qty : null;
    out.push({ key, symbol: b.f.symbol, kind: b.f.kind, opt_type: b.f.opt_type, strike: b.f.strike == null ? null : Number(b.f.strike), expiry: b.f.expiry,
      direction: b.pos > 0 ? 'long' : 'short', quantity: b.pos, entry: entry == null ? null : Math.round(entry * 10000) / 10000, opened: b.opened,
      ...(b.f.kind === 'option' && b.lots.every((l) => l.net) ? { net_priced: true } : {}) });
  }
  return out.sort((a, b) => a.symbol.localeCompare(b.symbol) || (a.kind === b.kind ? 0 : a.kind === 'stock' ? -1 : 1) || String(a.expiry).localeCompare(String(b.expiry))
    || (a.strike || 0) - (b.strike || 0));
}

export const structureOf = (t) => (t.kind === 'stock' ? (t.direction === 'long' ? 'Stock' : 'Short stock')
  : `${t.direction === 'long' ? 'Long' : 'Short'} ${t.opt_type}`);
const holdBucket = (d) => (d == null ? null : d === 0 ? 'Same day' : d <= 7 ? '1–7 days' : d <= 30 ? '8–30 days' : 'Over 30 days');

/** The order a trade's opening fill came in on: a spread's legs share it ("<order>:1", "<order>:2"). Null for a lone fill. */
const openOrder = (t) => (/^(.+):\d+$/.exec(String(t.fills?.[0] || '')) || [])[1] || null;
/** What a spread is called: "Put credit spread", "Call debit spread", "Iron condor", … Credit or debit by the cash at the opening. */
const spreadName = (legs) => {
  const types = new Set(legs.map((t) => t.opt_type));
  const type = types.size === 1 ? legs[0].opt_type : null;
  const cap = (x) => x.replace(/^./, (c) => c.toUpperCase());
  if (new Set(legs.map((t) => t.direction)).size === 1) return cap(`${legs[0].direction} ${type ? `${type}s` : new Set(legs.map((t) => t.strike)).size === 1 ? 'straddle' : 'strangle'}`);
  if (legs.length === 4 && types.size === 2) return 'Iron condor';
  if (new Set(legs.map((t) => t.expiry)).size > 1) return cap(`${type ? `${type} ` : ''}calendar`);
  const cash = legs.reduce((s, t) => s + (t.direction === 'short' ? 1 : -1) * (t.entry || 0) * t.quantity, 0);
  const way = Math.abs(cash) < 1e-9 ? '' : cash > 0 ? 'credit ' : 'debit ';
  return cap(`${type ? `${type} ` : ''}${way}${legs.length > 2 && !type ? 'combination' : 'spread'}`);
};

/**
 * The trades as he placed them (pure). #599 (Dec 29): roundTrips follows each contract by itself, so the stats counted every leg
 * of a spread as a trade of its own, with its win rate and expectancy worked out on halves of trades. Option legs opened on one
 * order and on the same stock are one trade, its P&L theirs added together; it's closed when its last leg is, so a spread with a
 * leg still open isn't counted yet. Stock and single contracts pass through as they are.
 */
export function wholeTrades(trades) {
  const groups = new Map();
  for (const t of trades) {
    const order = t.kind === 'option' && !t.unmatched ? openOrder(t) : null;
    const k = order ? `${order}|${t.symbol}` : t;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(t);
  }
  return [...groups.values()].map((legs) => {
    if (legs.length === 1) return legs[0];
    const told = legs.find((t) => t.why) || legs[0];
    const open = legs.some((t) => t.status !== 'closed');
    const last = legs.reduce((a, t) => (String(t.closed_at || '') > String(a.closed_at || '') ? t : a));
    return { ...legs[0], key: legs.map((t) => t.key).join(' / '), structure: spreadName(legs), opt_type: null, strike: null, direction: null, entry: null, exit: null,
      status: open ? 'open' : 'closed', closed_at: open ? null : last.closed_at, close_date: open ? null : last.close_date, hold_days: open ? null : last.hold_days,
      pnl: legs.some((t) => t.pnl == null) ? null : r2(legs.reduce((s, t) => s + t.pnl, 0)), fees: r2(legs.reduce((s, t) => s + t.fees, 0)),
      quantity: Math.max(...legs.map((t) => t.quantity)), expired: legs.every((t) => t.expired), fills: [...new Set(legs.flatMap((t) => t.fills))],
      why: told.why, setup: told.setup, why_by: told.why_by, why_fill: told.why_fill, why_fill_id: told.why_fill_id,
      legs: legs.map((t) => ({ key: t.key, direction: t.direction, quantity: t.quantity, entry: t.entry, exit: t.exit, pnl: t.pnl })) };
  });
}

/** Win rate, average win and loss, profit factor, expectancy (pure). */
export function stats(trades) {
  const done = trades.filter((t) => t.status === 'closed' && t.pnl != null);
  const wins = done.filter((t) => t.pnl > 0);
  const losses = done.filter((t) => t.pnl < 0);
  const sum = (a) => a.reduce((s, t) => s + t.pnl, 0);
  const won = sum(wins); const lost = -sum(losses);
  const holds = done.map((t) => t.hold_days).filter((d) => d != null);
  return {
    trades: done.length, net: r2(won - lost), wins: wins.length, losses: losses.length,
    win_rate: done.length ? wins.length / done.length : null,
    avg_win: wins.length ? r2(won / wins.length) : null, avg_loss: losses.length ? r2(-lost / losses.length) : null,
    profit_factor: lost > 0 ? Math.round((won / lost) * 100) / 100 : null,
    expectancy: done.length ? r2((won - lost) / done.length) : null,
    best: done.length ? done.reduce((a, t) => (t.pnl > a.pnl ? t : a)) : null,
    worst: done.length ? done.reduce((a, t) => (t.pnl < a.pnl ? t : a)) : null,
    avg_hold: holds.length ? Math.round((holds.reduce((a, d) => a + d, 0) / holds.length) * 10) / 10 : null,
  };
}

/** Closed trades grouped by a label, each group's stats, best net first (pure). */
export function groupStats(trades, labelOf) {
  const g = new Map();
  for (const t of trades) {
    if (t.status !== 'closed' || t.pnl == null) continue;
    const k = labelOf(t);
    if (!k) continue;
    if (!g.has(k)) g.set(k, []);
    g.get(k).push(t);
  }
  return [...g].map(([label, ts]) => { const s = stats(ts); return { label, trades: s.trades, net: s.net, win_rate: s.win_rate, expectancy: s.expectancy }; })
    .sort((a, b) => b.net - a.net);
}

/** Each day's P&L (pure): realized, the change in unrealized since the close before, and the two together. */
export function dailyPnl(realizedByDay, closes) {
  const ds = [...closes].sort((a, b) => a.day.localeCompare(b.day));
  const days = new Set([...Object.keys(realizedByDay), ...ds.map((c) => c.day)]);
  const out = {};
  for (const d of [...days].sort()) {
    const close = ds.find((c) => c.day === d) || null;
    const before = [...ds].reverse().find((c) => c.day < d && c.unrealized != null) || null;
    const realized = realizedByDay[d] || 0;
    const u = close?.unrealized ?? null;
    const change = u != null && before ? r2(u - before.unrealized) : null;
    out[d] = { date: d, realized: r2(realized), unrealized: u, unrealized_change: change, pnl: r2(realized + (change || 0)), account_value: close?.account_value ?? null };
  }
  return out;
}

// ---------- the database ----------
const FILL_COLS = 'id, fill_id, filled_at, trade_date, symbol, kind, opt_type, strike, expiry, side, quantity, price, fees, effect, realized, account, why, setup, why_by, why_at, sent_by, void_reason, voided_by, voided_at';
const shapeFill = (r) => ({ ...r, filled_at: new Date(r.filled_at).toISOString(), trade_date: toISODate(r.trade_date), expiry: r.expiry ? toISODate(r.expiry) : null,
  strike: r.strike == null ? null : Number(r.strike), quantity: Number(r.quantity), price: Number(r.price), fees: Number(r.fees), realized: r.realized == null ? null : Number(r.realized) });
const shapeDay = (r) => ({ day: toISODate(r.day), unrealized: r.unrealized == null ? null : Number(r.unrealized), account_value: r.account_value == null ? null : Number(r.account_value),
  positions: r.positions, eod_at: r.eod_at, judgement: r.judgement, grade: r.grade, judged_by: r.judged_by, judged_at: r.judged_at });
const bad = (msg) => Object.assign(new Error(msg), { status: 422 });

export async function saveFills(body, { by = null } = {}) {
  const { fills, errors } = readFills(body);
  if (errors.length) throw bad(`Nothing saved. Fix these and send the fills again: ${errors.join('; ')}`);
  let added = 0; let updated = 0;
  for (const f of fills) {
    const { rows: [r] } = await pool.query(
      `INSERT INTO trade_fills (fill_id, filled_at, trade_date, symbol, kind, opt_type, strike, expiry, side, quantity, price, fees, effect, realized, account, sent_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       ON CONFLICT (fill_id) DO UPDATE SET filled_at = EXCLUDED.filled_at, trade_date = EXCLUDED.trade_date, symbol = EXCLUDED.symbol, kind = EXCLUDED.kind,
         opt_type = EXCLUDED.opt_type, strike = EXCLUDED.strike, expiry = EXCLUDED.expiry, side = EXCLUDED.side, quantity = EXCLUDED.quantity, price = EXCLUDED.price,
         fees = EXCLUDED.fees, effect = EXCLUDED.effect, realized = EXCLUDED.realized, account = EXCLUDED.account, sent_by = EXCLUDED.sent_by
       RETURNING (xmax = 0) AS inserted`,
      [f.fill_id, f.filled_at, f.trade_date, f.symbol, f.kind, f.opt_type, f.strike, f.expiry, f.side, f.quantity, f.price, f.fees, f.effect, f.realized, f.account, by]);
    if (r.inserted) added += 1; else updated += 1;
  }
  return { added, updated, days: [...new Set(fills.map((f) => f.trade_date))].sort() };
}

export async function saveEod(body, { by = null, now = new Date() } = {}) {
  const e = readEod(body, now);
  if (e.errors.length) throw bad(`Nothing saved. Fix these and send the close again: ${e.errors.join('; ')}`);
  await pool.query(
    `INSERT INTO trade_days (day, unrealized, account_value, positions, eod_at, eod_by) VALUES ($1, $2, $3, $4, now(), $5)
     ON CONFLICT (day) DO UPDATE SET unrealized = EXCLUDED.unrealized, account_value = EXCLUDED.account_value, positions = EXCLUDED.positions, eod_at = now(), eod_by = EXCLUDED.eod_by`,
    [e.day, e.unrealized, e.account_value, JSON.stringify(e.positions), by]);
  return { day: e.day, unrealized: e.unrealized, positions: e.positions.length };
}

/** Why a trade was taken (Moretti or Claude), on its opening fill: { fill_id or id, why, setup?, by }. */
export async function setWhy(body = {}) {
  const why = String(body.why || '').trim();
  if (!why) throw bad('why: the reason the trade was taken, in words');
  const setup = body.setup ? String(body.setup).trim().slice(0, 60) : null;
  const by = String(body.by || '').trim().slice(0, 60) || null;
  const { rows: [r] } = await pool.query(
    `UPDATE trade_fills SET why = $3, setup = $4, why_by = $5, why_at = now() WHERE ($1::text IS NOT NULL AND fill_id = $1) OR ($2::int IS NOT NULL AND id = $2) RETURNING ${FILL_COLS}`,
    [body.fill_id != null ? String(body.fill_id) : null, Number.isInteger(Number(body.id)) && body.id != null ? Number(body.id) : null, why.slice(0, 4000), setup, by]);
  if (!r) throw Object.assign(new Error('No such fill: give the fill_id the bot sent (or the journal\'s id)'), { status: 404 });
  return shapeFill(r);
}

/** A day judged (Moretti): { date, judgement, grade?, by }. */
export async function setJudgement(body = {}) {
  const day = String(body.date || '');
  if (!ISO.test(day)) throw bad('date: YYYY-MM-DD, the trading day judged');
  const text = String(body.judgement || '').trim();
  if (!text) throw bad('judgement: what went right and wrong that day, in words');
  const grade = body.grade ? String(body.grade).trim().toUpperCase().slice(0, 3) : null;
  if (grade && !/^[A-F][+-]?$/.test(grade)) throw bad('grade: A to F (A+, B-, …), or leave it out');
  const by = String(body.by || '').trim().slice(0, 60) || null;
  await pool.query(
    `INSERT INTO trade_days (day, judgement, grade, judged_by, judged_at) VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (day) DO UPDATE SET judgement = EXCLUDED.judgement, grade = EXCLUDED.grade, judged_by = EXCLUDED.judged_by, judged_at = now()`,
    [day, text.slice(0, 8000), grade, by]);
  return { date: day, grade, by };
}

/**
 * Fills that may be one execution sent twice (pure). #499 (Dec 16): the UBER Dec 31 65/66 call spread stayed open after both legs
 * were closed Dec 15 (2 contracts each), because the journal held more opening contracts than he traded; the spread was entered by
 * hand from the broker's email (Dec 10, #410) and the bot can post the same email under its own ids. Same contract, side, quantity,
 * price, effect and day under different ids: flagged, never merged or dropped here (two real fills can look alike), for Vince or
 * Andrew to set one aside. Returns [{ key, side, quantity, price, trade_date, fills: [{ id, fill_id, filled_at, sent_by }] }].
 */
export function likelyDuplicates(fills) {
  const groups = new Map();
  for (const f of fills) {
    const k = [keyOf(f), f.side, Number(f.quantity), Number(f.price), f.effect || '', f.trade_date].join('|');
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(f);
  }
  return [...groups.values()].filter((g) => new Set(g.map((f) => f.fill_id)).size > 1).map((g) => ({
    key: keyOf(g[0]), side: g[0].side, quantity: Number(g[0].quantity), price: Number(g[0].price), trade_date: g[0].trade_date,
    fills: g.map((f) => ({ id: f.id ?? null, fill_id: f.fill_id, filled_at: f.filled_at, sent_by: f.sent_by ?? null })),
  }));
}

/**
 * Set a fill aside, or put it back (#499): { fill_id | id, reason, by } or { fill_id | id, restore: true, by }. The row is kept
 * whole; a fill set aside is left out of the round trips, positions, P&L and the book until it is put back. A fill sent again with
 * the same id stays as it was set.
 */
export async function setAside(body = {}) {
  const restore = body.restore === true || body.restore === 'true';
  const reason = String(body.reason || '').trim();
  if (!restore && !reason) throw bad('reason: why this fill is set aside, e.g. "the Dec 10 UBER 65 call entered twice: same as fill 1a2b:0"');
  const by = String(body.by || '').trim().slice(0, 60) || null;
  const { rows: [r] } = await pool.query(
    `UPDATE trade_fills SET void_reason = $3, voided_by = $4, voided_at = CASE WHEN $3::text IS NULL THEN NULL ELSE now() END
     WHERE ($1::text IS NOT NULL AND fill_id = $1) OR ($2::int IS NOT NULL AND id = $2) RETURNING ${FILL_COLS}`,
    [body.fill_id != null ? String(body.fill_id) : null, Number.isInteger(Number(body.id)) && body.id != null ? Number(body.id) : null,
      restore ? null : reason.slice(0, 1000), restore ? null : by]);
  if (!r) throw Object.assign(new Error('No such fill: give the fill_id the bot sent (or the journal\'s id)'), { status: 404 });
  return shapeFill(r);
}

async function load() {
  const [{ rows: f }, { rows: d }] = await Promise.all([
    pool.query(`SELECT ${FILL_COLS} FROM trade_fills ORDER BY filled_at, id`),
    pool.query('SELECT * FROM trade_days ORDER BY day'),
  ]);
  const all = f.map(shapeFill);
  const fills = all.filter((x) => !x.void_reason);
  const days = d.map(shapeDay);
  const { trades, realizedByDay } = roundTrips(fills);
  return { fills, setAsideFills: all.filter((x) => x.void_reason), days, trades, daily: dailyPnl(realizedByDay, days) };
}

/** A month of days for the calendar: { month, days: [...], totals }. */
export async function calendar(month) {
  const m = /^\d{4}-\d{2}$/.test(String(month || '')) ? month : nyDate(new Date()).slice(0, 7);
  const { fills, days, daily } = await load();
  const out = Object.values(daily).filter((x) => x.date.startsWith(m)).map((x) => {
    const d = days.find((y) => y.day === x.date);
    return { ...x, fills: fills.filter((f) => f.trade_date === x.date).length, grade: d?.grade || null, judged: !!d?.judgement };
  });
  for (const d of days) if (d.day.startsWith(m) && d.judgement && !out.some((x) => x.date === d.day)) out.push({ date: d.day, realized: 0, unrealized: null, unrealized_change: null, pnl: 0, fills: 0, grade: d.grade, judged: true });
  out.sort((a, b) => a.date.localeCompare(b.date));
  const all = Object.keys(daily).sort();
  return {
    month: m, days: out,
    totals: { realized: r2(out.reduce((a, x) => a + x.realized, 0)), pnl: r2(out.reduce((a, x) => a + x.pnl, 0)), green: out.filter((x) => x.pnl > 0).length, red: out.filter((x) => x.pnl < 0).length },
    first: all[0]?.slice(0, 7) || null, last: all.at(-1)?.slice(0, 7) || null,
  };
}

/** A stock's close on a day (Yahoo's daily closes; today's is the price so far), or null. */
export async function stockClose(symbol, date) {
  const back = (Date.now() - Date.parse(`${date}T12:00:00Z`)) / 864e5 > 80 ? 260 : 60;
  const bar = (await history(symbol, back)).find((x) => x.date === date);
  return bar ? bar.close : null;
}
const ledgerValue = async (date) => {
  const { wealthsimpleLedger } = await import('./options/wsLedger.js');
  return (await wealthsimpleLedger()).days?.find((x) => x.date === date)?.value ?? null;
};

/** Every position still open now, from the journal's fills (the trading book's own check on the broker snapshot, #480). */
export async function openPositions(date = nyDate(new Date())) {
  return positionsAt(await journalFills(), date);
}
/** The journal's fills, less those set aside (#499). */
export async function journalFills() {
  const { rows } = await pool.query(`SELECT ${FILL_COLS} FROM trade_fills WHERE void_reason IS NULL ORDER BY filled_at, id`);
  return rows.map(shapeFill);
}

/**
 * One day: its P&L, fills, the trades opened and closed, what was held at the close, and the judgement. The positions are the
 * journal's own (positionsAt, #477), each with the bot's mark at the close when it sent one, else a stock's daily close; an option
 * with no mark has no price and no P&L (never modelled here). The day's open P&L is the bot's figure, else the sum of the lines
 * when every one has a price. The account value is the bot's, else the Wealthsimple ledger's for that day (#398's plain ledger).
 * Money in US$ as the account is, with the C$ beside it at the app's one rate (#411).
 */
export async function dayView(date, { closeOf = stockClose, ledger = ledgerValue, fx = () => usdCad({ keep: false }) } = {}) {
  if (!ISO.test(String(date || ''))) throw bad('date: YYYY-MM-DD');
  const { fills, setAsideFills, days, trades, daily } = await load();
  const d = days.find((x) => x.day === date);
  const eod = Array.isArray(d?.positions) ? d.positions : [];
  const positions = [];
  for (const p of positionsAt(fills, date)) {
    const e = eod.find((x) => keyOf(x) === p.key);
    let mark = e?.mark ?? null;
    let src = mark != null ? 'close' : null;
    if (mark == null && p.kind === 'stock') {
      mark = await Promise.resolve().then(() => closeOf(p.symbol, date)).catch(() => null);
      if (mark != null) src = 'daily_close';
    }
    const u = e?.unrealized ?? (mark != null && p.entry != null ? r2((mark - p.entry) * p.quantity * mult(p.kind)) : null);
    positions.push({ ...p, avg_cost: p.entry, mark: mark == null ? null : Number(mark), price_source: src, unrealized: u, market_value: e?.market_value ?? null, source: 'journal' });
  }
  // A line at the bot's close the journal doesn't hold (opened before the journal began) is kept as the bot sent it.
  for (const e of eod) if (!positions.some((p) => p.key === keyOf(e))) positions.push({ ...e, key: keyOf(e), price_source: e.mark != null ? 'close' : null, source: 'close' });
  const base = daily[date] || { realized: 0, unrealized: null, unrealized_change: null, pnl: 0, account_value: null };
  let unrealized = base.unrealized;
  let unrealizedSource = unrealized != null ? 'close' : null;
  if (unrealized == null && positions.length && positions.every((p) => p.unrealized != null)) {
    unrealized = r2(positions.reduce((t, p) => t + p.unrealized, 0));
    unrealizedSource = 'positions';
  }
  let account = base.account_value ?? null;
  let accountSource = account != null ? 'close' : null;
  if (account == null) {
    account = await Promise.resolve().then(() => ledger(date)).catch(() => null);
    if (account != null) accountSource = 'ledger';
  }
  const rate = Number((await Promise.resolve().then(fx).catch(() => null))?.rate) || null;
  const cad = (n) => (rate ? convert(n, 'USD', 'CAD', rate) : null);
  return {
    date, ...base, unrealized, unrealized_source: unrealizedSource, account_value: account, account_value_source: accountSource,
    fills: fills.filter((f) => f.trade_date === date),
    set_aside: setAsideFills.filter((f) => f.trade_date === date),
    // Same fill twice under two ids, on this day or on the opening day of a position still held at its close (#499)
    possible_duplicates: likelyDuplicates(fills).filter((g) => g.trade_date === date || positions.some((p) => p.key === g.key && p.source === 'journal')),
    closed: trades.filter((t) => t.close_date === date),
    opened: trades.filter((t) => t.open_date === date && t.close_date !== date),
    positions: positions.map((p) => ({ ...p, unrealized_cad: cad(p.unrealized) })),
    currency: 'USD', usd_cad: rate,
    cad: rate ? { realized: cad(base.realized), unrealized: cad(unrealized), pnl: cad(base.pnl), account_value: cad(account) } : null,
    judgement: d?.judgement ? { text: d.judgement, grade: d.grade, by: d.judged_by, at: d.judged_at } : null,
  };
}

/** The journal: the stats, what worked and what didn't by setup, structure, stock and holding time, the trades, the judgements. */
export async function journal({ from = null, to = null } = {}) {
  from = ISO.test(String(from || '')) ? from : null;
  to = ISO.test(String(to || '')) ? to : null;
  const { fills, trades, days } = await load();
  const inRange = (t) => (t.status !== 'closed' || ((!from || t.close_date >= from) && (!to || t.close_date <= to)));
  const ts = trades.filter(inRange);
  const closed = ts.filter((t) => t.status === 'closed').sort((a, b) => String(b.closed_at).localeCompare(String(a.closed_at)));
  const whole = wholeTrades(trades).filter(inRange); // a spread is one trade in every figure; closed and open below stay leg by leg
  return {
    from, to, stats: stats(whole),
    by_setup: groupStats(whole, (t) => t.setup || (t.why ? 'No setup named' : 'No note yet')),
    by_structure: groupStats(whole, (t) => t.structure),
    by_symbol: groupStats(whole, (t) => t.symbol),
    by_hold: groupStats(whole, (t) => holdBucket(t.hold_days)),
    closed, open: ts.filter((t) => t.status === 'open'),
    unexplained: wholeTrades(trades).filter((t) => !t.why && !t.unmatched).map((t) => ({ key: t.key, open_date: t.open_date, fill_id: t.why_fill_id })),
    possible_duplicates: likelyDuplicates(fills),
    judgements: days.filter((d) => d.judgement && (!from || d.day >= from) && (!to || d.day <= to)).reverse()
      .map((d) => ({ date: d.day, text: d.judgement, grade: d.grade, by: d.judged_by })),
  };
}

/** The account's real size (Dec 5: Andrew's markets panel showed Wealthsimple at the Trading book's default US$17,700 plus the open
 *  spreads' P&L, which no closed trade ever changed). The broker's own account value at its latest close when the bot sent one, and
 *  the realized P&L by day, so a size he set by hand can be carried forward by the trades closed since. */
export async function accountNow() {
  const { days, daily } = await load();
  const close = [...days].reverse().find((d) => d.account_value != null) || null;
  const realizedByDay = Object.fromEntries(Object.values(daily).map((x) => [x.date, x.realized]));
  return { close: close ? { value: close.account_value, date: close.day } : null, realizedByDay };
}
