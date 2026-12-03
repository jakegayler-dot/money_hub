// The trading journal (lib/trading.js, Dec 3): fills in, round trips, daily P&L, stats.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFills, readEod, roundTrips, stats, groupStats, dailyPnl } from '../lib/trading.js';

const f = (o) => readFills({ fills: [o] }).fills[0];

test('fills are checked; one bad line and nothing is kept', () => {
  const ok = readFills({ fills: [
    { id: 'a1', time: '2026-12-03T10:02:11-05:00', occ: 'NVDA261219C00190000', side: 'sell', quantity: 1, price: 2.15, fees: 0.65, effect: 'open' },
    { id: 'a2', time: '2026-12-03T15:59:00-05:00', symbol: 'NVDA', quantity: -100, price: 181.2 },
  ] });
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.fills[0].kind, 'option');
  assert.equal(ok.fills[0].opt_type, 'call');
  assert.equal(ok.fills[0].strike, 190);
  assert.equal(ok.fills[0].expiry, '2026-12-19');
  assert.equal(ok.fills[0].trade_date, '2026-12-03');
  assert.equal(ok.fills[1].side, 'sell');
  assert.equal(ok.fills[1].quantity, 100);
  const badOne = readFills({ fills: [{ id: 'x', time: 'yesterday', symbol: 'NVDA', side: 'buy', quantity: 1, price: 1 }, { time: '2026-12-03T10:00:00Z', symbol: 'NVDA', side: 'buy', quantity: 1, price: 1 }] });
  assert.equal(badOne.errors.length, 2);
  assert.match(readFills({ fills: [{ id: 'd', time: '2026-12-03T10:00:00Z', symbol: 'A', side: 'buy', quantity: 1, price: 1 }, { id: 'd', time: '2026-12-03T10:00:00Z', symbol: 'A', side: 'buy', quantity: 1, price: 1 }] }).errors[0], /twice/);
  assert.equal(f({ id: 'n', time: '2026-12-03T23:30:00Z', symbol: 'AMD', side: 'buy', quantity: 5, price: 100 }).trade_date, '2026-12-03', 'New York date, not UTC');
});

test('a short call opened and bought back: one round trip, realized on the closing day', () => {
  const fills = [
    { ...f({ id: 'o', time: '2026-12-01T10:00:00-05:00', occ: 'NVDA261219C00190000', side: 'sell', quantity: 2, price: 2.00, fees: 1.30 }), why: 'Drop rule fired', setup: 'covered call' },
    f({ id: 'c', time: '2026-12-03T11:00:00-05:00', occ: 'NVDA261219C00190000', side: 'buy', quantity: 2, price: 0.80, fees: 1.30 }),
  ];
  const { trades, realizedByDay } = roundTrips(fills, '2026-12-03');
  assert.equal(trades.length, 1);
  const t = trades[0];
  assert.equal(t.direction, 'short');
  assert.equal(t.structure, 'Short call');
  assert.equal(t.status, 'closed');
  assert.equal(t.pnl, (2.00 - 0.80) * 200 - 2.60);
  assert.equal(t.hold_days, 2);
  assert.equal(t.why, 'Drop rule fired');
  assert.deepEqual(realizedByDay, { '2026-12-03': 237.4 });
});

test('stock scaled in and partly out: FIFO, the rest stays open', () => {
  const fills = [
    f({ id: '1', time: '2026-12-01T10:00:00-05:00', symbol: 'AMD', side: 'buy', quantity: 100, price: 100 }),
    f({ id: '2', time: '2026-12-01T11:00:00-05:00', symbol: 'AMD', side: 'buy', quantity: 100, price: 110 }),
    f({ id: '3', time: '2026-12-02T10:00:00-05:00', symbol: 'AMD', side: 'sell', quantity: 150, price: 120 }),
  ];
  const { trades, realizedByDay } = roundTrips(fills, '2026-12-03');
  assert.equal(trades.length, 1);
  assert.equal(trades[0].status, 'open');
  assert.equal(trades[0].quantity, 200);
  assert.equal(realizedByDay['2026-12-02'], 100 * 20 + 50 * 10);
});

test('an option left open past expiry expired worthless; a close with no opening uses the broker’s figure', () => {
  const fills = [
    f({ id: 'p', time: '2026-11-20T10:00:00-05:00', occ: 'SPY261128P00600000', side: 'buy', quantity: 1, price: 3.00 }),
    f({ id: 'q', time: '2026-12-02T10:00:00-05:00', symbol: 'TSLA', side: 'sell', quantity: 10, price: 400, effect: 'close', realized_pnl: -120 }),
  ];
  const { trades, realizedByDay } = roundTrips(fills, '2026-12-03');
  const put = trades.find((t) => t.symbol === 'SPY');
  assert.ok(put.expired);
  assert.equal(put.pnl, -300);
  assert.equal(put.close_date, '2026-11-28');
  const tsla = trades.find((t) => t.symbol === 'TSLA');
  assert.equal(tsla.pnl, -120);
  assert.ok(tsla.unmatched);
  assert.deepEqual(realizedByDay, { '2026-11-28': -300, '2026-12-02': -120 });
});

test('the broker’s realized wins on a whole closing fill', () => {
  const fills = [
    f({ id: '1', time: '2026-12-01T10:00:00-05:00', symbol: 'AMD', side: 'buy', quantity: 10, price: 100 }),
    f({ id: '2', time: '2026-12-02T10:00:00-05:00', symbol: 'AMD', side: 'sell', quantity: 10, price: 110, realized_pnl: 99.5 }),
  ];
  assert.equal(roundTrips(fills, '2026-12-03').trades[0].pnl, 99.5);
});

test('a flip closes one trade and opens the other', () => {
  const fills = [
    f({ id: '1', time: '2026-12-01T10:00:00-05:00', symbol: 'AMD', side: 'buy', quantity: 10, price: 100 }),
    f({ id: '2', time: '2026-12-02T10:00:00-05:00', symbol: 'AMD', side: 'sell', quantity: 15, price: 105 }),
  ];
  const { trades } = roundTrips(fills, '2026-12-03');
  assert.equal(trades.length, 2);
  assert.equal(trades[0].pnl, 50);
  assert.equal(trades[1].direction, 'short');
  assert.equal(trades[1].status, 'open');
});

test('the close: unrealized from each line or the total; daily P&L is realized plus the change in unrealized', () => {
  const e = readEod({ date: '2026-12-03', positions: [
    { symbol: 'NVDA', quantity: 100, avg_cost: 150, mark: 160 },
    { occ: 'NVDA261219C00190000', quantity: -1, avg_cost: 2, mark: 1.5 },
  ] });
  assert.deepEqual(e.errors, []);
  assert.equal(e.unrealized, 1000 + 50);
  assert.match(readEod({ positions: [{ symbol: 'NVDA', quantity: 1 }] }).errors.join(), /unrealized_pnl/);
  assert.equal(readEod({ positions: [{ symbol: 'NVDA', quantity: 1 }], unrealized_pnl: 12 }).errors.length, 0);
  const d = dailyPnl({ '2026-12-03': 200 }, [{ day: '2026-12-02', unrealized: 500 }, { day: '2026-12-03', unrealized: 300 }]);
  assert.deepEqual(d['2026-12-03'], { date: '2026-12-03', realized: 200, unrealized: 300, unrealized_change: -200, pnl: 0, account_value: null });
  assert.equal(d['2026-12-02'].unrealized_change, null, 'no close before it');
});

test('stats and what worked', () => {
  const t = (pnl, setup, hold = 1) => ({ status: 'closed', pnl, setup, why: 'x', structure: 'Short call', symbol: 'NVDA', hold_days: hold });
  const ts = [t(100, 'drop'), t(50, 'drop'), t(-30, 'earnings'), t(-90, 'earnings'), { status: 'open', pnl: 0 }];
  const s = stats(ts);
  assert.equal(s.trades, 4);
  assert.equal(s.win_rate, 0.5);
  assert.equal(s.net, 30);
  assert.equal(s.profit_factor, 1.25);
  assert.equal(s.expectancy, 7.5);
  assert.equal(s.avg_loss, -60);
  const g = groupStats(ts, (x) => x.setup);
  assert.deepEqual(g.map((x) => [x.label, x.net]), [['drop', 150], ['earnings', -120]]);
});
