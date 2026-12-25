// Last year's tax owing for the Dec 31 instalment (Andrew #548): PUT /income/instalment answered ok to
// { prior_year_owing } and saved nothing, and cleared a payment already marked. Real schema (PGlite).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import express from 'express';
import { PGlite } from '@electric-sql/pglite';
import { pool } from '../db.js';
import taxRoute from '../routes/tax.js';
import { taxItems } from '../lib/calendar.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pgLike = { 1082: (s) => s, 1700: (s) => s };
const year = new Date().getFullYear();
let db, server, base;
const put = async (path, body) => {
  const r = await fetch(`${base}${path}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};
const instalment = async () => (await (await fetch(`${base}/income?year=${year}`)).json()).instalment;

before(async () => {
  db = new PGlite({ parsers: pgLike });
  await db.exec(readFileSync(join(__dirname, '..', 'schema.sql'), 'utf8'));
  const q = (text, params) => (/^\s*SET TRANSACTION/i.test(text) ? { rows: [] } : db.query(text, params));
  pool.query = q;
  pool.connect = async () => ({ query: q, release() {} });
  const { rows: [a] } = await db.query(`INSERT INTO accounts (name, ledger, account_type, opening_balance, segment) VALUES ('Ops', 'business', 'operating', 0, 'grain') RETURNING id`);
  await db.query(`INSERT INTO transactions (account_id, ledger, date, amount, description, segment) VALUES ($1, 'business', $2, 120000, 'Canola', 'grain')`, [a.id, `${year}-01-01`]);
  const app = express();
  app.use(express.json());
  app.use('/api/tax', taxRoute);
  app.use((err, req, res, next) => res.status(err.status || 500).json({ error: err.message })); // eslint-disable-line no-unused-vars
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}/api/tax`;
});
after(async () => { server?.close(); await db?.close(); });

test("last year's figure saves and reads back, and the lower method is what's due", async () => {
  const first = await instalment();
  assert.equal(first.prior_year_owing, null);
  assert.equal(first.amount_from, 'estimate');
  const r = await put('/income/instalment', { year, prior_year_owing: 11411.27 });
  assert.equal(r.status, 200);
  const ins = await instalment();
  assert.deepEqual(r.body.instalment, ins, 'the answer is what was saved');
  assert.equal(ins.prior_year_owing, 11411.27);
  assert.equal(ins.prior_year_method, 7607.51);
  assert.ok(ins.estimate_method > 7607.51);
  assert.equal(ins.amount, 7607.51);
  assert.equal(ins.amount_from, 'prior_year');
  assert.equal(ins.prior_year_status, 'unassessed');
  const due = (await taxItems(`${year}-12-01`, `${year}-12-31`)).find((i) => i.id === `tax:inst:${year}`);
  assert.equal(due.amount, -7607.51);
  assert.match(due.notes, /unassessed/);
});

test('a field it does not know is refused, and nothing in that request is saved', async () => {
  for (const [path, body] of [
    ['/income/instalment', { year, owing: 5000 }],
    ['/income/instalment', { year, prior_year_owing: 5000, owing: 5000 }],
    ['/income/settings', { year, prior_year_owing: 5000, prior: 1 }],
    ['/income/settings', { year, prior_year_owing: 5000, cca: -1 }],
    ['/income/instalment', { year, prior_year_owing: 'about 5000' }],
    ['/income/instalment', { year, prior_year_owing: 5000, paid: 'yes' }],
    ['/income/instalment', { year: 'last', prior_year_owing: 5000 }],
    ['/income/instalment', { year, amount: 5000 }],
    ['/income/instalment', { year }],
  ]) {
    const r = await put(path, body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.ok(r.body.error);
  }
  assert.match((await put('/income/instalment', { owing: 1 })).body.error, /owing.*prior_year_owing/);
  assert.equal((await instalment()).prior_year_owing, 11411.27);
});

test("a payment marked paid stays when last year's figure changes; undo still works", async () => {
  await put('/income/instalment', { year, paid: true, date: `${year}-12-29`, amount: 7607.51 });
  await put('/income/instalment', { year, prior_year_owing: 12000, prior_year_assessed: true });
  let ins = await instalment();
  assert.deepEqual(ins.paid, { date: `${year}-12-29`, amount: 7607.51 });
  assert.equal(ins.prior_year_status, 'assessed');
  await put('/income/instalment', { year, paid: false });
  ins = await instalment();
  assert.equal(ins.paid, null);
  assert.equal(ins.prior_year_owing, 12000, 'undoing the payment leaves the figure');
  // A new figure is unassessed again; clearing it goes back to the estimate.
  await put('/income/settings', { year, prior_year_owing: 11000 });
  assert.equal((await instalment()).prior_year_status, 'unassessed');
  await put('/income/settings', { year, cca: null, prior_year_owing: null, prior_year_assessed: true });
  ins = await instalment();
  assert.equal(ins.prior_year_owing, null);
  assert.equal(ins.prior_year_status, null);
  assert.equal(ins.amount_from, 'estimate');
});
