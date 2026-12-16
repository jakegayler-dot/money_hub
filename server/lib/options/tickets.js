// The spread desk (Jake, Dec 6: "I want to set up a fairly well constrained trading agent for me, all it does is manage a small
// account selling option spreads using the system we have established"; his picks: Vince Moretti runs it, and it stays on
// Wealthsimple, which has no trading API, so every order is a ticket he places himself, on Wealthsimple's live prices).
//
// Vince proposes tickets (through Andrew, POST /api/sentinel/actions/trading/tickets). Every one is checked here, in code, against
// the desk's limits and the book's caps; a ticket that breaks one is refused and kept as 'refused' (the log of every decision).
// A ticket names the exact spread, contracts and a limit: open, the least credit a share he takes; close, the most debit he pays.
// It is good for the trading day it was made on. Jake approves it (his tap: here, or Approve under Vince's reply in Andrew) and
// places it in Wealthsimple only if the live price meets the limit; his fills come back through the bot and fill the ticket.
// Paper mode: an approved ticket fills at its limit on paper; paper positions are closed by close tickets or settled at expiry
// from the stock's close; nothing goes to Wealthsimple. Closing is always allowed (it only takes risk off); opening needs the desk
// on and every limit set. Money Hub never trades.
import { pool, getSetting } from '../../db.js';
import { bookSettings, capCheck, sectorOf, tradingBook } from './book.js';
import { days, history } from './market.js';
import { daysTo, isTradingDay } from './strategy.js';
import { nyDate, accountNow } from '../trading.js';
import { nextEarnings, inside } from './earnings.js';
import { toISODate } from '../dates.js';
import { volReading, premiumPct, realizedFor, screen } from './vol.js';

const KEY = 'spread_desk';
const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
export const KINDS = ['put_credit_spread', 'call_credit_spread', 'iron_condor'];
const LABEL = { put_credit_spread: 'put credit spread', call_credit_spread: 'call credit spread', iron_condor: 'iron condor' };

// Nothing is assumed for him: every limit starts unset and opening waits until he sets them all (the page says which).
export const DESK_DEFAULTS = { on: false, mode: 'paper', symbols: [], dte_min: null, dte_max: null, short_otm_pct: null, width_max: null,
  min_credit_pct: null, max_open: null, max_contracts: null, daily_loss_usd: null, weekly_loss_usd: null, no_earnings: true,
  vol_premium_pct: null, rv_days: 20 }; // the edge (Dec 6, vol.js): implied over realized, his least premium
export const REQUIRED = { vol_premium_pct: "least volatility premium: the sold strike's implied volatility over the stock's realized (%)", symbols: 'the stocks it may trade', dte_min: 'fewest days to expiry', dte_max: 'most days to expiry', short_otm_pct: 'how far out of the money the sold strike must be (%)',
  width_max: 'widest spread (US$ between strikes)', min_credit_pct: 'least credit, as % of the width', max_open: 'most positions open at once',
  max_contracts: 'most contracts a ticket', daily_loss_usd: 'loss in a day that stops new trades (US$)', weekly_loss_usd: 'loss in a week that stops new trades (US$)' };

export async function deskSettings() {
  const s = await getSetting(KEY, {});
  return { ...DESK_DEFAULTS, ...(s && typeof s === 'object' ? s : {}) };
}
export const missingLimits = (d) => Object.keys(REQUIRED).filter((k) => (k === 'symbols' ? !(d.symbols || []).length : d[k] == null));

export async function saveDesk(c = {}) {
  const s = await deskSettings();
  const bad = (m) => { throw Object.assign(new Error(m), { status: 422 }); };
  const n = (k, lo, hi, int = false) => {
    if (!(k in c)) return;
    if (c[k] === null || c[k] === '') { s[k] = null; return; }
    const v = Number(c[k]);
    if (!(v >= lo && v <= hi) || (int && !Number.isInteger(v))) bad(`${REQUIRED[k] || k}: ${lo} to ${hi}${int ? ', whole' : ''}`);
    s[k] = v;
  };
  if ('on' in c) s.on = !!c.on;
  if ('mode' in c) { if (!['paper', 'live'].includes(c.mode)) bad('mode is paper or live'); s.mode = c.mode; }
  if ('no_earnings' in c) s.no_earnings = !!c.no_earnings;
  if ('symbols' in c) {
    if (!Array.isArray(c.symbols)) bad('symbols is a list');
    s.symbols = [...new Set(c.symbols.map((x) => String(x || '').trim().toUpperCase()).filter((x) => /^[A-Z]{1,6}$/.test(x)))].slice(0, 20);
  }
  n('dte_min', 0, 365, true); n('dte_max', 0, 365, true); n('short_otm_pct', 0, 50); n('width_max', 0.5, 100); n('min_credit_pct', 1, 99);
  n('vol_premium_pct', 0, 500); n('rv_days', 5, 120, true); n('max_open', 1, 50, true); n('max_contracts', 1, 100, true); n('daily_loss_usd', 1, 1e6); n('weekly_loss_usd', 1, 1e6);
  if (s.dte_min != null && s.dte_max != null && s.dte_min > s.dte_max) bad('fewest days to expiry is more than the most');
  if (s.on && s.mode === 'live' && missingLimits(s).length) bad(`Set every limit before trading live: ${missingLimits(s).map((k) => REQUIRED[k]).join('; ')}`);
  await pool.query(`INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2`, [KEY, JSON.stringify(s)]);
  return s;
}

/** The legs as a spread of the kind named (pure): { legs, width (US$, the wider side), sides } or throws. */
export function shapeOf(kind, legsIn = []) {
  const bad = (m) => { throw Object.assign(new Error(m), { status: 422 }); };
  if (!KINDS.includes(kind)) bad(`Only the brief's core structures: ${KINDS.map((k) => LABEL[k]).join(', ')}`);
  const legs = (Array.isArray(legsIn) ? legsIn : []).map((l) => ({ type: String(l.type || '').toLowerCase(), side: String(l.side || '').toLowerCase(), strike: Number(l.strike) }));
  if (legs.some((l) => !['put', 'call'].includes(l.type) || !['short', 'long'].includes(l.side) || !(l.strike > 0))) bad('Each leg: type put|call, side short|long, strike');
  const side = (type) => {
    const s = legs.filter((l) => l.type === type && l.side === 'short'); const b = legs.filter((l) => l.type === type && l.side === 'long');
    if (s.length !== 1 || b.length !== 1) bad(`A ${type} spread is one sold and one bought ${type}`);
    const short = s[0].strike; const long = b[0].strike;
    if (type === 'put' ? !(long < short) : !(long > short)) bad(`The bought ${type} must be further out of the money than the sold one`);
    return { type, short, long, width: r2(Math.abs(short - long)) };
  };
  const want = kind === 'iron_condor' ? ['put', 'call'] : [kind.startsWith('put') ? 'put' : 'call'];
  if (legs.length !== want.length * 2) bad(`A ${LABEL[kind]} has ${want.length * 2} legs`);
  const sides = want.map(side);
  if (kind === 'iron_condor' && !(sides[0].short < sides[1].short)) bad('The sold put must be below the sold call');
  return { legs, width: Math.max(...sides.map((x) => x.width)), sides };
}

/** The most an open ticket can lose (pure): the wider side less the least credit, a share, ×100 × contracts. */
export const ticketMaxLoss = (width, minCredit, contracts) => r2(Math.max(0, width - minCredit) * 100 * contracts);

/**
 * Every rule an opening ticket must pass (pure). t: { symbol, kind, expiry, contracts, limit_price, width, sides, max_loss }.
 * ctx: { desk, book (book settings), price, today, groups (the risk already on: [{ symbol, sector, structures: [{ max_loss, label, expiry }] }]),
 * open_count, realized_today, realized_week, earnings ({date,time} or null), trading_day }.
 * Returns [{ rule, ok, text }].
 */
export function openChecks(t, ctx) {
  const d = ctx.desk; const out = [];
  const add = (rule, ok, text) => out.push({ rule, ok: !!ok, text });
  const missing = missingLimits(d);
  add('desk', d.on, d.on ? 'The desk is on.' : 'The desk is off (his switch): no new trades.');
  add('limits', !missing.length, missing.length ? `Not set yet: ${missing.map((k) => REQUIRED[k]).join('; ')}.` : 'Every limit is set.');
  if (missing.length) return out;
  add('trading_day', ctx.trading_day, ctx.trading_day ? 'A trading day.' : 'The market is shut today.');
  add('symbol', d.symbols.includes(t.symbol), d.symbols.includes(t.symbol) ? `${t.symbol} is on the desk's list.` : `${t.symbol} isn't on the desk's list (${d.symbols.join(', ')}).`);
  const blocked = (ctx.book.blocks || []).find((b) => b.symbol === t.symbol && b.until >= ctx.today);
  add('blocked', !blocked, blocked ? `${t.symbol} is blocked until ${blocked.until} (${blocked.why || 'superficial loss'}).` : 'Not blocked.');
  const dte = Math.round(daysTo(t.expiry, ctx.now || new Date()));
  add('dte', dte >= d.dte_min && dte <= d.dte_max, `${dte} days to expiry (allowed ${d.dte_min} to ${d.dte_max}).`);
  add('contracts', t.contracts >= 1 && t.contracts <= d.max_contracts, `${t.contracts} contract${t.contracts === 1 ? '' : 's'} (most ${d.max_contracts}).`);
  add('width', t.width <= d.width_max, `US$${t.width} wide (widest ${d.width_max}).`);
  const least = r2((t.width * d.min_credit_pct) / 100);
  add('credit', t.limit_price >= least, `Least credit US$${t.limit_price} a share; the desk needs at least ${d.min_credit_pct}% of the width, US$${least}.`);
  if (!(ctx.price > 0)) add('price', false, `No price for ${t.symbol} right now, so how far out of the money can't be checked.`);
  else for (const s of t.sides) {
    const pct = r2(s.type === 'put' ? ((ctx.price - s.short) / ctx.price) * 100 : ((s.short - ctx.price) / ctx.price) * 100);
    add(`otm_${s.type}`, pct >= d.short_otm_pct, `The sold ${s.short} ${s.type} is ${pct}% out of the money (at least ${d.short_otm_pct}%; ${t.symbol} at ${r2(ctx.price)}).`);
  }
  // The strategy (Jake, Dec 6: "selling option spreads on options that show a premium over the stocks volatility"): each sold
  // strike's implied volatility over the stock's realized, by at least his premium.
  const rv = ctx.vol?.rv;
  if (!(rv > 0)) add('vol_premium', false, `No realized volatility for ${t.symbol} (its daily closes didn't load), so the premium can't be checked.`);
  else for (const s of t.sides) {
    const r = (ctx.vol.ivs || []).find((x) => x.type === s.type && Number(x.strike) === Number(s.short));
    if (!r?.iv) { add(`vol_${s.type}`, false, `No implied volatility for the sold ${s.short} ${s.type}: no quote, and none read off Wealthsimple (give the leg's iv).`); continue; }
    const p = premiumPct(r.iv, rv);
    add(`vol_${s.type}`, p >= d.vol_premium_pct, `The sold ${s.short} ${s.type}: implied ${(r.iv * 100).toFixed(1)}% against ${ctx.vol.rv_days || d.rv_days}-day realized ${(rv * 100).toFixed(1)}%, a premium of ${p}% (at least ${d.vol_premium_pct}%; implied from ${r.source}).`);
  }
  if (d.no_earnings) {
    const e = ctx.earnings; const hit = inside(e, t.expiry);
    add('earnings', !hit, hit ? `${t.symbol} reports ${e.date} (${e.time || 'time unknown'}), before it expires.` : 'No earnings report known before it expires.');
  }
  add('max_open', ctx.open_count < d.max_open, `${ctx.open_count} open or approved (most ${d.max_open}).`);
  add('daily_loss', !(ctx.realized_today <= -d.daily_loss_usd), `Realized today US$${r2(ctx.realized_today)} (stop at −${d.daily_loss_usd}).`);
  add('weekly_loss', !(ctx.realized_week <= -d.weekly_loss_usd), `Realized this week US$${r2(ctx.realized_week)} (stop at −${d.weekly_loss_usd}).`);
  // The book's caps (brief 1.7) with this ticket on top of what's already on.
  const sector = sectorOf(t.symbol, ctx.book);
  const groups = (ctx.groups || []).map((g) => ({ ...g, structures: [...g.structures] }));
  let g = groups.find((x) => x.symbol === t.symbol);
  if (!g) { g = { symbol: t.symbol, sector, structures: [] }; groups.push(g); }
  g.structures.push({ max_loss: t.max_loss, label: `ticket ${LABEL[t.kind]}`, expiry: t.expiry, staged: false });
  const caps = capCheck(groups, ctx.book);
  const mine = caps.breaches.filter((b) => b.cap === 'total' || b.what === t.symbol || b.what === sector || /ticket/.test(b.what) || b.cap === 'naked');
  add('caps', !mine.length, mine.length ? mine.map((b) => (b.used == null ? b.what : `${b.cap} cap: US$${b.used} of US$${b.limit} (${b.what})`)).join('; ')
    : `Within the caps: most it can lose US$${t.max_loss} (one position US$${caps.caps.position}; book US$${caps.total} of US$${caps.caps.total}).`);
  return out;
}

const nyNow = (now) => nyDate(now);
function weekStart(day) { const d = new Date(`${day}T12:00:00Z`); const dow = (d.getUTCDay() + 6) % 7; return new Date(d.getTime() - dow * 86400e3).toISOString().slice(0, 10); }

/** Realized P&L by day: the broker's (live) or the paper tickets'. */
async function realized(mode) {
  if (mode === 'paper') {
    const { rows } = await pool.query(`SELECT to_char(closed_on, 'YYYY-MM-DD') AS day, SUM(realized) AS v FROM spread_tickets WHERE action = 'open' AND mode = 'paper' AND status = 'paper_closed' GROUP BY 1`);
    return Object.fromEntries(rows.map((r) => [r.day, Number(r.v)]));
  }
  return (await accountNow()).realizedByDay || {};
}
const sumDays = (by, from, to) => r2(Object.entries(by).filter(([d]) => d >= from && d <= to).reduce((t, [, v]) => t + (Number(v) || 0), 0));

/** The risk already on, as book groups: live, the book's open structures and today's approved tickets; paper, the paper positions. */
async function riskOn(mode, today, book) {
  const groups = new Map();
  const put = (symbol, st) => { if (!groups.has(symbol)) groups.set(symbol, { symbol, sector: sectorOf(symbol, book), structures: [] }); groups.get(symbol).structures.push(st); };
  let count = 0;
  if (mode === 'live') {
    const b = await tradingBook();
    for (const g of b.underlyings) for (const st of g.structures) if (!st.staged) { put(g.symbol, { max_loss: st.max_loss, label: st.label, expiry: st.expiry, staged: false }); if (st.credit > 0) count++; }
  }
  const { rows } = await pool.query(`SELECT symbol, kind, expiry, max_loss FROM spread_tickets WHERE action = 'open' AND mode = $1 AND
    (status = 'paper_open' OR (status = 'approved' AND trade_day = $2))`, [mode, today]);
  for (const r of rows) { put(r.symbol, { max_loss: Number(r.max_loss), label: `ticket ${LABEL[r.kind]}`, expiry: toDay(r.expiry), staged: false }); count++; }
  return { groups: [...groups.values()], count };
}
const toDay = (d) => toISODate(d) || '';

function readTicket(b = {}) {
  const bad = (m) => { throw Object.assign(new Error(m), { status: 422 }); };
  const action = b.action === 'close' ? 'close' : b.action === 'open' || b.action == null ? 'open' : bad('action is open or close');
  const symbol = String(b.symbol || '').trim().toUpperCase();
  if (!/^[A-Z]{1,6}$/.test(symbol)) bad('symbol');
  const expiry = String(b.expiry || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(expiry)) bad('expiry YYYY-MM-DD');
  const contracts = Number(b.contracts);
  if (!Number.isInteger(contracts) || contracts < 1) bad('contracts: a whole number, 1 or more');
  const limit = Number(b.limit_price);
  if (!(limit > 0) || limit > 1000) bad(action === 'open' ? 'limit_price: the least credit a share you take, e.g. 1.20' : 'limit_price: the most debit a share you pay to close');
  const shape = shapeOf(b.kind, b.legs);
  if (action === 'open' && !(limit < shape.width)) bad(`A credit of US$${limit} on a US$${shape.width} spread isn't possible`);
  return { action, symbol, kind: b.kind, expiry, contracts, limit_price: r2(limit), ...shape, reason: String(b.reason || '').trim().slice(0, 2000),
    position_id: b.position_id != null ? Number(b.position_id) : null, paper_of: b.paper_of != null ? Number(b.paper_of) : null };
}

/** Propose a ticket (Vince through Andrew, or the page). Refused ones are kept as 'refused' with the rule that stopped them. */
export async function propose(body = {}, { by = 'trader', now = new Date(), deps = {} } = {}) {
  await settleAll(now, deps);
  const t = readTicket(body);
  const desk = await deskSettings(); const book = await bookSettings();
  const today = nyNow(now);
  const mode = desk.mode;
  const price = deps.price != null ? deps.price : (await (deps.days || days)([t.symbol]).catch(() => new Map())).get(t.symbol)?.quote?.price ?? null;
  let checks;
  if (t.action === 'open') {
    t.max_loss = ticketMaxLoss(t.width, t.limit_price, t.contracts);
    const stated = new Map((Array.isArray(body.legs) ? body.legs : []).filter((l) => l?.side === 'short' && l.iv != null).map((l) => [`${String(l.type).toLowerCase()}:${Number(l.strike)}`, l.iv]));
    const shorts = t.sides.map((s) => ({ type: s.type, strike: s.short, stated_iv: stated.get(`${s.type}:${s.short}`) }));
    const [risk, byDay, earn, vol] = await Promise.all([riskOn(mode, today, book), realized(mode), desk.no_earnings ? (deps.earnings || nextEarnings)({ now }).catch(() => null) : null,
      (deps.vol || volReading)(t.symbol, t.expiry, shorts, { rvDays: desk.rv_days || 20, price, deps, now }).catch(() => null)]);
    checks = openChecks(t, { desk, book, price, today, now, groups: risk.groups, open_count: risk.count, realized_today: sumDays(byDay, today, today),
      realized_week: sumDays(byDay, weekStart(today), today), vol, earnings: earn?.map?.get(t.symbol) || null, trading_day: (deps.isTradingDay || isTradingDay)(today) });
  } else {
    t.max_loss = null;
    checks = await closeChecks(t, mode);
  }
  const ok = checks.every((c) => c.ok);
  const { rows: [r] } = await pool.query(
    `INSERT INTO spread_tickets (trade_day, action, mode, symbol, kind, expiry, contracts, legs, width, limit_price, max_loss, price_at, position_id, paper_of, reason, proposed_by, checks, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING *`,
    [today, t.action, mode, t.symbol, t.kind, t.expiry, t.contracts, JSON.stringify(t.legs), t.width, t.limit_price, t.max_loss, price, t.position_id, t.paper_of,
      t.reason || null, String(by || 'trader').slice(0, 40), JSON.stringify(checks), ok ? 'proposed' : 'refused']);
  return { ticket: shape(r), ok, refused: ok ? [] : checks.filter((c) => !c.ok).map((c) => c.text) };
}

/** A close ticket must close something that's open, the same spread. */
async function closeChecks(t, mode) {
  const same = (a, b) => a.length === b.length && a.every((l) => b.some((m) => m.type === l.type && m.side === l.side && Number(m.strike) === Number(l.strike)));
  if (mode === 'paper') {
    const { rows: [p] } = t.paper_of ? await pool.query(`SELECT * FROM spread_tickets WHERE id = $1`, [t.paper_of]) : { rows: [] };
    const ok = !!p && p.status === 'paper_open' && p.symbol === t.symbol && toDay(p.expiry) === t.expiry && same(p.legs, t.legs) && Number(p.contracts) === t.contracts;
    return [{ rule: 'position', ok, text: ok ? `Closes paper position #${p.id}.` : 'paper_of must be an open paper position with these legs, expiry and contracts.' }];
  }
  const b = await tradingBook();
  const st = b.underlyings.filter((g) => g.symbol === t.symbol).flatMap((g) => g.structures).find((s) => !s.staged && s.expiry === t.expiry && s.contracts === t.contracts
    && same(s.legs.map((l) => ({ type: l.type, side: l.side, strike: l.strike })), t.legs));
  return [{ rule: 'position', ok: !!st, text: st ? `Closes the ${st.label} in the book (position ${st.position_id}).` : `No open ${t.symbol} ${t.expiry} spread with these legs and ${t.contracts} contract${t.contracts === 1 ? '' : 's'} in the book.` }];
}

/** Jake's tap. approve: live, he'll place it (it fills from his fills); paper, it fills now at its limit. */
export async function decide(id, decision, { by = 'jake', now = new Date() } = {}) {
  const bad = (s, m) => { throw Object.assign(new Error(m), { status: s }); };
  if (!['approve', 'decline'].includes(decision)) bad(422, 'approve or decline');
  await settleAll(now);
  const { rows: [t] } = await pool.query(`SELECT * FROM spread_tickets WHERE id = $1`, [Number(id)]);
  if (!t) bad(404, 'No such ticket');
  if (t.status !== 'proposed') bad(409, `Ticket #${t.id} is ${t.status}`);
  if (toDay(t.trade_day) !== nyNow(now)) bad(409, `Ticket #${t.id} was for ${toDay(t.trade_day)}: it has expired`);
  if (decision === 'decline') {
    await pool.query(`UPDATE spread_tickets SET status = 'declined', decided_at = now(), decided_by = $2 WHERE id = $1`, [t.id, by]);
  } else if (t.mode === 'paper') {
    if (t.action === 'open') {
      await pool.query(`UPDATE spread_tickets SET status = 'paper_open', decided_at = now(), decided_by = $2, filled_at = now(), fill_price = limit_price WHERE id = $1`, [t.id, by]);
    } else {
      const { rows: [p] } = await pool.query(`SELECT * FROM spread_tickets WHERE id = $1 AND status = 'paper_open'`, [t.paper_of]);
      if (!p) bad(409, 'That paper position is no longer open');
      const pnl = r2((Number(p.fill_price) - Number(t.limit_price)) * 100 * Number(p.contracts));
      await pool.query(`UPDATE spread_tickets SET status = 'paper_closed', closed_on = $2, close_price = $3, realized = $4 WHERE id = $1`, [p.id, nyNow(now), t.limit_price, pnl]);
      await pool.query(`UPDATE spread_tickets SET status = 'paper_closed', decided_at = now(), decided_by = $2, filled_at = now(), fill_price = limit_price, realized = $3 WHERE id = $1`, [t.id, by, pnl]);
    }
  } else {
    await pool.query(`UPDATE spread_tickets SET status = 'approved', decided_at = now(), decided_by = $2 WHERE id = $1`, [t.id, by]);
  }
  return shape((await pool.query(`SELECT * FROM spread_tickets WHERE id = $1`, [t.id])).rows[0]);
}

/** Vince withdraws one before it's decided. */
export async function cancel(id) {
  const { rows: [t] } = await pool.query(`UPDATE spread_tickets SET status = 'cancelled', decided_at = now(), decided_by = 'trader' WHERE id = $1 AND status = 'proposed' RETURNING *`, [Number(id)]);
  if (!t) throw Object.assign(new Error('Only a ticket still waiting can be withdrawn'), { status: 409 });
  return shape(t);
}

/** The net a share of the fills that match a ticket's legs on or after its day (pure): null until every leg has a fill. */
export function matchFills(t, fills) {
  const opening = t.action === 'open';
  let net = 0;
  for (const l of t.legs) {
    const want = opening ? (l.side === 'short' ? 'sell' : 'buy') : (l.side === 'short' ? 'buy' : 'sell');
    const f = fills.filter((x) => x.kind === 'option' && x.symbol === t.symbol && x.opt_type === l.type && Number(x.strike) === Number(l.strike) && toDay(x.expiry) === toDay(t.expiry) && x.side === want);
    const qty = f.reduce((s, x) => s + Number(x.quantity), 0);
    if (qty < t.contracts) return null;
    const avg = f.reduce((s, x) => s + Number(x.price) * Number(x.quantity), 0) / qty;
    net += (want === 'sell' ? 1 : -1) * avg;
  }
  return r2(opening ? net : -net);
}

/** Days moving on: unanswered tickets expire at their day's end; approved live ones fill from his fills; paper positions past expiry settle. */
export async function settleAll(now = new Date(), deps = {}) {
  const today = nyNow(now);
  await pool.query(`UPDATE spread_tickets SET status = 'expired' WHERE status = 'proposed' AND trade_day < $1`, [today]);
  const { rows: approved } = await pool.query(`SELECT * FROM spread_tickets WHERE status = 'approved'`);
  for (const t of approved) {
    const { rows: fills } = await pool.query(`SELECT * FROM trade_fills WHERE trade_date >= $1 AND symbol = $2 AND kind = 'option' AND void_reason IS NULL`, [t.trade_day, t.symbol]);
    const net = matchFills({ ...t, expiry: toDay(t.expiry) }, fills);
    if (net != null) await pool.query(`UPDATE spread_tickets SET status = 'filled', filled_at = now(), fill_price = $2 WHERE id = $1`, [t.id, net]);
    else if (toDay(t.trade_day) < today) await pool.query(`UPDATE spread_tickets SET status = 'expired' WHERE id = $1`, [t.id]); // not placed that day
  }
  const { rows: due } = await pool.query(`SELECT * FROM spread_tickets WHERE status = 'paper_open' AND expiry < $1`, [today]);
  for (const p of due) {
    const close = await (deps.history || history)(p.symbol, 60).then((h) => h.filter((x) => x.date <= toDay(p.expiry)).at(-1)?.close).catch(() => null);
    if (!(close > 0)) continue;
    const owe = p.legs.reduce((t, l) => t + (l.side === 'short' ? 1 : -1) * Math.max(0, l.type === 'call' ? close - l.strike : l.strike - close), 0);
    const pnl = r2((Number(p.fill_price) - owe) * 100 * Number(p.contracts));
    await pool.query(`UPDATE spread_tickets SET status = 'paper_closed', closed_on = expiry, close_price = $2, realized = $3, notes = $4 WHERE id = $1`,
      [p.id, r2(owe), pnl, `Expired with ${p.symbol} at ${r2(close)}`]);
  }
}

function shape(r) {
  if (!r) return null;
  const legs = (r.legs || []).map((l) => ({ ...l, strike: Number(l.strike) }));
  const n = (v) => (v == null ? null : Number(v));
  const verb = r.action === 'open' ? 'Sell to open' : 'Buy to close';
  const strikes = legs.map((l) => `${l.side === 'short' ? 'sell' : 'buy'} ${l.strike} ${l.type}`).join(', ');
  return { id: r.id, trade_day: toDay(r.trade_day), action: r.action, mode: r.mode, symbol: r.symbol, kind: r.kind, label: LABEL[r.kind], expiry: toDay(r.expiry),
    contracts: Number(r.contracts), legs, width: n(r.width), limit_price: n(r.limit_price), max_loss: n(r.max_loss), price_at: n(r.price_at), position_id: r.position_id, paper_of: r.paper_of,
    reason: r.reason, proposed_by: r.proposed_by, checks: r.checks || [], status: r.status, decided_at: r.decided_at, decided_by: r.decided_by, filled_at: r.filled_at,
    fill_price: n(r.fill_price), closed_on: r.closed_on ? toDay(r.closed_on) : null, close_price: n(r.close_price), realized: n(r.realized), notes: r.notes, created_at: r.created_at,
    order: `${verb} ${r.contracts} ${r.symbol} ${toDay(r.expiry)} ${LABEL[r.kind]} (${strikes}) as one order, limit ${r.action === 'open' ? 'credit' : 'debit'} US$${n(r.limit_price)} a share${r.action === 'open' ? ' or better' : ' or less'}, good for ${toDay(r.trade_day)} only${r.max_loss != null ? `; most it can lose US$${n(r.max_loss)}` : ''}${r.mode === 'paper' ? ' (PAPER: nothing goes to Wealthsimple)' : ''}.` };
}

/** The desk: its limits, what's missing, today's tickets, the paper book and the recent log. */
export async function deskView(now = new Date()) {
  await settleAll(now);
  const desk = await deskSettings();
  const today = nyNow(now);
  const { rows } = await pool.query(`SELECT * FROM spread_tickets ORDER BY id DESC LIMIT 200`);
  const all = rows.map(shape);
  const byDay = await realized(desk.mode).catch(() => ({}));
  const paper = all.filter((t) => t.mode === 'paper' && t.action === 'open' && ['paper_open', 'paper_closed'].includes(t.status));
  return {
    desk, missing: missingLimits(desk).map((k) => ({ key: k, what: REQUIRED[k] })), required: REQUIRED, today,
    waiting: all.filter((t) => t.status === 'proposed' && t.trade_day === today),
    approved: all.filter((t) => t.status === 'approved'),
    paper: { open: paper.filter((t) => t.status === 'paper_open'), closed: paper.filter((t) => t.status === 'paper_closed').slice(0, 30), realized: r2(paper.reduce((s, t) => s + (t.realized || 0), 0)) },
    realized_today: sumDays(byDay, today, today), realized_week: sumDays(byDay, weekStart(today), today),
    log: all.slice(0, 60),
    realized_vol: Object.fromEntries(await Promise.all((desk.symbols || []).map(async (sym) => [sym, await realizedFor(sym, desk.rv_days || 20).catch(() => null)]))),
  };
}

/** The volatility screen for the desk's stocks (vol.js screen): where the options carry the premium today. */
export async function deskScreen(deps = {}) { return screen(await deskSettings(), deps); }
