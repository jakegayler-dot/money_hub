// #515 (Dec 17), loan 4 (AAFC RAPP): payments linked in one schedule rebuild were all unpaid again after the next
// one, and re-posting the Nov 4 statement left a second, unpaid Dec 1 payment beside the Dec 1 one already paid on
// Dec 4. A rebase keeps payments made after the statement, a rebuild puts every ledger entry back, a link comes off
// without a duplicate, a payment from before the schedule's first one links as its own line, and a verify can say
// what it would do (the rate change too) and keep a rate step.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import express from 'express';
import { PGlite } from '@electric-sql/pglite';
import { pool } from '../db.js';
import loansRoute from '../routes/loans.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pgLike = { 1082: (s) => s, 1700: (s) => s };
let db, server, base, acct;
const one = async (sql, p = []) => (await db.query(sql, p)).rows[0];
const all = async (sql, p = []) => (await db.query(sql, p)).rows;
const call = async (method, path, body) => {
  const r = await fetch(`${base}/api/loans${path}`, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: r.status === 204 ? null : await r.json() };
};
const rowsOf = (loan) => all(
  `SELECT id, due_date::text AS d, paid, is_extra, is_adjustment, linked_transaction_id AS tx, principal_amount::float AS p, interest_amount::float AS i
   FROM loan_payments WHERE loan_id = $1 ORDER BY due_date, id`, [loan]);
const owed = async (loan) => Number((await one(
  `SELECT l.principal - COALESCE((SELECT SUM(principal_amount) FROM loan_payments WHERE loan_id = l.id AND paid), 0) AS v FROM loans l WHERE id = $1`, [loan])).v);

before(async () => {
  db = new PGlite({ parsers: pgLike });
  await db.exec(readFileSync(join(__dirname, '..', 'schema.sql'), 'utf8'));
  const q = (text, params) => (/^\s*SET TRANSACTION/i.test(text) ? { rows: [] } : db.query(text, params));
  pool.query = q;
  pool.connect = async () => ({ query: q, release() {} });
  acct = (await one(`INSERT INTO accounts (name, ledger, account_type, opening_balance) VALUES ('RBC Farm', 'business', 'operating', 0) RETURNING id`)).id;
  const app = express();
  app.use(express.json());
  app.use('/api/loans', loansRoute);
  app.use((err, req, res, next) => res.status(err.status || 500).json({ error: err.message })); // eslint-disable-line no-unused-vars
  await new Promise((ok) => { server = app.listen(0, ok); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server?.close(); await db?.close(); });

const PAID_ON = ['2026-04-02', '2026-05-01', '2026-06-01', '2026-07-02', '2026-08-01', '2026-09-01', '2026-10-01', '2026-11-02', '2026-12-04'];

test('loan 4: every payment links, a rebase keeps the one made after the statement, a rebuild keeps them all', async () => {
  const created = await call('POST', '/', {
    name: 'AAFC RAPP', lender: 'Agriculture and Agri-Food Canada', purpose: 'term', principal: 160000, interest_rate_pct: 7.95,
    term_months: 60, start_date: '2026-03-01', first_payment_date: '2026-05-01', segment: 'grain',
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const loan = created.body.id;
  const txs = [];
  for (const d of PAID_ON) {
    txs.push((await one(`INSERT INTO transactions (account_id, ledger, date, amount, description) VALUES ($1, 'business', $2, -3000, 'AAFC LOAN PAYMENT') RETURNING id`, [acct, d])).id);
  }

  // The Apr 2 payment comes before the schedule's first (May 1): its own line, with the interest since the loan began.
  const apr = await call('POST', `/${loan}/payments/link`, { transaction_id: txs[0] });
  assert.equal(apr.status, 200, JSON.stringify(apr.body));
  assert.equal(apr.body.opening, true);
  assert.equal(String(apr.body.due_date).slice(0, 10), '2026-04-02');
  assert.ok(Number(apr.body.interest_amount) > 0, 'a month of interest');
  for (const t of txs.slice(1)) {
    const r = await call('POST', `/${loan}/payments/link`, { transaction_id: t });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  }
  let rows = await rowsOf(loan);
  const regular = rows.filter((r) => !r.is_extra && !r.is_adjustment);
  assert.deepEqual(regular.filter((r) => r.paid).map((r) => r.d),
    ['2026-05-01', '2026-06-01', '2026-07-01', '2026-08-01', '2026-09-01', '2026-10-01', '2026-11-01', '2026-12-01']);
  const dec = regular.find((r) => r.d === '2026-12-01');
  assert.equal(dec.tx, txs[8]);

  // A dry run says it would change the rate, and changes nothing.
  const before = await rowsOf(loan);
  const dry = await call('POST', `/${loan}/verify`, { verified_on: '2026-11-04', balance: 140000, interest_rate_pct: 7.45, payment_amount: 3000, dry_run: true });
  assert.equal(dry.status, 200, JSON.stringify(dry.body));
  assert.equal(dry.body.dry_run, true);
  assert.deepEqual(dry.body.rate_change, { from: 7.95, to: 7.45 });
  assert.deepEqual(await rowsOf(loan), before, 'nothing written');
  assert.equal(Number((await one('SELECT interest_rate_pct FROM loans WHERE id = $1', [loan])).interest_rate_pct), 7.95);
  assert.equal((await one('SELECT COUNT(*)::int AS n FROM loan_verifications WHERE loan_id = $1', [loan])).n, 0);

  // The statement leaves out the Dec 4 payment; the balance it shows is before it.
  const expectedNov4 = dry.body.expected_balance;
  const owedBefore = await owed(loan);
  assert.ok(Math.abs(expectedNov4 - (owedBefore + dec.p)) < 0.01, 'the Dec payment is not on the Nov 4 statement');

  const B = round2(expectedNov4 - 500); // the lender says $500 less
  const v = await call('POST', `/${loan}/verify`, {
    verified_on: '2026-11-04', balance: B, interest_rate_pct: 7.45, forward_rate_pct: 7.95, payment_amount: 3000,
  });
  assert.equal(v.status, 200, JSON.stringify(v.body));
  assert.equal(v.body.rebased, true);
  assert.equal(v.body.rate_change, null, 'the rate step is kept: 7.95% from here on');
  assert.equal(Number((await one('SELECT interest_rate_pct FROM loans WHERE id = $1', [loan])).interest_rate_pct), 7.95);
  assert.equal(Number(v.body.verification.interest_rate_pct), 7.45, 'the statement rate is on record');
  assert.deepEqual(v.body.kept_after_statement.map((k) => k.due_date), ['2026-12-01']);
  rows = await rowsOf(loan);
  const decRows = rows.filter((r) => r.d === '2026-12-01');
  assert.equal(decRows.length, 1, 'no second Dec 1 payment');
  assert.equal(decRows[0].paid, true);
  assert.equal(decRows[0].tx, txs[8]);
  assert.equal(rows.find((r) => !r.paid).d, '2027-01-01', 'the schedule picks up after the Dec payment');
  assert.ok(Math.abs(await owed(loan) - (B - decRows[0].p)) < 0.01, 'what is owed: the statement less the Dec payment');
  assert.ok(Math.abs(rows.filter((r) => !r.paid).reduce((s, r) => s + r.p, 0) - (B - decRows[0].p)) < 0.02, 'the schedule pays that off');

  // Unlinking the Dec payment opens it again, keeps the entry, and adds no copy; it links straight back.
  const un = await call('POST', `/payments/${decRows[0].id}/unlink`);
  assert.equal(un.status, 200, JSON.stringify(un.body));
  assert.ok(await one('SELECT id FROM transactions WHERE id = $1', [txs[8]]), 'the entry stays in the ledger');
  rows = await rowsOf(loan);
  assert.equal(rows.filter((r) => r.d === '2026-12-01').length, 1);
  assert.equal(rows.find((r) => !r.paid).d, '2026-12-01');
  const back = await call('POST', `/${loan}/payments/link`, { transaction_id: txs[8] });
  assert.equal(back.status, 200, JSON.stringify(back.body));
  assert.equal(String(back.body.due_date).slice(0, 10), '2026-12-01');

  // An entry recorded here can't be "unlinked" (its entry would go): unrecord is for that.
  const noLink = await call('POST', `/payments/${rows.find((r) => !r.paid && r.d > '2026-12-01').id}/unlink`);
  assert.equal(noLink.status, 400);

  // A rebuild from new terms puts every ledger entry back, and says where.
  const patched = await call('PATCH', `/${loan}`, { interest_rate_pct: 8.2 });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  assert.equal(patched.body.schedule_regenerated, true);
  assert.equal(patched.body.payments_relinked.length, 9);
  assert.equal(patched.body.payments_relinked.find((x) => x.transaction_id === txs[0]).opening, true);
  rows = await rowsOf(loan);
  assert.deepEqual(rows.filter((r) => r.tx).map((r) => r.tx).sort((a, b) => a - b), [...txs].sort((a, b) => a - b));
  assert.ok(rows.filter((r) => !r.paid && !r.is_adjustment).every((r) => r.d > '2026-12-01'), 'nothing paid shows unpaid');
  const split = await one(`SELECT COUNT(*)::int AS n FROM transaction_splits WHERE transaction_id = $1`, [txs[5]]);
  assert.ok(split.n >= 1, 'the entry is split into interest and principal again');
});

function round2(n) { return Math.round(n * 100) / 100; }
