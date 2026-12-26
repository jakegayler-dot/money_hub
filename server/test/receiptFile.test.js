// A document Andrew files on a ledger entry once Jake says yes (Dec 26): kept where it's put, once, and the entry itself is unchanged.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import express from 'express';
import { PGlite } from '@electric-sql/pglite';
process.env.SENTINEL_ACTION_KEY = 'test-action-key';
const { pool } = await import('../db.js');
const { default: actions } = await import('../routes/sentinelActions.js');

const here = dirname(fileURLToPath(import.meta.url));
let db, server, base, tx;
const one = async (sql, p = []) => (await db.query(sql, p)).rows[0];
const send = (body, key = 'test-action-key') => fetch(`${base}/receipt-file`, { method: 'POST', headers: { 'Content-Type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify(body) });
const PDF = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(300 * 1024, 7)]).toString('base64');

before(async () => {
  db = new PGlite({ parsers: { 1082: (s) => s, 1700: (s) => s } });
  await db.exec(readFileSync(join(here, '..', 'schema.sql'), 'utf8'));
  pool.query = (text, params) => db.query(text, params);
  const acct = (await one(`INSERT INTO accounts (name, ledger, account_type, opening_balance) VALUES ('Farm', 'business', 'operating', 0) RETURNING id`)).id;
  tx = (await one(`INSERT INTO transactions (account_id, ledger, date, amount, description) VALUES ($1, 'business', '2026-12-16', -1300, 'SASKPOWER') RETURNING id`, [acct])).id;
  const app = express();
  app.use(express.json({ limit: '25mb' }));
  app.use('/', actions);
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server?.close(); await db?.close(); });

test('a PDF is filed on the entry once, and nothing on the entry changes', async () => {
  const was = await one('SELECT * FROM transactions WHERE id = $1', [tx]);
  const r = await send({ transaction_id: tx, data_base64: PDF });
  assert.equal(r.status, 201, await r.clone().text());
  assert.equal((await (await send({ transaction_id: tx, data_base64: PDF })).json()).already, true);
  const { rows } = await db.query('SELECT status, mime, transaction_id, extracted FROM receipts');
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].status, rows[0].mime, rows[0].transaction_id, rows[0].extracted.total], ['filed', 'application/pdf', tx, 1300]);
  assert.deepEqual(await one('SELECT * FROM transactions WHERE id = $1', [tx]), was);
});

test('no key, no such entry, or not a document: refused', async () => {
  assert.equal((await send({ transaction_id: tx, data_base64: PDF }, 'wrong')).status, 401);
  assert.equal((await send({ transaction_id: 99999, data_base64: PDF })).status, 404);
  assert.equal((await send({ transaction_id: tx, data_base64: Buffer.from('hello there, not a file').toString('base64') })).status, 415);
  assert.equal((await send({ data_base64: PDF })).status, 400);
});
