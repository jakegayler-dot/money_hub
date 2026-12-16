// A receipt put on its bill by hand (Dec 16, #504): the tax agent had 22 unmatched receipts and
// PATCH {bill_id} answered 200 and changed nothing; /match and /link had no route.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import express from 'express';
import { PGlite } from '@electric-sql/pglite';
import { pool } from '../db.js';
import receiptsRoute from '../routes/receipts.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pgLike = { 1082: (s) => s, 1700: (s) => s };
let db, server, base, acct;
const one = async (sql, p = []) => (await db.query(sql, p)).rows[0];

before(async () => {
  db = new PGlite({ parsers: pgLike });
  await db.exec(readFileSync(join(__dirname, '..', 'schema.sql'), 'utf8'));
  const q = (text, params) => (/^\s*SET TRANSACTION/i.test(text) ? { rows: [] } : db.query(text, params));
  pool.query = q;
  pool.connect = async () => ({ query: q, release() {} });
  acct = (await one(`INSERT INTO accounts (name, ledger, account_type, opening_balance) VALUES ('Farm', 'business', 'operating', 0) RETURNING id`)).id;
  const app = express();
  app.use(express.json());
  app.use('/api/receipts', receiptsRoute);
  app.use((err, req, res, next) => res.status(err.status || 500).json({ error: err.message })); // as index.js
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server?.close(); await db?.close(); });

const send = (method, path, body) => fetch(base + path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const receipt = async (party) => (await one(
  `INSERT INTO receipts (mime, bytes, image, status, extracted) VALUES ('image/jpeg', 1, '\\x00', 'unmatched', $1) RETURNING id`,
  [{ is_receipt: true, doc_type: 'receipt', party, date: '2026-12-03', total: 4908.75, gst: 233.75 }])).id;
const row = (id) => one('SELECT status, bill_id, transaction_id, extracted FROM receipts WHERE id = $1', [id]);

test('PATCH { bill_id } puts the receipt on a paid bill: its vendor, its payment, matched', async () => {
  const vendor = (await one(`INSERT INTO payees (name) VALUES ('Glen Dancey') RETURNING id`)).id;
  const tx = (await one(`INSERT INTO transactions (account_id, ledger, date, amount, description) VALUES ($1, 'business', '2026-12-08', -4908.75, 'CHQ 1043') RETURNING id`, [acct])).id;
  const bill = (await one(`INSERT INTO bills (name, ledger, amount, due_date, status, paid_date, linked_transaction_id, payee_id)
    VALUES ('Land rent Dec half', 'business', 4908.75, '2026-12-08', 'paid', '2026-12-08', $1, $2) RETURNING id`, [tx, vendor])).id;
  const id = await receipt('Blueline');
  const r = await send('PATCH', `/api/receipts/${id}`, { bill_id: bill });
  assert.equal(r.status, 200, await r.clone().text());
  const got = await row(id);
  assert.equal(got.status, 'matched');
  assert.equal(got.bill_id, bill);
  assert.equal(got.transaction_id, tx);
  assert.equal(got.extracted.party, 'Glen Dancey');
  assert.equal(got.extracted.party_read, 'Blueline');
  assert.equal((await r.json()).bill_id, bill, 'the reply shows it');
});

test('POST /attach, /match and /link with { bill_id }: an unpaid bill holds it until it is paid', async () => {
  const bill = (await one(`INSERT INTO bills (name, ledger, amount, due_date) VALUES ('Prairie North Co-op', 'business', 120.5, '2026-12-30') RETURNING id`)).id;
  for (const verb of ['attach', 'match', 'link']) {
    const id = await receipt('PNC');
    const r = await send('POST', `/api/receipts/${id}/${verb}`, { bill_id: bill });
    assert.equal(r.status, 200, `${verb}: ${await r.clone().text()}`);
    const body = await r.json();
    assert.equal(body.status, 'billed');
    assert.equal(body.receipt.bill_name, 'Prairie North Co-op');
    const got = await row(id);
    assert.deepEqual([got.status, got.bill_id, got.transaction_id, got.extracted.party], ['billed', bill, null, 'Prairie North Co-op']);
  }
});

test('PUT { transaction_id } attaches to the entry; nothing to attach to, or a bill that is not there, says so', async () => {
  const tx = (await one(`INSERT INTO transactions (account_id, ledger, date, amount, description) VALUES ($1, 'business', '2026-12-04', -64.2, 'UBER') RETURNING id`, [acct])).id;
  const id = await receipt('Uber');
  assert.equal((await send('PUT', `/api/receipts/${id}`, { transaction_id: tx })).status, 200);
  assert.deepEqual(Object.values(await one('SELECT status, transaction_id FROM receipts WHERE id = $1', [id])), ['matched', tx]);

  const other = await receipt('Shoppers');
  const none = await send('POST', `/api/receipts/${other}/attach`, {});
  assert.equal(none.status, 400);
  assert.match((await none.json()).error, /bill_id|transaction_id/);
  assert.equal((await send('POST', `/api/receipts/${other}/attach`, { bill_id: 999999 })).status, 404);
  assert.equal((await row(other)).status, 'unmatched', 'left as it was');
});
