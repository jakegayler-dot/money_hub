// The account on a realized basis (Jake, Dec 10): cash worked back from today + shares at cost; open options at nothing; money moved
// in or out is a flow, never a gain or loss.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { realizedLine, costByDay, isFlow } from '../lib/accountValues.js';

test('realized line: credits count when taken, closes when paid, shares at cost, flows apart', () => {
  const txs = [
    { date: '2026-12-01', amount: 5000, description: 'Deposit', is_transfer: true, category: null },
    { date: '2026-12-01', amount: -1425, description: 'Buy 100 HYLD @ C$14.25', is_transfer: true, category: 'Investment buy/sell' },
    { date: '2026-12-02', amount: 188.6, description: 'Put credit spread: sell to open 1 META', is_transfer: true, category: 'Investment buy/sell' },
    { date: '2026-12-03', amount: -295.76, description: 'Put credit spread close: buy to close 3 XLP', is_transfer: true, category: 'Investment buy/sell' },
    { date: '2026-12-03', amount: -1000, description: 'Transfer to Wealthsimple chequing', is_transfer: true, category: null },
    { date: '2026-12-04', amount: 16.5, description: 'HYLD distribution', is_transfer: false, category: 'Investment distributions' },
  ];
  const cashNow = txs.reduce((a, t) => a + t.amount, 0); // the account's balance today, less the market-value entry
  const cost = costByDay([{ symbol: 'HYLD', kind: 'stock', quantity: 100, entry: 14.25, open_date: '2026-12-01', close_date: null }],
    ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04']);
  const line = realizedLine(txs, { cashNow, costAt: (d) => cost.get(d) || 0, to: '2026-12-04' });
  assert.deepEqual(line.map((d) => d.realized), [5000, 5188.6, 3892.84, 3909.34]);
  assert.deepEqual(line.map((d) => d.flow), [5000, 0, -1000, 0]);
  // Performance Dec 1 to Dec 4: the change less the money moved out.
  const perf = line.at(-1).realized - line[0].realized - line.slice(1).reduce((a, d) => a + d.flow, 0);
  assert.equal(Math.round(perf * 100) / 100, -90.66); // +188.60 credit, -295.76 close, +16.50 distribution
});

test('a share lot counts from its open day until its close day; US$ lots at the rate of the day bought', () => {
  const c = costByDay([
    { symbol: 'SGOV', kind: 'stock', quantity: 10, entry: 100, open_date: '2026-12-01', close_date: '2026-12-03' },
    { symbol: 'T', kind: 'stock', quantity: 1000, entry: 12.53, open_date: '2026-12-02', close_date: null },
  ], ['2026-12-01', '2026-12-02', '2026-12-03'], { usd: new Set(['SGOV']), fx: new Map([['2026-12-01', 1.4]]) });
  assert.equal(c.get('2026-12-01'), 1400);
  assert.equal(c.get('2026-12-02'), 13930);
  assert.equal(c.get('2026-12-03'), 12530);
});

test('corrections and transfers are flows; trades, fees and distributions are not', () => {
  assert.equal(isFlow({ description: 'Balance correction to statement', is_transfer: false }), true);
  assert.equal(isFlow({ description: 'e-Transfer in', is_transfer: true, category: null }), true);
  assert.equal(isFlow({ description: 'sell to open', is_transfer: true, category: 'Investment buy/sell' }), false);
  assert.equal(isFlow({ description: 'USD accounts subscription', is_transfer: false, category: 'Investment fees' }), false);
  assert.equal(isFlow({ description: 'Market value adjustment', is_transfer: true }), false);
});
