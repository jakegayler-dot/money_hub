// The Wealthsimple balance over time (#388, Jake, Dec 8: "not liking how the wealthsimple balance shows a massive loss over the
// longer time scale now"). The account books fills as cash and keeps its holdings in ONE market-value entry re-dated to the latest
// valuation, so every earlier day's running balance was cash alone. Now each day is cash then + the holdings then.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { pool } from '../db.js';
import { captureAdjustments, fillFromFills, valueHistory, holdingsByDay } from '../lib/accountValues.js';
import { runningBalances } from '../routes/transactions.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
let db; let acct; let mvCat; let tradeCat; let other;
const ids = {};
const tx = async (key, date, amount, description, category) => {
  ids[key] = (await db.query(`INSERT INTO transactions (account_id, ledger, date, amount, description, category_id) VALUES ($1, 'personal', $2, $3, $4, $5) RETURNING id`,
    [acct, date, amount, description, category])).rows[0].id;
};
const fill = (id, date, kind, side, qty, price, opt = {}) => db.query(
  `INSERT INTO trade_fills (fill_id, filled_at, trade_date, symbol, kind, opt_type, strike, expiry, side, quantity, price)
   VALUES ($1, $2, $3, 'XYZ', $4, $5, $6, $7, $8, $9, $10)`,
  [id, `${date}T15:00:00Z`, date, kind, opt.type || null, opt.strike || null, opt.expiry || null, side, qty, price]);
const history = async () => [{ date: '2026-10-30', close: 50 }, { date: '2026-11-14', close: 52 }, { date: '2026-12-05', close: 55 }];
const fetchImpl = async () => ({ ok: true, json: async () => ({ observations: ['2026-10-29', '2026-11-03', '2026-11-14', '2026-12-05'].map((d) => ({ d, FXUSDCAD: { v: '1.4' } })) }) });

before(async () => {
  db = new PGlite({ parsers: { 1082: (s) => s, 1700: (s) => s } });
  await db.exec(readFileSync(join(__dirname, '..', 'schema.sql'), 'utf8'));
  const q = (text, params) => (/^\s*SET TRANSACTION/i.test(text) ? { rows: [] } : db.query(text, params));
  pool.query = q;
  pool.connect = async () => ({ query: q, release() {} });
  // Today's balance: 10,000 in, 7,000 of shares, 280 for a put sold, 1 of fees, holdings worth 7,490 today.
  acct = (await db.query(`INSERT INTO accounts (name, ledger, account_type, opening_balance) VALUES ('Wealthsimple - Jake', 'personal', 'investment', 10769) RETURNING id`)).rows[0].id;
  other = (await db.query(`INSERT INTO accounts (name, ledger, account_type, opening_balance) VALUES ('Chequing', 'personal', 'operating', 500) RETURNING id`)).rows[0].id;
  mvCat = (await db.query(`INSERT INTO expense_categories (name, class, ledger, kind) VALUES ('Market value adjustment', 'variable_seasonal', 'personal', 'expense') RETURNING id`)).rows[0].id;
  tradeCat = (await db.query(`INSERT INTO expense_categories (name, class, ledger, kind) VALUES ('Investment buy/sell', 'variable_seasonal', 'personal', 'expense') RETURNING id`)).rows[0].id;
  await tx('deposit', '2026-10-29', 10000, 'Deposit', null);
  await tx('shares', '2026-10-30', -7000, 'Bought 100 XYZ @ 50', tradeCat);
  await tx('put', '2026-11-03', 280, 'Sold 1 XYZ Dec 18 45 put @ 2.00', tradeCat);
  await tx('fee', '2026-11-14', -1, 'Fee', null);
  await tx('mv', '2026-12-08', 7490, 'Market value adjustment', mvCat);
  await fill('f1', '2026-10-30', 'stock', 'buy', 100, 50);
  await fill('f2', '2026-11-03', 'option', 'sell', 1, 2, { type: 'put', strike: 45, expiry: '2026-12-18' });
  // The bot's close for Nov 14 marked the put at 1.80.
  await db.query(`INSERT INTO trade_days (day, unrealized, positions) VALUES ('2026-11-14', 20, $1)`,
    [JSON.stringify([{ symbol: 'XYZ', kind: 'option', opt_type: 'put', strike: 45, expiry: '2026-12-18', quantity: -1, mark: 1.8 }])]);
});
after(async () => { await db?.close(); });

test('before: every day but the newest was cash alone (the false loss)', async () => {
  const rb = await runningBalances(pool, { account_id: acct });
  // With nothing kept yet, the holdings are only on Dec 8: Nov 14 shows cash, 3,279.
  assert.equal(rb.byId.get(ids.fee), 3279);
  assert.equal(rb.byId.get(ids.mv), 10769);
});

test('each day is cash then + the holdings then; today is unchanged', async () => {
  assert.equal(await captureAdjustments(pool), 1);
  const r = await fillFromFills(pool, { fetchImpl, history, fxNow: 1.4 });
  assert.equal(r.account_id, acct);
  const rb = await runningBalances(pool, { account_id: acct });
  assert.equal(rb.byId.get(ids.mv), 10769, 'today the same');
  assert.equal(rb.summary.balance_now, 10769);
  // Nov 14: 100 x 52 less the put at its 1.80 close mark = US$5,020 = C$7,028; cash 3,279.
  assert.equal(rb.byId.get(ids.fee), 10307);
  assert.ok(!rb.estimated.has(ids.fee), 'a close price and a close mark: not estimated');
  // Nov 3: shares at Oct 30's close (50), the put at its own fill (2.00, no mark yet): estimated.
  assert.equal(rb.byId.get(ids.put), 3280 + (5000 - 200) * 1.4);
  assert.ok(rb.estimated.has(ids.put));
  // Oct 29, before any fill: nothing held, the deposit.
  assert.equal(rb.byId.get(ids.deposit), 10000);
  assert.equal(rb.summary.holdings.value, 7490);
});

test('re-dating the entry keeps every earlier day (history never overwritten)', async () => {
  await db.query(`UPDATE transactions SET date = '2026-12-09', amount = 7600 WHERE id = $1`, [ids.mv]);
  await db.query(`UPDATE accounts SET opening_balance = 10879 WHERE id = $1`, [acct]);
  await captureAdjustments(pool);
  const { rows } = await db.query(`SELECT date, market_value, source FROM account_valuations WHERE account_id = $1 AND date >= '2026-12-08' ORDER BY date`, [acct]);
  assert.deepEqual(rows.map((x) => [x.date, Number(x.market_value), x.source]), [['2026-12-08', 7490, 'adjustment'], ['2026-12-09', 7600, 'adjustment']]);
  // A second pass from the fills leaves the day kept from the entry alone.
  await fillFromFills(pool, { fetchImpl, history, fxNow: 1.4 });
  const { rows: [d8] } = await db.query(`SELECT market_value, source FROM account_valuations WHERE account_id = $1 AND date = '2026-12-08'`, [acct]);
  assert.equal(Number(d8.market_value), 7490);
  assert.equal(d8.source, 'adjustment');
  const days = await valueHistory(pool, acct);
  assert.equal(days.at(-1).date, '2026-12-09');
  assert.equal(days.at(-1).value, 10879);
  assert.equal(days.find((d) => d.date === '2026-12-08').value, 3279 + 7490);
  // Nothing falls below the money put in on a quiet week: no false loss.
  assert.ok(days.every((d) => d.value > 9000), days.filter((d) => d.value <= 9000).map((d) => `${d.date} ${d.value}`).join(', '));
});

test('an account with no market-value entry runs as before', async () => {
  await db.query(`INSERT INTO transactions (account_id, ledger, date, amount, description) VALUES ($1, 'personal', '2026-11-01', -100, 'Groceries')`, [other]);
  const rb = await runningBalances(pool, { account_id: other });
  assert.equal(rb.summary.holdings, undefined);
  assert.equal([...rb.byId.values()][0], 500);
  assert.equal(await valueHistory(pool, other), null);
});

test('expired options drop out; a stock with no close is its last fill, estimated', () => {
  const days = holdingsByDay([
    { trade_date: '2026-11-02', symbol: 'ABC', kind: 'stock', side: 'buy', quantity: 10, price: 20 },
    { trade_date: '2026-11-02', symbol: 'ABC', kind: 'option', opt_type: 'call', strike: 25, expiry: '2026-11-06', side: 'sell', quantity: 1, price: 0.5 },
  ], ['2026-11-05', '2026-11-09'], { fx: new Map([['2026-11-01', 1.4]]) });
  assert.equal(days[0].usd, 200 - 50);
  assert.equal(days[0].estimated, true);
  assert.equal(days[1].usd, 200, 'the call expired on the 6th');
});
