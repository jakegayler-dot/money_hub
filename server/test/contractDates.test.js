// A contract's payment date set or cleared by hand stays that way (#549, #556); a spread is one trade in the journal (#599);
// the fuel charge credit for 2025 (#600).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import express from 'express';
import { PGlite } from '@electric-sql/pglite';
import { pool } from '../db.js';
import contractsRoute from '../routes/contracts.js';
import { applyContractRules, contractParts } from '../lib/contracts.js';
import { loadForecast } from '../lib/forecast.js';
import { addDays, todayISO, toISODate } from '../lib/dates.js';
import { undatedCull } from '../lib/estimates.js';
import { ruleChecks, structures, DEFAULTS } from '../lib/options/book.js';
import { wholeTrades, roundTrips, readFills, stats, groupStats } from '../lib/trading.js';

process.env.INGEST_API_KEY = 'test-key';
const pgLike = { 1082: (s) => new Date(`${s}T00:00:00`), 1700: (s) => s };
const T = todayISO();
let db; let server; let base;
const send = async (method, path, body) => {
  const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', 'X-Api-Key': 'test-key' }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};
const row = async (id) => (await db.query('SELECT * FROM sale_contracts WHERE id = $1', [id])).rows[0];

before(async () => {
  db = new PGlite({ parsers: pgLike });
  await db.exec(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'schema.sql'), 'utf8'));
  const q = async (text, params) => { if (/^\s*SET TRANSACTION/i.test(text)) return { rows: [] }; const r = await db.query(text, params); return { ...r, rowCount: r.affectedRows }; };
  pool.query = q;
  pool.connect = async () => ({ query: q, release() {} });
  const app = express();
  app.use(express.json());
  app.use('/c', contractsRoute);
  app.use((err, req, res, next) => res.status(err.status || 500).json({ error: err.message })); // eslint-disable-line no-unused-vars
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server?.close(); await db?.close(); });

test('a payment date set by hand stays through the next push and startup; cleared, it has none', async () => {
  const push = { source: 'qs', external_id: 'k1', commodity: 'Canola', quantity: 100, unit: 'bu', total_value: 1000, contract_period_end: addDays(T, 40) };
  const id = (await send('POST', '/c/ingest', push)).body.results[0].id;
  assert.equal(toISODate((await row(id)).expected_payment_date), addDays(T, 40));

  const inForecast = async () => JSON.stringify((await loadForecast({ months: 12 })).flows).includes(`contract:${id}`);
  assert.equal(await inForecast(), true);

  assert.equal((await send('PATCH', `/c/${id}`, { expected_payment_date: addDays(T, 60) })).status, 200);
  await send('POST', '/c/ingest', push);
  await applyContractRules(pool);
  assert.equal(toISODate((await row(id)).expected_payment_date), addDays(T, 60));

  await send('PATCH', `/c/${id}`, { expected_payment_date: null });
  await send('PATCH', `/c/${id}`, { notes: 'still open' }); // another change leaves it cleared
  await send('POST', '/c/ingest', { ...push, notes: 'x' });
  await applyContractRules(pool);
  const c = await row(id);
  assert.equal(c.expected_payment_date, null);
  assert.equal(c.status, 'open');
  assert.deepEqual(contractParts(c, T), [{ amount: 1000, date: null, part: 'open' }]);
  assert.equal(await inForecast(), false);

  await send('PATCH', `/c/${id}`, { payment_date_rule: true });
  assert.equal(toISODate((await row(id)).expected_payment_date), addDays(T, 40));
  assert.equal((await send('PATCH', `/c/${id}`, { expected_payment_date: 'soon' })).status, 400);
  assert.equal((await send('PATCH', `/c/${id}`, { expected_date: null })).status, 400, 'a field it cannot change is an error, not ok');
});

test('a spread or condor counts once, its net unchanged; single legs and stock as they were', () => {
  const leg = (id, day, occ, side, price, effect, quantity = 1) => ({ id, time: `2026-12-${day}T10:00:00-05:00`, occ, side, quantity, price, effect });
  const { fills, errors } = readFills({ fills: [
    leg('a:1', '01', 'KO261218C00070000', 'buy', 2, 'open'), leg('a:2', '01', 'KO261218C00072000', 'sell', 1, 'open'),
    leg('b', '02', 'KO261218C00070000', 'sell', 3, 'close'), leg('c', '03', 'KO261218C00072000', 'buy', 1.5, 'close'), // legs closed apart
    leg('d:1', '01', 'PG261218P00140000', 'buy', 0.5, 'open'), leg('d:2', '01', 'PG261218P00145000', 'sell', 1, 'open'),
    leg('d:3', '01', 'PG261218C00160000', 'sell', 1, 'open'), leg('d:4', '01', 'PG261218C00165000', 'buy', 0.5, 'open'),
    leg('e:1', '04', 'PG261218P00140000', 'sell', 0.1, 'close'), leg('e:2', '04', 'PG261218P00145000', 'buy', 0.2, 'close'),
    leg('e:3', '04', 'PG261218C00160000', 'buy', 0.2, 'close'), leg('e:4', '04', 'PG261218C00165000', 'sell', 0.1, 'close'),
    leg('f', '01', 'KO261218P00060000', 'buy', 1, 'open'), leg('g', '02', 'KO261218P00060000', 'sell', 0.4, 'close'),
    { id: 'h', time: '2026-12-01T10:00:00-05:00', symbol: 'KO', side: 'buy', quantity: 10, price: 60 },
    { id: 'i', time: '2026-12-02T10:00:00-05:00', symbol: 'KO', side: 'sell', quantity: 10, price: 61 },
  ] });
  assert.deepEqual(errors, []);
  const { trades } = roundTrips(fills, '2026-12-05');
  const whole = wholeTrades(trades);
  assert.equal(trades.length, 8);
  assert.equal(whole.length, 4);
  assert.equal(stats(whole).net, stats(trades).net);
  assert.equal(stats(whole).trades, 4);
  const spread = whole.find((t) => t.structure === 'Call debit spread');
  assert.equal(spread.pnl, 50);
  assert.equal(spread.close_date, '2026-12-03');
  assert.equal(whole.find((t) => t.structure === 'Iron condor').legs.length, 4);
  const net = (ts) => Object.fromEntries(groupStats(ts, (t) => t.symbol).map((g) => [g.label, g.net]));
  assert.deepEqual(net(whole), net(trades));
  // A leg still open: the spread isn't counted as closed.
  const half = wholeTrades(roundTrips(fills.filter((f) => f.fill_id !== 'c'), '2026-12-05').trades);
  assert.equal(half.find((t) => t.structure === 'Call debit spread').status, 'open');
  assert.equal(stats(half).trades, 3);
});

test('a cull with no sale booked is listed, not counted as landing today (#570)', async () => {
  const cull = { source: 'cattle-manager', name: 'Cull cow sales', updated_at: new Date().toISOString() };
  assert.equal(undatedCull({ ...cull, start_date: T }, T), true);
  assert.equal(undatedCull({ ...cull, start_date: addDays(T, 20) }, T), false, 'a date ahead is a real one');
  assert.equal(undatedCull({ ...cull, name: 'Calf sales', start_date: T }, T), false);
  await db.query(`INSERT INTO cash_estimates (source, external_id, name, direction, amount, start_date, segment) VALUES
    ('cattle-manager', 'c-now', 'Cull cow sales', 'inflow', 500, $1, 'livestock'), ('cattle-manager', 'c-later', 'Cull cow sales', 'inflow', 700, $2, 'livestock')`, [T, addDays(T, 20)]);
  const f = await loadForecast({ months: 12 });
  assert.deepEqual(f.flows.filter((x) => x.label === 'Cull cow sales').map((x) => x.amount), [700]);
  assert.deepEqual(f.inventory.undated.map((x) => x.amount), [500]);
});

test('a stop reached only by the model is said as modelled, not as a fact (#592)', () => {
  const legs = (iv) => [{ side: 'short', type: 'put', strike: 38, expiry: '2026-11-27', contracts: 1, premium: 0.42, iv }, { side: 'long', type: 'put', strike: 32, expiry: '2026-11-27', contracts: 1, premium: 0.02, iv }];
  const stop = (iv) => ruleChecks(structures(legs(iv))[0], 36, { now: new Date('2026-11-24T20:00:00Z'), settings: DEFAULTS }).checks.find((c) => c.rule === 'stop');
  assert.equal(stop(null).level, 'warn');
  assert.match(stop(null).text, /^Modelled, not a live price/);
  assert.equal(stop(0.5).level, 'bad');
});
