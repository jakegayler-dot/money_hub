// #499 (Dec 16): the UBER Dec 31 65/66 call credit spread, 2 contracts, opened Dec 10 and closed Dec 15 (buy 2x 65 call @0.09,
// sell 2x 66 call @0), still showed open: positions held 65 call -2 and 66 call +2, the book kept journal:UBER and its "50% of the
// credit is in" alert, and Dec 15's closed list had no UBER, while the day's realized counted the close. The close fills match the
// contracts exactly, so the journal held 4 opening contracts a leg: the Dec 10 spread entered by hand from the broker's email (#410)
// and the same fills under another sender's ids. Now the day and the journal list fills that look sent twice, and one can be set
// aside (kept, never deleted) so the spread closes; put back, it is as before.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import express from 'express';
import { PGlite } from '@electric-sql/pglite';
import { pool } from '../db.js';
import { saveFills, dayView, journal, openPositions, setAside, likelyDuplicates } from '../lib/trading.js';
import { listRoutes, checkRequest } from '../lib/sentinelBridge.js';
import tradingRoute from '../routes/trading.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
let db;
let server;
let base;
let app;

const leg = (id, time, strike, side, price, effect) => ({ id, time, underlying: 'UBER', kind: 'option', type: 'call', strike, expiry: '2026-12-31', side, quantity: 2, price, effect });
const OPEN_BY_HAND = [leg('uber-1210-65c', '2026-12-10T10:30:00-05:00', 65, 'sell', 0.42, 'open'), leg('uber-1210-66c', '2026-12-10T10:30:00-05:00', 66, 'buy', 0.21, 'open')];
const OPEN_BY_BOT = [leg('19b0c1d2e3f40a11:0', '2026-12-10T10:30:12-05:00', 65, 'sell', 0.42, 'open'), leg('19b0c1d2e3f40a11:1', '2026-12-10T10:30:12-05:00', 66, 'buy', 0.21, 'open')];
const CLOSE = [leg('1a27a3513e76f642:0', '2026-12-15T09:57:00-05:00', 65, 'buy', 0.09, 'close'), leg('1a27a3513e76f642:1', '2026-12-15T09:57:00-05:00', 66, 'sell', 0, 'close')];
const deps = { closeOf: async () => null, ledger: async () => null, fx: async () => null };

before(async () => {
  db = new PGlite({ parsers: { 1082: (s) => s, 1700: (s) => s } });
  await db.exec(readFileSync(join(__dirname, '..', 'schema.sql'), 'utf8'));
  const q = (text, params) => (/^\s*SET TRANSACTION/i.test(text) ? { rows: [] } : db.query(text, params));
  pool.query = q;
  pool.connect = async () => ({ query: q, release() {} });
  await saveFills({ fills: OPEN_BY_HAND }, { by: 'Andrew' });
  await saveFills({ fills: OPEN_BY_BOT }, { by: 'grok' });
  await saveFills({ fills: CLOSE }, { by: 'grok' });
  app = express();
  app.use(express.json());
  app.use('/api/trading', tradingRoute);
  await new Promise((ok) => { server = app.listen(0, ok); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server?.close(); await db?.close(); });

const uber = (ps) => ps.filter((p) => p.symbol === 'UBER').map((p) => [p.strike, p.quantity]);

test('the spread entered twice: still open after its close, and the day says which fills look sent twice', async () => {
  assert.deepEqual(uber(await openPositions('2026-12-16')), [[65, -2], [66, 2]]); // what he saw
  const d15 = await dayView('2026-12-15', deps);
  assert.equal(d15.closed.filter((t) => t.symbol === 'UBER').length, 0);
  const d16 = await dayView('2026-12-16', deps);
  const dup = d16.possible_duplicates; // the open position's opening day, from the day it is still held
  assert.deepEqual(dup.map((g) => [g.key, g.side, g.fills.map((f) => f.sent_by).sort()]),
    [['UBER 2026-12-31 65 call', 'sell', ['Andrew', 'grok']], ['UBER 2026-12-31 66 call', 'buy', ['Andrew', 'grok']]]);
  assert.equal((await dayView('2026-12-10', deps)).possible_duplicates.length, 2);
  assert.equal((await journal()).possible_duplicates.length, 2);
});

test('set aside the hand-entered copy: the spread closes Dec 15 with its whole P&L; put back, it is as before', async () => {
  try {
    for (const id of ['uber-1210-65c', 'uber-1210-66c']) await setAside({ fill_id: id, reason: 'entered twice: the bot sent the same Dec 10 email', by: 'Vince' });
    assert.deepEqual(uber(await openPositions('2026-12-16')), []);
    const d15 = await dayView('2026-12-15', deps);
    const closed = d15.closed.filter((t) => t.symbol === 'UBER').map((t) => [t.strike, t.status, t.pnl]).sort();
    assert.deepEqual(closed, [[65, 'closed', 66], [66, 'closed', -42]]); // (0.42 - 0.09) x 200 and (0 - 0.21) x 200: +24 net
    assert.equal(d15.realized, 24);
    const d10 = await dayView('2026-12-10', deps);
    assert.deepEqual(d10.possible_duplicates, []);
    assert.deepEqual(d10.set_aside.map((f) => [f.fill_id, f.voided_by]).sort(), [['uber-1210-65c', 'Vince'], ['uber-1210-66c', 'Vince']]);
    assert.equal(d10.fills.length, 2);
    // the row is kept, and a fill sent again with the same id stays set aside
    await saveFills({ fills: [OPEN_BY_HAND[0]] }, { by: 'Andrew' });
    assert.deepEqual(uber(await openPositions('2026-12-16')), []);
  } finally {
    for (const id of ['uber-1210-65c', 'uber-1210-66c']) await setAside({ fill_id: id, restore: true });
  }
  assert.deepEqual(uber(await openPositions('2026-12-16')), [[65, -2], [66, 2]]);
});

test('setting aside needs a reason and a real fill', async () => {
  await assert.rejects(setAside({ fill_id: 'uber-1210-65c' }), (e) => e.status === 422);
  await assert.rejects(setAside({ fill_id: 'nope', reason: 'x' }), (e) => e.status === 404);
});

test('the bridge can reach POST /api/trading/set-aside, and it answers', async () => {
  const routes = listRoutes(app);
  assert.equal(checkRequest(routes, { method: 'POST', path: '/api/trading/set-aside' }).error, undefined);
  const r = await fetch(`${base}/api/trading/set-aside`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ fill_id: 'nope', reason: 'x' }) });
  assert.equal(r.status, 404);
});

test('likelyDuplicates: one fill per id is never flagged; two real fills alike are flagged, never dropped', () => {
  const f = (id, fill_id, price) => ({ id, fill_id, filled_at: '2026-12-10T15:30:00.000Z', trade_date: '2026-12-10', symbol: 'UBER', kind: 'option', opt_type: 'call', strike: 65, expiry: '2026-12-31', side: 'sell', quantity: 2, price, effect: 'open' });
  assert.deepEqual(likelyDuplicates([f(1, 'a', 0.42), f(2, 'b', 0.40)]), []);
  assert.equal(likelyDuplicates([f(1, 'a', 0.42), f(2, 'b', 0.42)])[0].fills.length, 2);
});
