// Weekly and biweekly bills and estimates (Andrew #534; Jake, Dec 21: "you have Ashleys car loan wrong, its bi weekly
// not monthly"): $462.02 every 14 days, on its own dates in the forecast, the calendar and Andrew's snapshot, rolling
// 14 days on when it's paid. Real schema (PGlite).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import express from 'express';
import { PGlite } from '@electric-sql/pglite';
import { pool } from '../db.js';
import billsRoute from '../routes/bills.js';
import estimatesRoute from '../routes/estimates.js';
import { BILL_FREQUENCIES, billDates, cycleDate } from '../lib/billDates.js';
import { occurrences } from '../lib/estimates.js';
import { autoLinkBills, autoLinkRunning } from '../lib/billMatch.js';
import { calendarItems } from '../lib/calendar.js';
import { loadForecast } from '../lib/forecast.js';
import { billItems } from '../lib/sentinelSnapshot.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pgLike = { 1082: (s) => s, 1700: (s) => s };
let db, server, base, bank;
const one = async (sql, p = []) => (await db.query(sql, p)).rows[0];
const send = (method, path, body) => fetch(base + path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const TODAY = '2026-12-21';
const loan = { due_date: '2026-12-30', frequency: 'biweekly' };

before(async () => {
  db = new PGlite({ parsers: pgLike });
  await db.exec(readFileSync(join(__dirname, '..', 'schema.sql'), 'utf8'));
  const q = (text, params) => (/^\s*SET TRANSACTION/i.test(text) ? { rows: [] } : db.query(text, params));
  pool.query = q;
  pool.connect = async () => ({ query: q, release() {} });
  bank = (await one(`INSERT INTO accounts (name, ledger, account_type, opening_balance) VALUES ('TD Ashley', 'personal', 'operating', 0) RETURNING id`)).id;
  const app = express();
  app.use(express.json());
  app.use('/api/bills', billsRoute);
  app.use('/api/estimates', estimatesRoute);
  app.use((err, req, res, next) => res.status(err.status || 500).json({ error: err.message })); // eslint-disable-line no-unused-vars
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { await autoLinkRunning(); server?.close(); await db?.close(); });

test('every 14 days from the due date: three debits in June and December 2027', () => {
  const dates = billDates(loan, TODAY, '2028-01-01');
  assert.deepEqual(dates.slice(0, 4), ['2026-12-30', '2027-01-13', '2027-01-27', '2027-02-10']);
  const inMonth = (m) => dates.filter((d) => d.startsWith(m)).length;
  assert.equal(inMonth('2027-06'), 3);
  assert.equal(inMonth('2027-12'), 3);
  assert.equal(inMonth('2027-07'), 2);
  // Overdue: owed now, and the ones after today still come.
  assert.deepEqual(billDates({ due_date: '2026-12-02', frequency: 'biweekly' }, TODAY, '2027-01-14'), ['2026-12-02', '2026-12-30', '2027-01-13']);
});

test('weekly is every 7 days, months still clamp, and one-time never repeats', () => {
  assert.equal(cycleDate('2026-12-28', 'weekly'), '2027-01-04');
  assert.equal(cycleDate('2027-01-31', 'monthly'), '2027-02-28');
  assert.equal(cycleDate('2027-01-31', 'monthly', 2), '2027-03-31');
  assert.equal(cycleDate('2027-01-31', 'annual'), '2028-01-31');
  assert.equal(cycleDate('2027-01-31', 'one_time'), null);
  assert.deepEqual(billDates({ due_date: '2026-12-30', frequency: 'one_time' }, TODAY, '2028-01-01'), ['2026-12-30']);
});

test('an estimate repeats every 14 days until its last date', () => {
  const e = { start_date: '2026-12-02', end_date: '2027-01-20', frequency: 'biweekly' };
  assert.deepEqual(occurrences(e, TODAY, '2027-12-21'), ['2026-12-30', '2027-01-13']);
});

test("Andrew's snapshot carries each one ahead on its own date", () => {
  const items = billItems([{ id: 176, name: 'TD Escalade', ledger: 'personal', amount: '462.02', status: 'unpaid', ...loan }], { from: '2026-11-21', to: '2027-02-01' });
  assert.deepEqual(items.map((i) => [i.source_id, i.amount_cents]), [
    ['bill:176:2026-12-30', 46202], ['bill:176:2027-01-13', 46202], ['bill:176:2027-01-27', 46202]]);
});

test('the frequencies the database takes are the ones the app offers', async () => {
  for (const type of ['bill_frequency', 'estimate_frequency']) {
    const { rows } = await db.query(`SELECT unnest(enum_range(NULL::${type}))::text AS v`);
    assert.deepEqual(rows.map((r) => r.v).sort(), [...BILL_FREQUENCIES].sort(), type);
  }
  // A database already live gets the new ones from migrate.js.
  const migrate = readFileSync(join(__dirname, '..', 'lib', 'migrate.js'), 'utf8');
  for (const type of ['bill_frequency', 'estimate_frequency']) {
    for (const v of ['weekly', 'biweekly']) assert.ok(migrate.includes(`ALTER TYPE ${type} ADD VALUE IF NOT EXISTS '${v}'`), `${type} ${v}`);
  }
});

test('a monthly bill set to biweekly is on the forecast and calendar every 14 days, and rolls 14 days on when paid', async () => {
  const { id } = await one(`INSERT INTO bills (name, ledger, amount, frequency, due_date, segment) VALUES ('TD Escalade loan', 'personal', 1001.04, 'monthly', '2026-12-30', 'ashley') RETURNING id`);
  const set = await send('PATCH', `/api/bills/${id}`, { frequency: 'biweekly', amount: 462.02 });
  assert.equal(set.status, 200, await set.text());

  const { flows } = await loadForecast({ months: 12, today: TODAY });
  const mine = flows.filter((f) => f.ref?.bill_id === id);
  assert.deepEqual(mine.filter((f) => f.date.startsWith('2027-06')).map((f) => [f.date, f.amount]),
    [['2027-06-02', -462.02], ['2027-06-16', -462.02], ['2027-06-30', -462.02]]);
  const cal = await calendarItems({ from: '2027-01-01', to: '2027-01-31', today: TODAY });
  assert.deepEqual(cal.filter((i) => i.kind === 'bill').map((i) => i.date), ['2027-01-13', '2027-01-27']);

  const paid = await (await send('POST', `/api/bills/${id}/pay`, { account_id: bank, paid_date: '2026-12-30' })).json();
  await autoLinkRunning();
  const next = await one('SELECT due_date, frequency, amount, status FROM bills WHERE id = $1', [paid.nextBill.id]);
  assert.deepEqual([next.due_date, next.frequency, Number(next.amount), next.status], ['2027-01-13', 'biweekly', 462.02, 'unpaid']);

  // Undoing the payment takes the next one back off.
  assert.equal((await send('POST', `/api/bills/${id}/unpay`, {})).status, 200);
  const { rows: left } = await db.query(`SELECT id, due_date FROM bills WHERE name = 'TD Escalade loan'`);
  assert.deepEqual(left.map((b) => [b.id, b.due_date]), [[id, '2026-12-30']]);
  await db.query('DELETE FROM bills WHERE id = $1', [id]);
});

test('each debit in the ledger pays its own biweekly bill, never a neighbour', async () => {
  await db.query(`INSERT INTO bills (name, ledger, amount, frequency, due_date, segment) VALUES ('Escalade', 'personal', 462.02, 'biweekly', '2026-12-02', 'ashley')`);
  for (const d of ['2026-11-18', '2026-12-02', '2026-12-17']) {
    await db.query(`INSERT INTO transactions (account_id, ledger, date, amount, description, segment) VALUES ($1, 'personal', $2, -462.02, 'TD AUTO FINANCE', 'ashley')`, [bank, d]);
  }
  await autoLinkBills();
  const { rows } = await db.query(`SELECT b.due_date, b.status, t.date AS paid_on FROM bills b LEFT JOIN transactions t ON t.id = b.linked_transaction_id WHERE b.name = 'Escalade' ORDER BY b.due_date`);
  assert.deepEqual(rows.map((r) => [r.due_date, r.status, r.paid_on]), [
    ['2026-12-02', 'paid', '2026-12-02'], ['2026-12-16', 'paid', '2026-12-17'], ['2026-12-30', 'unpaid', null]]);
});

test('bills and estimates take weekly and biweekly, and refuse anything else in plain words', async () => {
  const est = { name: 'Hired hand', direction: 'outflow', amount: 500, start_date: '2027-05-07' };
  for (const frequency of ['weekly', 'biweekly']) {
    const e = await send('POST', '/api/estimates', { ...est, frequency });
    assert.equal(e.status, 201, await e.text());
    const b = await send('POST', '/api/bills', { name: `Daycare ${frequency}`, amount: 100, due_date: '2027-05-07', ledger: 'personal', segment: 'jake', frequency });
    assert.equal(b.status, 201, await b.text());
  }
  for (const [path, body] of [['/api/estimates', { ...est, frequency: 'fortnightly' }], ['/api/bills', { name: 'X', amount: 1, due_date: '2027-05-07', segment: 'jake', frequency: 'fortnightly' }]]) {
    const r = await send('POST', path, body);
    assert.equal(r.status, 400);
    assert.match((await r.json()).error, /one of one_time, weekly, biweekly, monthly/);
  }
});
