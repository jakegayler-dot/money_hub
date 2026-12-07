// Lender products (#368, #370): FCC's whole list, terms as stated (never guessed), and where Jake stands only from his own answers.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { pool } from '../db.js';
import { productFields, eligibilityFields, fitFor, lenderView, loadLender } from '../lib/lenderProducts.js';

test('fit: his age is never assumed; a no is a no; meeting the conditions still leaves the lender to judge', () => {
  const young = { requires: ['under_40'] };
  assert.equal(fitFor(young, eligibilityFields({})).status, 'not_assessed');
  assert.match(fitFor(young, eligibilityFields({})).reasons[0], /Under 40: not answered/);
  assert.equal(fitFor(young, eligibilityFields({ under_40: false })).status, 'no');
  const yes = fitFor(young, eligibilityFields({ under_40: true }));
  assert.equal(yes.status, 'meets');
  assert.ok(yes.reasons.some((r) => /judgement/.test(r)));
  assert.equal(fitFor({ requires: ['under_40', 'business_plan'] }, eligibilityFields({ under_40: true })).status, 'not_assessed');
  assert.equal(fitFor({ requires: [] }, eligibilityFields({ under_40: true })).status, 'not_assessed');
  assert.equal(fitFor({ requires: [], for_farmers: false }, {}).status, 'not_for_farmers');
});

test('a product is checked: lender and name required, only known conditions, https sources, blanks are not stated', () => {
  assert.throws(() => productFields({ name: 'X' }), /lender/);
  assert.throws(() => productFields({ lender: 'FCC', name: 'X', requires: ['rich'] }), /requires/);
  assert.throws(() => productFields({ lender: 'FCC', name: 'X', source_url: 'javascript:alert(1)' }), /https/);
  const p = productFields({ lender: 'FCC', name: 'Starter', max_amount: '', rate: ' Variable ', category: 'nope', requires: ['under_40'] });
  assert.equal(p.max_amount, null);
  assert.equal(p.rate, 'Variable');
  assert.equal(p.category, 'other');
  assert.deepEqual(p.requires, ['under_40']);
});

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

test('the seed holds all 24 FCC products from #370, grouped, each with its source and Dec 7 reading; unstated terms stay empty', async () => {
  const v = await loadLender([{ key: 'coverage', status: 'good', value: '1.40x', detail: 'x' }]);
  assert.equal(v.count, 24);
  assert.deepEqual(v.groups.map((g) => g.key), ['operating', 'livestock', 'equipment', 'beginning', 'flexible', 'rate']);
  const all = v.groups.flatMap((g) => g.products);
  assert.ok(all.every((p) => p.source_url.startsWith('https://www.fcc-fac.ca/en/financing/') && p.checked_on === '2026-12-07' && p.confirmed));
  const credit = all.find((p) => p.name === 'FCC Credit Line');
  assert.equal(credit.terms.max_amount, null); // FCC doesn't state it
  assert.equal(credit.terms.fees, null);
  const young = all.find((p) => p.name === 'Young Farmer Loan');
  assert.equal(young.terms.max_amount, '$2,000,000 lifetime');
  assert.equal(young.fit.status, 'not_assessed'); // his age isn't on file
  assert.equal(v.standing.judged[0].value, '1.40x');
  assert.equal(v.standing.judged.find((j) => j.label === 'Collateral').status, 'unknown');
  // Running the schema again adds nothing twice.
  await db.exec(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'schema.sql'), 'utf8'));
  assert.equal((await loadLender([])).count, 24);
  // His answer is used once he gives it.
  await db.query(`INSERT INTO settings (key, value) VALUES ('lender_eligibility', $1)`, [JSON.stringify({ under_40: true })]);
  const after = (await loadLender([])).groups.flatMap((g) => g.products);
  assert.equal(after.find((p) => p.name === 'Young Farmer Loan').fit.status, 'meets');
  assert.equal(after.find((p) => p.name === 'Young Entrepreneur Loan').fit.status, 'not_assessed'); // business plan not answered
});

test('lenderView: an unknown category goes under Other', () => {
  const v = lenderView([{ id: 1, lender: 'X', name: 'Y', category: 'weird', sort: 0, requires: [] }], eligibilityFields({}), []);
  assert.equal(v.groups[0].key, 'other');
});
