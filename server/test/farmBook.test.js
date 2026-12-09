import { test } from 'node:test';
import assert from 'node:assert/strict';
import { farmLines, valueLine, farmTotals, isBasis } from '../../client/src/pages/farmBook.js';

// Shapes as Money Hub's /api/inventory groups and /api/contracts gave them on Dec 9.
const groups = [
  { commodity: 'Barley', unit: 'bu', item_class: 'crop', on_hand: 13850, avg_price: 5.25 },
  { commodity: 'Canola', unit: 'bu', item_class: 'crop', on_hand: 4001, avg_price: 16.25 },
  { commodity: 'Feeder steers', unit: 'head', item_class: 'market_livestock', on_hand: 10, avg_price: 3539 },
  { commodity: 'Bred cows', unit: 'head', item_class: 'breeding_livestock', on_hand: 34, avg_price: 4300 },
];
const contracts = [
  { id: 191, commodity: 'Barley', unit: 'bu', quantity: 3804, price_per_unit: 5.62, status: 'open', notes: 'Malt standards' },
  { id: 8, commodity: 'Canola', unit: 'bu', quantity: 1852, price_per_unit: 17.11, status: 'open', notes: 'Farm: Leather River Cattle — Basis contract' },
  { id: 94, commodity: 'Canola', unit: 'bu', quantity: 1900, price_per_unit: 17.25, status: 'settled' },
];

test('lines: inventory with its open contracts, grain first, settled contracts left out', () => {
  const lines = farmLines(groups, contracts);
  assert.deepEqual(lines.map((l) => l.commodity), ['Barley', 'Canola', 'Feeder steers', 'Bred cows']);
  assert.equal(lines[0].contracts.length, 1);
  assert.equal(lines[1].contracts.length, 1);
  assert.equal(lines[1].contracts[0].basis, true);
  assert.equal(lines[3].kind, 'breeding');
});

test('a fixed contract holds its price; the open grain moves', () => {
  const barley = farmLines(groups, contracts)[0];
  const today = valueLine(barley, 5.25);
  assert.equal(Math.round(today.value), Math.round(3804 * 5.62 + 10046 * 5.25));
  const down = valueLine(barley, 4.25);
  assert.equal(Math.round(today.value - down.value), 10046); // only the open 10,046 bu lose the dollar
  assert.equal(Math.round(down.contracts[0].vs_market), Math.round(3804 * (5.62 - 4.25)));
  assert.equal(down.exposure, 10046);
});

test('a basis contract moves with the market', () => {
  const canola = farmLines(groups, contracts)[1];
  const a = valueLine(canola, 16.25); const b = valueLine(canola, 15.25);
  assert.equal(Math.round(a.value - b.value), 4001); // all of it moves: the basis contract's futures aren't set
  assert.equal(b.contracts[0].vs_market, null);
  assert.equal(b.exposure, 4001);
});

test('made-up positions: a sale ahead locks a price, a buy carries its cost, an oversale is cut', () => {
  const barley = farmLines(groups, contracts)[0];
  const ifs = [{ key: barley.key, side: 'sell', quantity: 5000, price: 5.5 }];
  const v = valueLine(barley, 4.25, ifs);
  assert.equal(Math.round(v.value), Math.round(3804 * 5.62 + 5000 * 5.5 + 5046 * 4.25));
  assert.equal(v.exposure, 5046);
  const over = valueLine(barley, 5.25, [{ key: barley.key, side: 'sell', quantity: 20000, price: 6 }]);
  assert.equal(over.sold[0].filled, 10046);
  assert.equal(over.sold[0].short, 20000 - 10046);
  const steers = farmLines(groups, contracts)[2];
  const buy = valueLine(steers, 3800, [{ key: steers.key, side: 'buy', quantity: 20, price: 3500 }]);
  assert.equal(buy.bought[0].pnl, 20 * 300);
  assert.equal(Math.round(buy.value), 30 * 3800 - 20 * 3500);
});

test('totals: today, at the slid prices, and with the made-up positions', () => {
  const lines = farmLines(groups, contracts);
  const sims = { [lines[0].key]: 4.25 };
  const t = farmTotals(lines, sims, [{ key: lines[0].key, side: 'sell', quantity: 10046, price: 5.25 }], (l) => l.kind !== 'breeding');
  assert.equal(Math.round(t.change), -10046);
  assert.equal(Math.round(t.ifs_change), 10046); // selling it all ahead at today's price takes the fall away
  assert.equal(isBasis({ notes: 'Basis contract' }), true);
  assert.equal(isBasis({ notes: 'QS contract #5432774' }), false);
});
