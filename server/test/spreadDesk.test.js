// The spread desk (Dec 6, lib/options/tickets.js): Vince proposes tickets, the code holds every limit, Jake approves and places them
// himself in Wealthsimple; paper mode fills on paper. A real schema (PGlite); prices, earnings and the calendar are given.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { pool } from '../db.js';
import { shapeOf, ticketMaxLoss, openChecks, matchFills, saveDesk, deskSettings, propose, decide, cancel, deskView, settleAll, DESK_DEFAULTS } from '../lib/options/tickets.js';
import { DEFAULTS as BOOK } from '../lib/options/book.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
let db;
before(async () => {
  db = new PGlite({ parsers: { 1082: (s) => new Date(`${s}T00:00:00`), 1700: (s) => s } });
  await db.exec(readFileSync(join(__dirname, '..', 'schema.sql'), 'utf8'));
  const query = (text, params) => (/^\s*SET TRANSACTION/i.test(text) ? { rows: [] } : db.query(text, params));
  pool.query = query;
  pool.connect = async () => ({ query, release() {} });
});

const LIMITS = { vol_premium_pct: 20, symbols: ['IWM', 'SPY'], dte_min: 7, dte_max: 45, short_otm_pct: 3, width_max: 5, min_credit_pct: 20, max_open: 2, max_contracts: 2, daily_loss_usd: 300, weekly_loss_usd: 600 };
const NOW = new Date('2026-12-07T15:00:00Z'); // Monday 10 a.m. New York
const deps = { price: 240, earnings: async () => ({ map: new Map() }), isTradingDay: () => true, history: async () => [],
  vol: async (sym, exp, legs) => ({ rv: 0.18, rv_days: 20, ivs: legs.map((l) => ({ type: l.type, strike: l.strike, iv: 0.25, source: 'test' })) }) };
const pcs = (sold = 230, bought = 225) => ({ action: 'open', symbol: 'IWM', kind: 'put_credit_spread', expiry: '2026-12-31', contracts: 1, limit_price: 1.2,
  legs: [{ type: 'put', side: 'short', strike: sold }, { type: 'put', side: 'long', strike: bought }], reason: 'Support at 232' });

test('a ticket is one of the core spreads, shaped right; its most loss is the width less the least credit', () => {
  assert.equal(shapeOf('put_credit_spread', pcs().legs).width, 5);
  assert.throws(() => shapeOf('put_credit_spread', [{ type: 'put', side: 'short', strike: 225 }, { type: 'put', side: 'long', strike: 230 }]), /further out of the money/);
  assert.throws(() => shapeOf('short_put', [{ type: 'put', side: 'short', strike: 225 }]), /core structures/);
  const ic = shapeOf('iron_condor', [{ type: 'put', side: 'short', strike: 230 }, { type: 'put', side: 'long', strike: 225 }, { type: 'call', side: 'short', strike: 250 }, { type: 'call', side: 'long', strike: 253 }]);
  assert.equal(ic.width, 5, 'the wider side');
  assert.equal(ticketMaxLoss(5, 1.2, 2), 760);
});

test('nothing opens until every limit is set and the desk is on; the checks are code, each one said', () => {
  const t = { symbol: 'IWM', kind: 'put_credit_spread', expiry: '2026-12-31', contracts: 1, limit_price: 1.2, width: 5, sides: [{ type: 'put', short: 230, long: 225 }], max_loss: 380 };
  const ctx = { desk: { ...DESK_DEFAULTS }, book: BOOK, price: 240, today: '2026-12-07', now: NOW, groups: [], open_count: 0, realized_today: 0, realized_week: 0, earnings: null, trading_day: true,
    vol: { rv: 0.18, rv_days: 20, ivs: [{ type: 'put', strike: 230, iv: 0.25, source: 'MarketData' }] } };
  const off = openChecks(t, ctx);
  assert.ok(off.some((c) => c.rule === 'limits' && !c.ok && /fewest days to expiry/.test(c.text)));
  const on = openChecks(t, { ...ctx, desk: { ...DESK_DEFAULTS, ...LIMITS, on: true } });
  assert.ok(on.every((c) => c.ok), JSON.stringify(on.filter((c) => !c.ok)));
  const fail = (over, rule) => assert.equal(openChecks({ ...t, ...over.t }, { ...ctx, desk: { ...DESK_DEFAULTS, ...LIMITS, on: true }, ...over.ctx }).find((c) => c.rule === rule)?.ok, false, rule);
  fail({ t: { symbol: 'TSLA' } }, 'symbol');
  // The strategy: the sold strike's implied volatility over realized by his premium (25% over 18% is 38.9%; 20% over 18% is 11.1%).
  assert.match(on.find((c) => c.rule === 'vol_put').text, /implied 25.0% against 20-day realized 18.0%, a premium of 38\.9% \(at least 20%/);
  fail({ ctx: { vol: { rv: 0.18, ivs: [{ type: 'put', strike: 230, iv: 0.2, source: 'MarketData' }] } } }, 'vol_put');
  fail({ ctx: { vol: { rv: 0.18, ivs: [] } } }, 'vol_put');
  fail({ ctx: { vol: null } }, 'vol_premium');
  fail({ t: { expiry: '2027-03-19' } }, 'dte');
  fail({ t: { limit_price: 0.5 } }, 'credit');
  fail({ ctx: { price: 233 } }, 'otm_put');
  fail({ t: { width: 10 } }, 'width');
  fail({ t: { contracts: 3 } }, 'contracts');
  fail({ ctx: { open_count: 2 } }, 'max_open');
  fail({ ctx: { realized_today: -300 } }, 'daily_loss');
  fail({ ctx: { realized_week: -650 } }, 'weekly_loss');
  fail({ ctx: { earnings: { date: '2026-12-15', time: 'before the open' } } }, 'earnings');
  fail({ t: { max_loss: 1000 } }, 'caps'); // one position: 5% of US$17,700 = US$885
  fail({ ctx: { trading_day: false } }, 'trading_day');
});

test('paper: Vince proposes, a broken rule is refused and kept, Jake approves, it fills on paper, a close ticket closes it at a profit', async () => {
  const refusedOff = await propose(pcs(), { now: NOW, deps });
  assert.equal(refusedOff.ok, false);
  assert.equal(refusedOff.ticket.status, 'refused');
  await assert.rejects(saveDesk({ on: true, mode: 'live' }), /Set every limit before trading live/);
  await saveDesk({ ...LIMITS, on: true });
  assert.equal((await deskSettings()).mode, 'paper', 'paper until he says live');
  const tooClose = await propose(pcs(236, 231), { now: NOW, deps });
  assert.equal(tooClose.ok, false);
  assert.match(tooClose.refused.join(' '), /out of the money/);
  const ok = await propose(pcs(), { now: NOW, deps });
  assert.equal(ok.ok, true, JSON.stringify(ok.refused));
  assert.equal(ok.ticket.status, 'proposed');
  assert.match(ok.ticket.order, /Sell to open 1 IWM 2026-12-31 put credit spread \(sell 230 put, buy 225 put\) as one order, limit credit US\$1.2 a share or better, good for 2026-12-07 only; most it can lose US\$380 \(PAPER/);
  const filled = await decide(ok.ticket.id, 'approve', { now: NOW });
  assert.equal(filled.status, 'paper_open');
  assert.equal(filled.fill_price, 1.2);
  await assert.rejects(decide(ok.ticket.id, 'approve', { now: NOW }), /is paper_open/);
  const close = await propose({ ...pcs(), action: 'close', limit_price: 0.4, paper_of: ok.ticket.id }, { now: NOW, deps });
  assert.equal(close.ok, true, JSON.stringify(close.refused));
  const closed = await decide(close.ticket.id, 'approve', { now: NOW });
  assert.equal(closed.realized, 80); // (1.20 − 0.40) × 100
  const v = await deskView(NOW);
  assert.equal(v.paper.realized, 80);
  assert.equal(v.paper.open.length, 0);
});

test('a ticket is good for its day only; Vince can withdraw one, never approve one; settled paper at expiry from the close', async () => {
  const t = await propose(pcs(229, 224), { now: NOW, deps });
  assert.equal(t.ok, true, JSON.stringify(t.refused));
  await assert.rejects(decide(t.ticket.id, 'approve', { now: new Date('2026-12-08T15:00:00Z') }), /expired/);
  const w = await propose(pcs(228, 223), { now: new Date('2026-12-08T15:00:00Z'), deps });
  assert.equal((await cancel(w.ticket.id)).status, 'cancelled');
  const p = await propose(pcs(227, 222), { now: new Date('2026-12-08T15:00:00Z'), deps });
  await decide(p.ticket.id, 'approve', { now: new Date('2026-12-08T15:00:00Z') });
  // IWM closes at 224 on expiry: the 227 put is US$3 in, the 222 put worthless: −(3 − 1.20) × 100.
  await settleAll(new Date('2027-01-04T15:00:00Z'), { history: async () => [{ date: '2026-12-31', close: 224 }] });
  const { rows: [r] } = await pool.query('SELECT status, realized FROM spread_tickets WHERE id = $1', [p.ticket.id]);
  assert.equal(r.status, 'paper_closed');
  assert.equal(Number(r.realized), -180);
});

test("live: an approved ticket fills from his fills, at their net", () => {
  const t = { action: 'open', symbol: 'IWM', expiry: '2026-12-31', contracts: 1, legs: [{ type: 'put', side: 'short', strike: 230 }, { type: 'put', side: 'long', strike: 225 }] };
  const f = (opt_type, strike, side, price) => ({ kind: 'option', symbol: 'IWM', opt_type, strike, expiry: new Date('2026-12-31T00:00:00'), side, quantity: 1, price });
  assert.equal(matchFills(t, [f('put', 230, 'sell', 2.1)]), null, 'one leg only');
  assert.equal(matchFills(t, [f('put', 230, 'sell', 2.1), f('put', 225, 'buy', 0.85)]), 1.25);
  assert.equal(matchFills({ ...t, action: 'close' }, [f('put', 230, 'buy', 0.5), f('put', 225, 'sell', 0.1)]), 0.4);
});

test('realized volatility from the closes, the premium over it, and an IV read off Wealthsimple as a percentage', async () => {
  const { realizedVol, premiumPct, asDecimal, volReading } = await import('../lib/options/vol.js');
  const closes = Array.from({ length: 21 }, (_, i) => 100 * (i % 2 ? 1.01 : 1));
  assert.ok(Math.abs(realizedVol(closes, 20) - 0.1633) < 0.002, String(realizedVol(closes, 20)));
  assert.equal(realizedVol([100, 101], 20), null, 'too few days');
  assert.equal(premiumPct(0.25, 0.2), 25);
  assert.equal(asDecimal(23.4), 0.234); assert.equal(asDecimal(0.234), 0.234);
  const r = await volReading('IWM', '2026-12-31', [{ type: 'put', strike: 230, stated_iv: 24 }], { now: NOW, deps: { realized: async () => 0.18, optionQuotes: async () => [] } });
  assert.deepEqual(r.ivs[0], { type: 'put', strike: 230, iv: 0.24, source: "Vince's reading off Wealthsimple" });
  const q = await volReading('IWM', '2026-12-31', [{ type: 'put', strike: 230, stated_iv: 24 }], { now: NOW, deps: { realized: async () => 0.18, optionQuotes: async () => [{ type: 'put', strike: 230, expiry: '2026-12-31', iv: 0.27 }] } });
  assert.equal(q.ivs[0].iv, 0.27, 'a quote wins over a reading');
});
