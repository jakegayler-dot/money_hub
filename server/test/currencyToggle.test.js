// #411 (Jake, Dec 10: "Make sure all of the Money Hub final amounts are switchable from USD/CAD with a toggle using today's FX
// rate"): one rate (Bank of Canada FXUSDCAD, the last good one when the fetch fails, said so), the header's choice kept, and the
// agents' reads converting the desk's US$ money fields the same way the screens do. Quotes never convert.
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { pool } from '../db.js';
import { usdCad, convert, convertRow, displayCurrency, setDisplayCurrency, _reset } from '../lib/options/fx.js';
import { rowInCurrency, usdFields, catalog, parseQuery } from '../lib/sentinelRead.js';
import { convert as clientConvert, inShown, amt, setFxInfo, setShown } from '../../client/src/currency.js';
import fxRoute from '../routes/fx.js';

// settings in memory
const realQuery = pool.query;
let settings = new Map();
pool.query = async (sql, params = []) => {
  if (/^SELECT value FROM settings/i.test(sql)) return { rows: settings.has(params[0]) ? [{ value: settings.get(params[0]) }] : [] };
  if (/^INSERT INTO settings/i.test(sql)) { settings.set(params[0], JSON.parse(params[1])); return { rows: [] }; }
  throw new Error(`unexpected query: ${sql}`);
};
after(() => { pool.query = realQuery; });
beforeEach(() => { settings = new Map(); _reset(); });

const valet = (v, d = '2026-12-10') => async () => ({ ok: true, json: async () => ({ observations: [{ d, FXUSDCAD: { v: String(v) } }] }) });
const down = async () => { throw new Error('network down'); };

test('today\'s Bank of Canada rate is fetched and kept as the last good rate', async () => {
  const fx = await usdCad({ fetchImpl: valet(1.4312) });
  assert.deepEqual(fx, { rate: 1.4312, date: '2026-12-10', source: 'Bank of Canada' });
  assert.equal(settings.get('usd_cad_rate').rate, 1.4312);
});

test('an agent\'s read writes nothing; the next page load keeps the rate it fetched', async () => {
  await usdCad({ fetchImpl: valet(1.44), keep: false });
  assert.equal(settings.has('usd_cad_rate'), false);
  await usdCad({ fetchImpl: down });
  assert.equal(settings.get('usd_cad_rate').rate, 1.44);
});

test('a failed fetch falls back to the last stored rate and says so', async () => {
  settings.set('usd_cad_rate', { rate: 1.4298, date: '2026-12-09', source: 'Bank of Canada' });
  const fx = await usdCad({ fetchImpl: down });
  assert.equal(fx.rate, 1.4298);
  assert.equal(fx.date, '2026-12-09');
  assert.equal(fx.fallback, true);
  _reset();
  assert.equal(await usdCad({ fetchImpl: down }).then((x) => x.fallback), true);
});

test('no rate ever fetched: null, nothing made up', async () => {
  assert.equal(await usdCad({ fetchImpl: down }), null);
});

test('converting there and back gives the original amount; same currency or no rate leaves it alone', () => {
  for (const n of [0, 1, 17.35, -421.5, 17700, 123456.78]) {
    const cad = convert(n, 'USD', 'CAD', 1.4312);
    assert.ok(Math.abs(convert(cad, 'CAD', 'USD', 1.4312) - n) <= 0.01, `${n}`);
  }
  assert.equal(convert(100, 'USD', 'CAD', 1.43), 143);
  assert.equal(convert(143, 'CAD', 'USD', 1.43), 100);
  assert.equal(convert(100, 'CAD', 'CAD', 1.43), 100);
  assert.equal(convert(100, 'USD', 'CAD', null), 100);
  assert.equal(convert(null, 'USD', 'CAD', 1.43), null);
});

test('the screens and the server convert a figure to the same value', () => {
  for (const [n, from, to, r] of [[17700, 'USD', 'CAD', 1.4312], [-421.57, 'USD', 'CAD', 1.4312], [25331.2, 'CAD', 'USD', 1.4312], [9.99, 'USD', 'USD', 1.4]]) {
    assert.equal(clientConvert(n, from, to, r), convert(n, from, to, r));
  }
  setFxInfo({ rate: 1.4312, date: '2026-12-10' });
  setShown('CAD', { save: false });
  assert.equal(inShown(17700, 'USD').value, convert(17700, 'USD', 'CAD', 1.4312));
  assert.equal(amt(17700, 'USD'), `C$${Math.round(17700 * 1.4312).toLocaleString('en-US')}`);
  assert.equal(amt(-50, 'USD', { d: 2 }), '−C$71.56');
  assert.equal(amt(1000, 'CAD'), '$1,000'); // a CAD figure in CAD reads as it always did
  setShown('USD', { save: false });
  assert.equal(amt(17700, 'USD'), 'US$17,700');
  assert.equal(inShown(1431.2, 'CAD').value, convert(1431.2, 'CAD', 'USD', 1.4312));
  assert.equal(amt(1431.2, 'CAD'), 'US$1,000');
  setShown('CAD', { save: false });
});

test('agent reads: the trading book\'s money converts, its quotes never do', () => {
  const row = { id: 'x', symbol: 'IWM', price: 241.37, breakevens: [235.2], credit: 120, max_loss: 380, pnl_now: -42.5, account_usd: 17700, cap_total: 5310, contracts: 2 };
  const fields = usdFields('trading_book');
  assert.ok(fields.includes('credit') && fields.includes('max_loss') && fields.includes('account_usd'));
  assert.ok(!fields.includes('price') && !fields.includes('breakevens'));
  const cad = rowInCurrency(row, fields, 'CAD', 1.4312);
  assert.equal(cad.credit, convert(120, 'USD', 'CAD', 1.4312));
  assert.equal(cad.max_loss, convert(380, 'USD', 'CAD', 1.4312));
  assert.equal(cad.price, 241.37);
  assert.deepEqual(cad.breakevens, [235.2]);
  assert.equal(cad.contracts, 2);
  assert.deepEqual(rowInCurrency(row, fields, 'USD', 1.4312), row); // asked for US$: untouched
  assert.equal(row.credit, 120); // the original isn't changed
});

test('agent reads: nested money (by stock, the position\'s figures) converts; per-share cost and prices stay', () => {
  const e = { id: '2026-12-09', calls: 100, puts: -20, options: 80, total: 95, by_stock: [{ symbol: 'NVDA', close: 180.1, change: 1.2, calls: 100, total: 95 }] };
  const c = rowInCurrency(e, usdFields('covered_call_earnings'), 'CAD', 1.5);
  assert.equal(c.total, 142.5);
  assert.equal(c.by_stock[0].calls, 150);
  assert.equal(c.by_stock[0].close, 180.1);
  assert.equal(e.by_stock[0].calls, 100);
  const p = { id: 1, symbol: 'NVDA', cost: 150.25, price: 180.1, stock_pnl: 3000, figures: { max_loss: 1000, net_per_day: 12.5, breakevens: [148], max_loss_at: 140 } };
  const pc = rowInCurrency(p, usdFields('covered_call_positions'), 'CAD', 1.5);
  assert.equal(pc.stock_pnl, 4500);
  assert.equal(pc.figures.max_loss, 1500);
  assert.equal(pc.figures.net_per_day, 18.75);
  assert.equal(pc.cost, 150.25);
  assert.deepEqual(pc.figures.breakevens, [148]);
  assert.equal(pc.figures.max_loss_at, 140);
});

test('every collection takes currency=CAD|USD; anything else is refused', () => {
  const cat = catalog();
  assert.match(cat.currency, /CAD \(default\) or USD/);
  for (const c of cat.collections) assert.ok(c.filters.includes('currency'), c.name);
  assert.deepEqual(usdFields('accounts'), []);
});

test('convertRow (the server helper) matches the read\'s conversion', () => {
  const row = { credit: 120, price: 50 };
  assert.deepEqual(convertRow(row, ['credit'], 'USD', 'CAD', 1.4312), rowInCurrency(row, ['credit'], 'CAD', 1.4312));
});

test('the header\'s choice is kept: CAD by default, USD once picked, toggled twice back to CAD', async () => {
  assert.equal(await displayCurrency(), 'CAD');
  assert.equal(await setDisplayCurrency('usd'), 'USD');
  assert.equal(await displayCurrency(), 'USD');
  await setDisplayCurrency('CAD');
  assert.equal(await displayCurrency(), 'CAD');
  await assert.rejects(setDisplayCurrency('EUR'), /CAD or USD/);
});

test('GET /api/fx gives the rate in use and his choice; PUT /api/fx/currency saves it', async () => {
  await usdCad({ fetchImpl: valet(1.4312) }); // held, so the route doesn't go to the network
  const app = express();
  app.use(express.json());
  app.use('/api/fx', fxRoute);
  const server = await new Promise((ok) => { const s = app.listen(0, () => ok(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    let r = await (await fetch(`${base}/api/fx`)).json();
    assert.deepEqual(r, { rate: 1.4312, date: '2026-12-10', source: 'Bank of Canada', fallback: false, currency: 'CAD' });
    const put = await fetch(`${base}/api/fx/currency`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ currency: 'USD' }) });
    assert.equal(put.status, 200);
    r = await (await fetch(`${base}/api/fx`)).json();
    assert.equal(r.currency, 'USD');
    const bad = await fetch(`${base}/api/fx/currency`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ currency: 'EUR' }) });
    assert.equal(bad.status, 422);
  } finally { server.close(); }
});

test('parseQuery accepts currency in either case', () => {
  const c = { name: 't', filters: [], search: [], idType: 'int' };
  assert.equal(parseQuery(c, { currency: 'USD' }).currency, 'usd');
  assert.throws(() => parseQuery(c, { currency: 'EUR' }), /currency/);
});
