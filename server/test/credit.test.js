// Credit & lending (#359): what a lender would see, from what Jake entered and what Money Hub holds; nothing made up.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { pool } from '../db.js';
import { bandOf, scoreView, cardView, lateView, readiness, buildCredit, loadCredit, scoreFields, readingFields } from '../lib/credit.js';

const T = '2026-12-06';

test('bands follow the Canadian 300-900 ranges', () => {
  assert.equal(bandOf(633), 'Fair');
  assert.equal(bandOf(660), 'Good');
  assert.equal(bandOf(780), 'Excellent');
  assert.equal(bandOf(null), null);
});

test('scores: latest per bureau, the change since the one before, and a bureau never read is null', () => {
  const s = scoreView([
    { id: 1, bureau: 'transunion', score: 678, read_on: '2026-06-01' },
    { id: 2, bureau: 'transunion', score: 633, read_on: '2026-12-06' },
  ]);
  const tu = s.find((x) => x.bureau === 'transunion');
  assert.equal(tu.latest.score, 633);
  assert.equal(tu.change, -45);
  assert.equal(tu.since, '2026-06-01');
  assert.equal(tu.history.length, 2);
  assert.equal(s.find((x) => x.bureau === 'equifax').latest, null);
});

test('cards: his reading wins over the ledger, utilization flagged at 30%, an unconfirmed due date says so, Ashley\'s card is hers', () => {
  const cards = [
    { id: 1, name: 'Capital One Mastercard', status: 'active', credit_limit: null, apr_purchase: 29.9, segment: 'jake' },
    { id: 2, name: 'Fairstone', status: 'active', credit_limit: 4000, apr_purchase: 0, segment: 'jake' },
    { id: 3, name: 'Ashley Visa', status: 'active', credit_limit: 3000, apr_purchase: 19.99, segment: 'ashley' },
    { id: 4, name: 'RBC Signature', status: 'active', credit_limit: 10000, apr_purchase: 20.99, segment: 'jake' },
  ];
  const readings = [
    { id: 1, credit_card_id: 1, read_on: '2026-12-06', balance: 4865, credit_limit: 5000, minimum_payment: 53, due_date: '2026-12-14', due_confirmed: false },
    { id: 2, credit_card_id: 2, read_on: '2026-12-06', balance: 0, credit_limit: 4000 },
  ];
  const ledger = new Map([[1, { outstanding: 4500 }], [2, { outstanding: 0 }], [3, { outstanding: 2900 }], [4, { outstanding: 2999 }]]);
  const out = cardView(cards, readings, [], ledger, T);
  assert.deepEqual(out.map((c) => c.name), ['Capital One Mastercard', 'Fairstone', 'RBC Signature']);
  const cap = out[0];
  assert.equal(cap.balance, 4865);
  assert.equal(cap.money_hub_balance, 4500);
  assert.equal(cap.utilization_pct, 97.3);
  assert.equal(cap.flagged, true);
  assert.equal(cap.to_reach_flag, 3365.01); // under 30% of $5,000
  assert.deepEqual({ ...cap.due, days: undefined }, { date: '2026-12-14', minimum: 53, confirmed: false, from: 'reading', days: undefined });
  assert.equal(cap.due.days, 8);
  assert.equal(out[2].utilization_pct, 29.99);
  assert.equal(out[2].flagged, false);
  assert.equal(out[2].balance_from, 'money_hub');
  // An open statement on file is the confirmed due date.
  const withStatement = cardView(cards.slice(0, 1), readings.slice(0, 1),
    [{ id: 9, credit_card_id: 1, statement_date: '2026-11-17', due_date: '2026-12-14', statement_balance: 4865, minimum_payment: 53, paid: false }], ledger, T);
  assert.equal(withStatement[0].due.confirmed, true);
  assert.equal(withStatement[0].due.from, 'statement');
});

test('late payments: a card minimum missed by its due date counts, a loan paid late counts, a loan payment not recorded does not', () => {
  const l = lateView({
    marks: [{ id: 1, kind: 'late_payment', bureau: 'transunion', creditor: 'Capital One', on_date: '2026-03-01', days_late: 30 }],
    cardStatements: [
      { card: 'Capital One', due_date: '2026-10-14', minimum_payment: 50, statement_balance: 4000, paid_by_due: 0, minimum_met_on: '2026-11-20' },
      { card: 'Capital One', due_date: '2026-11-14', minimum_payment: 50, statement_balance: 4800, paid_by_due: 50, minimum_met_on: '2026-11-10' },
      { card: 'Fairstone', due_date: '2026-11-20', minimum_payment: 10, statement_balance: 200, paid_by_due: 0, minimum_met_on: '2026-11-25' },
      { card: 'Old', due_date: '2023-01-01', minimum_payment: 10, statement_balance: 200, paid_by_due: 0, minimum_met_on: null },
    ],
    loanPayments: [
      { loan: 'FCC', due_date: '2026-09-01', paid: true, paid_date: '2026-09-01' },
      { loan: 'FCC', due_date: '2026-10-01', paid: true, paid_date: '2026-11-05' },
      { loan: 'FCC', due_date: '2026-12-01', paid: false, paid_date: null },
    ],
    today: T,
  });
  assert.equal(l.on_report, 1);
  assert.equal(l.reportable_in_records, 2); // Capital One Oct (37 days), FCC Oct (35 days)
  assert.equal(l.minor_in_records, 1);      // Fairstone, 5 days
  assert.equal(l.loan_payments_not_recorded.length, 1);
});

test('readiness: every check says where its figure came from, and missing data is unknown, not good', () => {
  const empty = readiness({ scores: scoreView([]), cards: [], loans: [], lates: lateView({ marks: [], cardStatements: [], loanPayments: [], today: T }), coverage: null });
  const by = Object.fromEntries(empty.checks.map((c) => [c.key, c]));
  assert.equal(by.utilization.status, 'unknown');
  assert.equal(by.score.status, 'unknown');
  assert.equal(by.coverage.status, 'unknown');
  assert.equal(by.loans.status, 'unknown');

  const c = buildCredit({
    scores: [{ id: 1, bureau: 'transunion', score: 633, read_on: T }],
    cards: [{ id: 1, name: 'Capital One', status: 'active', credit_limit: 5000, apr_purchase: 29.9 }],
    readings: [{ id: 1, credit_card_id: 1, read_on: T, balance: 4865, credit_limit: 5000, minimum_payment: 53, due_date: '2026-12-14' }],
    statements: [], ledger: new Map(), marks: [], cardStatements: [],
    loans: [{ id: 7, name: 'FCC acreage mortgage', lender: 'FCC', purpose: 'mortgage', interest_rate_pct: 8.35, outstanding: 216757, matures_on: '2028-03-01' }],
    loanPayments: [], lastPaymentBy: new Map(), today: T,
    coverage: { threshold: 1.25, projected: { ratio: 1.6, passes: true }, historical: { ratio: 1.1, passes: false } },
  });
  const k = Object.fromEntries(c.checks.map((x) => [x.key, x]));
  assert.equal(c.verdict, 'problem');
  assert.equal(k.utilization.status, 'problem');
  assert.equal(k.score.status, 'problem');
  assert.match(k.score.detail, /Equifax not read yet/);
  assert.equal(k.coverage.status, 'good');
  assert.equal(k.loans.status, 'good'); // matures in 15 months
  assert.equal(c.loans[0].rate_pct, 8.35);
  assert.equal(k.due.status, 'watch');
});

test('entries are checked: bureau, a 300-900 score, dates', () => {
  assert.throws(() => scoreFields({ bureau: 'experian', score: 700, read_on: T }), /bureau/);
  assert.throws(() => scoreFields({ bureau: 'equifax', score: 950, read_on: T }), /300 to 900/);
  assert.throws(() => scoreFields({ bureau: 'equifax', score: 700 }), /read_on/);
  assert.deepEqual(scoreFields({ bureau: 'Equifax', score: '702', read_on: T }), { bureau: 'equifax', score: 702, read_on: T, source: null, notes: null });
  assert.throws(() => readingFields({ credit_card_id: 1, read_on: T }), /balance/);
});

// ---- Against the real schema --------------------------------------------------------
let db;
const pgLike = { 1082: (s) => s, 1700: (s) => s };
before(async () => {
  db = new PGlite({ parsers: pgLike });
  await db.exec(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'schema.sql'), 'utf8'));
  const q = (text, params) => (/^\s*SET TRANSACTION/i.test(text) ? { rows: [] } : db.query(text, params));
  pool.query = q;
  pool.connect = async () => ({ query: q, release() {} });
});
after(async () => { await db?.close(); });

test('loadCredit: a statement paid after its due date is a late payment from Money Hub\'s own records', async () => {
  const one = async (sql, p = []) => (await db.query(sql, p)).rows[0];
  const acct = (await one(`INSERT INTO accounts (name, ledger, account_type, opening_balance) VALUES ('Chequing', 'personal', 'personal', 1000) RETURNING id`)).id;
  const card = (await one(`INSERT INTO credit_cards (name, apr_purchase, credit_limit, current_balance, segment) VALUES ('Capital One Mastercard', 29.9, 5000, 4865, 'jake') RETURNING id`)).id;
  const today = new Date().toISOString().slice(0, 10);
  const back = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
  const st = (await one(`INSERT INTO credit_card_statements (credit_card_id, statement_date, due_date, statement_balance, minimum_payment)
    VALUES ($1, $2, $3, 4000, 50) RETURNING id`, [card, back(80), back(60)])).id;
  await db.query(`INSERT INTO transactions (account_id, credit_card_id, credit_card_statement_id, ledger, date, amount, description)
    VALUES ($1, $2, $3, 'personal', $4, -100, 'Capital One payment')`, [acct, card, st, back(20)]);
  const c = await loadCredit({ today });
  assert.equal(c.lates.reportable_in_records, 1);
  assert.equal(c.lates.records[0].days_late, 40);
  assert.equal(c.cards[0].utilization_pct, 97.3);
  assert.equal(c.scores.find((s) => s.bureau === 'transunion').latest.score, 633);
});

test('#369: an old statement marked paid outside the ledger is not late, and no transaction or balance moves', async () => {
  const one = async (sql, p = []) => (await db.query(sql, p)).rows[0];
  const card = (await one(`INSERT INTO credit_cards (name, apr_purchase, credit_limit, segment) VALUES ('Capital One 2', 29.9, 5000, 'jake') RETURNING id`)).id;
  const today = new Date().toISOString().slice(0, 10);
  const back = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
  const onTime = (await one(`INSERT INTO credit_card_statements (credit_card_id, statement_date, due_date, statement_balance, minimum_payment)
    VALUES ($1, $2, $3, 4000, 50) RETURNING *`, [card, back(130), back(110)]));
  const missed = (await one(`INSERT INTO credit_card_statements (credit_card_id, statement_date, due_date, statement_balance, minimum_payment)
    VALUES ($1, $2, $3, 4100, 50) RETURNING id`, [card, back(100), back(80)])).id;
  const lateFor = async () => (await loadCredit({ today })).lates.records.filter((r) => r.name === 'Capital One 2').map((r) => r.due_date);
  assert.deepEqual((await lateFor()).sort(), [back(110), back(80)].sort());

  // What Grant sent: PATCH { paid, paid_date, paid_amount }.
  const { outsidePayment } = await import('../routes/credit-cards.js');
  const { recomputeCardStatement } = await import('../lib/postings.js');
  assert.throws(() => outsidePayment({ paid: true, paid_amount: 500 }, onTime), /paid_date/);
  assert.equal(outsidePayment({ notes: 'x' }, onTime), null);
  const o = outsidePayment({ paid: true, paid_date: back(111), paid_amount: '500' }, onTime);
  assert.deepEqual(o, { amount: 500, date: back(111), note: null });
  await db.query('UPDATE credit_card_statements SET outside_paid_amount = $1, outside_paid_date = $2 WHERE id = $3', [o.amount, o.date, onTime.id]);
  const s = await recomputeCardStatement({ query: (t, p) => db.query(t, p) }, onTime.id);
  assert.equal(Number(s.paid_amount), 500);
  assert.equal(s.paid, false); // the minimum, not the whole statement
  assert.deepEqual(await lateFor(), [back(80)]); // the one not marked is still a miss
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM transactions WHERE credit_card_id = $1', [card])).n), 0);

  // paid with no amount is the rest of the statement; paid: false takes it off.
  assert.equal(outsidePayment({ paid: true, paid_date: back(81) }, { statement_balance: 4100, paid_amount: null }).amount, 4100);
  assert.deepEqual(outsidePayment({ paid: false }, onTime), { amount: null, date: null, note: null });
  void missed;
});
