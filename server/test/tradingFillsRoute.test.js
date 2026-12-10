// #410 (Dec 10): Andrew had two real Wealthsimple fills to enter and the bridge said "POST /api/trading/fills → no such
// route": the bot's fill route lives under /api/sentinel, which the bridge never reaches. Money Hub's own trading routes
// now take a fill too, with the same checks.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { listRoutes, checkRequest } from '../lib/sentinelBridge.js';
import tradingRoute from '../routes/trading.js';

let server;
let base;
let app;
before(async () => {
  app = express();
  app.use(express.json());
  app.use('/api/trading', tradingRoute);
  await new Promise((ok) => { server = app.listen(0, ok); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server?.close());

test('the bridge can reach POST /api/trading/fills', () => {
  const routes = listRoutes(app);
  assert.ok(routes.some((r) => r.method === 'POST' && r.path === '/api/trading/fills'));
  const chk = checkRequest(routes, { method: 'POST', path: '/api/trading/fills' });
  assert.equal(chk.error, undefined);
});

test('a bad fill is refused whole, with what to fix', async () => {
  const r = await fetch(`${base}/api/trading/fills`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ by: 'Andrew' }) });
  assert.equal(r.status, 422);
  assert.match((await r.json()).error, /Nothing saved.*fills/);
});
