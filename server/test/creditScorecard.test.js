// Grant's monthly credit scorecard and each card's statement close (#372): from what's on file, nothing made up.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { pool } from '../db.js';
import { buildCredit, closeView, cardView } from '../lib/credit.js';
import { scorecardDue, paymentKind, buildScorecard, scorecardText, makeScorecard, listScorecards } from '../lib/creditScorecard.js';

const credit = ({ scores = [], readings = [], marks = [], today = '2027-01-02', statements = [] } = {}) => buildCredit({
  scores, cards: [
    { id: 1, name: 'Capital One Mastercard', status: 'active', credit_limit: 5000, apr_purchase: 29.9, segment: 'jake' },
    { id: 2, name: 'Fairstone', status: 'active', credit_limit: 4000, segment: 'jake' },
  ],
  readings, statements, ledger: new Map(), marks, cardStatements: [], loans: [], loanPayments: [], lastPaymentBy: new Map(), coverage: null, today,
});

test('due on the 2nd from January 2027, for the month before', () => {
  assert.equal(scorecardDue('2026-12-02').due, false);
  assert.equal(scorecardDue('2027-01-01').due, false);
  assert.deepEqual(scorecardDue('2027-01-02'), { month: '2027-01', covers: '2026-12', due: true });
  assert.equal(scorecardDue('2027-03-15').covers, '2027-02');
});

test('AAFC and tax payments are picked out by payee, description or category', () => {
  assert.equal(paymentKind({ payee: 'Canadian Canola Growers Association', description: 'APP repayment' }), 'aafc');
  assert.equal(paymentKind({ description: 'AAFC AgriStability fee' }), 'aafc');
  assert.equal(paymentKind({ payee: 'Receiver General', category: 'Income tax' }), 'tax');
  assert.equal(paymentKind({ description: 'CRA instalment' }), 'tax');
  assert.equal(paymentKind({ payee: 'Co-op', description: 'Fuel', category: 'Fuel & vehicle' }), null);
  assert.equal(paymentKind({ description: 'Taxi' }), null);
});

test('the first scorecard: no new reading says so with the last date, cards, the month\'s payments', () => {
  const c = credit({
    scores: [{ id: 1, bureau: 'transunion', score: 633, read_on: '2026-12-06' }],
    readings: [{ id: 1, credit_card_id: 1, read_on: '2026-12-20', balance: 4865, credit_limit: 5000 }, { id: 2, credit_card_id: 2, read_on: '2026-12-20', balance: 0, credit_limit: 4000 }],
  });
  const sc = buildScorecard({ credit: c, prev: null, month: '2027-01', covers: '2026-12', today: '2027-01-02', entries: [
    { date: '2026-12-15', amount: -1200, payee: 'Receiver General', description: 'Tax instalment' },
    { date: '2026-12-03', amount: -800, description: 'AAFC Advance Payments Program repayment' },
    { date: '2026-12-04', amount: -90, payee: 'Co-op', description: 'Fuel' },
  ] });
  const tu = sc.scores.find((s) => s.bureau === 'transunion');
  assert.equal(tu.new_reading, true); // read Dec 6, in the month covered
  const eq = sc.scores.find((s) => s.bureau === 'equifax');
  assert.equal(eq.score, null);
  assert.equal(sc.cards.find((x) => x.id === 1).utilization_pct, 97.3);
  assert.deepEqual(sc.payments.map((p) => [p.date, p.kind, p.amount]), [['2026-12-03', 'aafc', 800], ['2026-12-15', 'tax', 1200]]);
  const text = scorecardText(sc);
  assert.match(text, /Credit scorecard, January 2027\*\* \(for December 2026\)/);
  assert.match(text, /Equifax: never read/);
  assert.match(text, /first scorecard/);
  assert.match(text, /Capital One Mastercard: \$4,865\.00 of \$5,000\.00, 97% \(over 30%\)/);
  assert.match(text, /2026-12-15 Receiver General: \$1,200\.00 \(tax\)/);
});

test('next month: no new reading gives the last one\'s date; a score move is put beside what changed on file', () => {
  const c1 = credit({ scores: [{ id: 1, bureau: 'transunion', score: 633, read_on: '2026-12-06' }],
    readings: [{ id: 1, credit_card_id: 1, read_on: '2026-12-20', balance: 4865, credit_limit: 5000 }] });
  const jan = buildScorecard({ credit: c1, prev: null, month: '2027-01', covers: '2026-12', today: '2027-01-02', entries: [] });
  // February: no new score, the card paid down.
  const c2 = credit({ today: '2027-02-02', scores: [{ id: 1, bureau: 'transunion', score: 633, read_on: '2026-12-06' }],
    readings: [{ id: 1, credit_card_id: 1, read_on: '2026-12-20', balance: 4865, credit_limit: 5000 }, { id: 3, credit_card_id: 1, read_on: '2027-01-25', balance: 1400, credit_limit: 5000 }] });
  const feb = buildScorecard({ credit: c2, prev: jan, month: '2027-02', covers: '2027-01', today: '2027-02-02', entries: [] });
  assert.equal(feb.scores[0].new_reading, false);
  assert.match(scorecardText(feb), /TransUnion: no new reading this month\. The last was 633 \(Fair\) on 2026-12-06\./);
  assert.match(feb.changes.join('\n'), /Capital One Mastercard \$4,865\.00 to \$1,400\.00, utilization 97% to 28%/);
  assert.equal(feb.reasons.length, 1); // under the 30% line: on file, even with no new score
  // March: a new reading up 41, with a new inquiry on file.
  const c3 = credit({ today: '2027-03-02',
    scores: [{ id: 1, bureau: 'transunion', score: 633, read_on: '2026-12-06' }, { id: 2, bureau: 'transunion', score: 674, read_on: '2027-02-20' }],
    readings: [{ id: 3, credit_card_id: 1, read_on: '2027-01-25', balance: 1400, credit_limit: 5000 }],
    marks: [{ id: 1, kind: 'inquiry', bureau: 'transunion', creditor: 'FCC', on_date: '2027-02-10' }] });
  const mar = buildScorecard({ credit: c3, prev: feb, month: '2027-03', covers: '2027-02', today: '2027-03-02', entries: [] });
  assert.equal(mar.scores[0].change, 41);
  assert.match(mar.changes.join('\n'), /TransUnion up 41, 633 to 674/);
  assert.match(mar.reasons.join('\n'), /hard inquiry from FCC/);
  // A move with nothing on file says so, never a made-up cause.
  const c4 = credit({ today: '2027-04-02',
    scores: [{ id: 2, bureau: 'transunion', score: 674, read_on: '2027-02-20' }, { id: 3, bureau: 'transunion', score: 660, read_on: '2027-03-20' }],
    readings: [{ id: 3, credit_card_id: 1, read_on: '2027-01-25', balance: 1400, credit_limit: 5000 }] });
  const apr = buildScorecard({ credit: c4, prev: mar, month: '2027-04', covers: '2027-03', today: '2027-04-02', entries: [] });
  assert.deepEqual(apr.reasons, ['Nothing on file in Money Hub explains it: the bureau\'s own report names the factors']);
});

test('statement close: carried forward from the latest statement, with the 30% line and what gets under it', () => {
  const cards = cardView([{ id: 1, name: 'Capital One Mastercard', status: 'active', credit_limit: 5000 }, { id: 2, name: 'Fairstone', status: 'active', credit_limit: 4000 }],
    [{ id: 1, credit_card_id: 1, read_on: '2026-12-06', balance: 4865, credit_limit: 5000 }], [], new Map(), '2026-12-07');
  const st = [{ id: 1, credit_card_id: 1, statement_date: '2026-10-17' }, { id: 2, credit_card_id: 1, statement_date: '2026-11-17' }];
  const [cap, fair] = closeView(cards, st, '2026-12-07');
  assert.equal(cap.closes_on, '2026-12-17');
  assert.equal(cap.days, 10);
  assert.equal(cap.from_statement, '2026-11-17');
  assert.equal(cap.line, 1500);
  assert.equal(cap.to_get_under, 3365.01);
  assert.equal(fair.closes_on, null); // no statement on file: not guessed
  // On the close day itself it's today; a 31st anchor doesn't drift.
  assert.equal(closeView(cards, st, '2026-12-17')[0].days, 0);
  assert.equal(closeView(cards, [{ id: 3, credit_card_id: 1, statement_date: '2026-01-31' }], '2026-03-05')[0].closes_on, '2026-03-31');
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

test('made once on the 2nd, kept, listed newest first; not before January 2027 unless asked', async () => {
  const one = async (sql, p = []) => (await db.query(sql, p)).rows[0];
  const acct = (await one(`INSERT INTO accounts (name, ledger, account_type, opening_balance) VALUES ('Chequing', 'personal', 'personal', 1000) RETURNING id`)).id;
  const rg = (await one(`INSERT INTO payees (name) VALUES ('Receiver General') RETURNING id`)).id;
  await db.query(`INSERT INTO transactions (account_id, ledger, date, amount, description, payee_id) VALUES ($1, 'personal', '2026-12-15', -1200, 'Instalment', $2)`, [acct, rg]);
  await db.query(`INSERT INTO transactions (account_id, ledger, date, amount, description, segment) VALUES ($1, 'personal', '2026-12-16', -300, 'CRA', 'ashley')`, [acct]);
  assert.equal(await makeScorecard({ today: '2026-12-07' }), null);
  assert.equal(await makeScorecard({ today: '2027-01-01' }), null);
  const jan = await makeScorecard({ today: '2027-01-02' });
  assert.equal(jan.month, '2027-01');
  assert.deepEqual(jan.payments.map((p) => [p.payee, p.amount]), [['Receiver General', 1200]]); // Ashley's isn't his
  assert.equal(jan.scores.find((s) => s.bureau === 'transunion').score, 633); // the Dec 6 reading schema.sql enters
  assert.equal(await makeScorecard({ today: '2027-01-09' }), null); // once a month
  const feb = await makeScorecard({ today: '2027-02-02' });
  assert.equal(feb.first, false);
  assert.match(feb.text, /TransUnion: no new reading this month\. The last was 633 \(Fair\) on 2026-12-06\./);
  const list = await listScorecards();
  assert.deepEqual(list.map((s) => s.month), ['2027-02', '2027-01']);
  assert.match(list[1].text, /December 2026/);
});
