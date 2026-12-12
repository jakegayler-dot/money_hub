// The GST return counts each purchase's GST once (#436, Jake Dec 12; Malcolm's audit of Q2 2026): a land rent bill
// marked paid on its own (no payment on file) and the cheque that paid it, which came in from the bank, both claimed
// the same $2,182.50. Also: an unpaid bill for next year isn't claimed now, and mortgage and NSF lines carry no GST.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import express from 'express';
import { PGlite } from '@electric-sql/pglite';
import { pool } from '../db.js';
import { gstReturn, likelyBillPayments } from '../lib/gstReturn.js';
import { linkBillToTransaction } from '../lib/postings.js';
import billsRoute from '../routes/bills.js';
import taxRoute from '../routes/tax.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pgLike = { 1082: (s) => s, 1700: (s) => s };
let db, q, server, base, ops;
const one = async (sql, p = []) => (await db.query(sql, p)).rows[0];
const Y = new Date().getFullYear() - 1;
const Q1 = `${Y}-01-01`;
const Q2 = `${Y}-04-01`;
const Q4 = `${Y}-10-01`;
const id = {};

const payee = async (name) => (await one('INSERT INTO payees (name) VALUES ($1) RETURNING id', [name])).id;
const bill = async (name, { payee: p = null, amount, gst = null, due, received = null, status = 'paid', paid = null, created = null }) => (await one(
  `INSERT INTO bills (name, ledger, amount, frequency, received_date, due_date, status, paid_date, payee_id, has_gst, gst_amount, subtotal_amount, segment, created_at)
   VALUES ($1, 'business', $2, 'one_time', $3, $4, $5, $6, $7, $8, $9, $10, 'grain', COALESCE($11::timestamptz, now())) RETURNING id`,
  [name, amount, received, due, status, paid, p, gst != null, gst ?? 0, amount - (gst ?? 0), created])).id;
const txn = async ({ date, amount, description, payee: p = null, gst = null }) => (await one(
  `INSERT INTO transactions (account_id, ledger, date, amount, description, segment, payee_id, gst_amount)
   VALUES ($1, 'business', $2, $3, $4, 'grain', $5, $6) RETURNING id`, [ops, date, amount, description, p, gst])).id;
const send = (method, path, body) => fetch(base + path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

before(async () => {
  db = new PGlite({ parsers: pgLike });
  await db.exec(readFileSync(join(__dirname, '..', 'schema.sql'), 'utf8'));
  q = (text, params) => (/^\s*SET TRANSACTION/i.test(text) ? { rows: [] } : db.query(text, params));
  pool.query = q;
  pool.connect = async () => ({ query: q, release() {} });
  ops = (await one(`INSERT INTO accounts (name, ledger, account_type, opening_balance, segment) VALUES ('Ops', 'business', 'operating', 0, 'grain') RETURNING id`)).id;
  id.sk = await payee('101260740 SK Ltd');
  id.glen = await payee('Glen Dancey');
  // Bill 17 and cheque #584: the rent marked paid in September with no payment, the cheque cleared in April.
  id.rent = await bill('101260740 SK Ltd land rent', { payee: id.sk, amount: 45832.5, gst: 2182.5, due: `${Y}-04-07`, paid: `${Y}-09-28` });
  id.cheque = await txn({ date: `${Y}-04-07`, amount: -45832.5, description: 'Cheque #584', gst: 2182.5 });
  // Bill 15 and cheque #630: Glen Dancey's rent, the cheque carries his name.
  id.glenBill = await bill('Glen Dancey rent', { payee: id.glen, amount: 4908.75, gst: 233.75, due: `${Y}-05-06`, paid: `${Y}-05-06` });
  id.glenCheque = await txn({ date: `${Y}-05-04`, amount: -4908.75, description: 'Cheque #630', payee: id.glen, gst: 233.75 });
  // Same amount, someone else: not a pair.
  id.other = await txn({ date: `${Y}-05-10`, amount: -4908.75, description: 'Hauling', payee: await payee('Somebody Else'), gst: 233.75 });

  const app = express();
  app.use(express.json());
  app.use('/api/bills', billsRoute);
  app.use('/api/tax', taxRoute);
  app.use((err, req, res, next) => res.status(err.status || 400).json({ error: err.message })); // eslint-disable-line no-unused-vars
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server?.close(); await db?.close(); });

test('a paid bill and the cheque that paid it: the GST is claimed once, on the bill, and both wait to be linked', async () => {
  const pairs = await likelyBillPayments(Q2, `${Y}-06-30`);
  assert.deepEqual(pairs.map((p) => [p.bill_id, p.transaction_id]).sort(), [[id.rent, id.cheque], [id.glenBill, id.glenCheque]].sort());

  const r = await gstReturn(Q2);
  const tx = (t) => r.expenses.find((e) => e.transaction_id === t);
  const b = (x) => r.expenses.find((e) => e.bill_id === x);
  assert.deepEqual([tx(id.cheque).itc, tx(id.cheque).flags, tx(id.cheque).counted_on_bill], [0, ['likely_paid_bill'], 2182.5]);
  assert.equal(tx(id.glenCheque).itc, 0);
  assert.equal(b(id.rent).itc, 2182.5);
  assert.ok(b(id.rent).flags.includes('likely_paid_twice'));
  assert.equal(tx(id.other).itc, 233.75, "another payee's payment of the same amount is its own purchase");
  // Before: 2,182.50 + 233.75 on the bills and the same again on the cheques, plus the hauling.
  assert.equal(r.lines[106], 2650);
  assert.equal(r.flags.likely_duplicates.length, 2);
  assert.equal(r.ready, false, 'not ready until each pair is linked or said to be different');
});

test('the automatic matching leaves a paid bill alone; linking it by name works, by POST or PUT', async () => {
  await assert.rejects(linkBillToTransaction({ query: q }, id.rent, id.cheque), /already marked paid/);

  const r1 = await send('POST', `/api/bills/${id.rent}/link`, { paid_from: id.cheque });
  assert.equal(r1.status, 200, await r1.text());
  const rent = await one('SELECT status, linked_transaction_id, paid_date FROM bills WHERE id = $1', [id.rent]);
  assert.deepEqual([rent.status, rent.linked_transaction_id, rent.paid_date], ['paid', id.cheque, `${Y}-04-07`]);
  assert.equal((await one("SELECT COUNT(*)::int AS n FROM bills WHERE name = '101260740 SK Ltd land rent'")).n, 1, "a one-time bill isn't rolled forward");

  const r2 = await send('PUT', `/api/bills/${id.glenBill}`, { paid_from: id.glenCheque });
  assert.equal(r2.status, 200, await r2.text());
  assert.equal((await one('SELECT linked_transaction_id FROM bills WHERE id = $1', [id.glenBill])).linked_transaction_id, id.glenCheque);

  const bad = await send('POST', `/api/bills/${id.glenBill}/link`, {});
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /transaction_id/, 'says what to send');

  const r = await gstReturn(Q2);
  assert.ok(!r.expenses.some((e) => e.transaction_id === id.cheque || e.transaction_id === id.glenCheque), 'the cheques are payments of bills now');
  assert.ok(r.expenses.every((e) => !e.likely_pair));
  assert.equal(r.lines[106], 2650, 'the same ITC, counted once');
});

test('a pair said to be different: both count, and it is not asked again', async () => {
  const shop = await payee('Valley Repair');
  const inv = await bill('Valley Repair #77', { payee: shop, amount: 1050, gst: 50, due: `${Y}-02-10`, received: `${Y}-02-01`, paid: `${Y}-02-11` });
  const pay = await txn({ date: `${Y}-02-11`, amount: -1050, description: 'Valley Repair', payee: shop, gst: 50 });
  let r = await gstReturn(Q1);
  assert.equal(r.lines[106], 50);
  const res = await send('POST', '/api/tax/gst/not-same', { bill_id: inv, transaction_id: pay });
  assert.equal(res.status, 200, await res.text());
  r = await gstReturn(Q1);
  assert.equal(r.flags.likely_duplicates.length, 0);
  assert.equal(r.lines[106], 100);
});

test("an unpaid bill with no invoice date counts when it's due, not when it was entered", async () => {
  const next = await bill('Glen Dancey 2027 rent', { payee: id.glen, amount: 4908.75, gst: 233.75, due: `${Y + 1}-05-06`, status: 'unpaid', created: `${Y}-12-01T12:00:00Z` });
  const invoiced = await bill('Nutrien fall invoice', { amount: 2100, gst: 100, due: `${Y + 1}-03-01`, received: `${Y}-11-20`, status: 'unpaid' });
  const q4 = await gstReturn(Q4);
  assert.ok(!q4.expenses.some((e) => e.bill_id === next), 'next year\'s rent is not claimed this quarter');
  assert.equal(q4.expenses.find((e) => e.bill_id === invoiced)?.itc, 100, 'an invoice dated in the quarter still counts');
  const due = await gstReturn(`${Y + 1}-04-01`);
  assert.equal(due.expenses.find((e) => e.bill_id === next)?.itc, 233.75);
});

test('mortgage payments and NSF items carry no GST', async () => {
  const fcc = await txn({ date: `${Y}-03-01`, amount: -1500, description: 'FCC MORTGAGE PMT' });
  const nsf = await txn({ date: `${Y}-03-05`, amount: -248.6, description: 'NSF RETURNED ITEM' });
  const parts = await txn({ date: `${Y}-03-09`, amount: -105, description: 'Parts' });
  const r = await gstReturn(Q1);
  const e = (t) => r.expenses.find((x) => x.transaction_id === t);
  assert.deepEqual([e(fcc).treatment, e(fcc).flags], ['exempt', []]);
  assert.deepEqual([e(nsf).treatment, e(nsf).flags], ['exempt', []]);
  assert.ok(e(parts).flags.includes('no_receipt_gst_unknown'), 'an uncategorized purchase is still asked about');
  assert.equal(r.flags.gst_missing.count, 1);
  assert.equal(r.flags.gst_missing.itc_up_to, 5);
});
