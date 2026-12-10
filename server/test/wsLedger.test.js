// The Wealthsimple account as a plain ledger (Jake, Dec 9, #398: "please dont estimate my wealthsimple account value change, it
// should be updated using a simple x +/- days realized gains method"). Pure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildLedger, pickStart, flowsByDay } from '../lib/options/wsLedger.js';

test('x, then each day\'s realized gains and money moved; a quiet day carries over unchanged', () => {
  const l = buildLedger({
    start: { date: '2026-12-01', value: 10000, source: 'broker', inclusive: false },
    realizedByDay: { '2026-12-01': 999, '2026-12-02': 120.5, '2026-12-04': -300, '2026-12-10': 50 },
    flowsByDay: { '2026-12-03': 1000 },
    today: '2026-12-09',
  });
  // the close on Dec 1 already holds that day's trades; Dec 10 is after today
  assert.deepEqual(l.days.map((d) => [d.date, d.change, d.value]), [
    ['2026-12-01', 0, 10000], ['2026-12-02', 120.5, 10120.5], ['2026-12-03', 1000, 11120.5], ['2026-12-04', -300, 10820.5],
    ['2026-12-05', 0, 10820.5], ['2026-12-06', 0, 10820.5], ['2026-12-07', 0, 10820.5], ['2026-12-08', 0, 10820.5], ['2026-12-09', 0, 10820.5]]);
  assert.equal(l.value, 10820.5);
  // a week: the days after Dec 2 (Dec 3 to 9); a month: everything since the start
  assert.deepEqual(l.change, { d: 0, w: 700, m: 820.5 });
});

test('a size he typed counts that day\'s own trades', () => {
  const l = buildLedger({ start: { date: '2026-12-09', value: 5000, source: 'set', inclusive: true }, realizedByDay: { '2026-12-09': -42 }, today: '2026-12-09' });
  assert.equal(l.value, 4958);
  assert.equal(l.change.d, -42);
  assert.equal(buildLedger({ start: null, today: '2026-12-09' }), null);
});

test('the starting value is the newest of the broker\'s close, the size he set and Money Hub\'s', () => {
  const s = pickStart([
    { date: '2026-12-04', value: 15480, source: 'broker' },
    { date: '2026-12-06', value: 5000, source: 'set' },
    { date: '2026-12-01', value: 4800, source: 'money_hub' },
    null,
  ]);
  assert.equal(s.source, 'set');
  assert.equal(pickStart([]), null);
});

test('money moved in or out: transfers only, never the account\'s own trading lines or its market value entry', () => {
  const f = flowsByDay([
    { date: '2026-12-02', amount: 1000, is_transfer: true, category: 'Transfer' },
    { date: '2026-12-02', amount: -200, is_transfer: true, category: null },
    { date: '2026-12-03', amount: 350, is_transfer: true, category: 'Investment buy/sell' },
    { date: '2026-12-03', amount: 9000, is_transfer: true, description: 'Market value adjustment' },
    { date: '2026-12-04', amount: 75, is_transfer: false, category: 'Interest' },
  ]);
  assert.deepEqual(f, { '2026-12-02': 800 });
});
