// #528 (Jake, Dec 21: "make sure you are updating moneyhub with my Wealthsimple positions"). The market-value entry (tx 2491) sat
// at Dec 15's value after the Grok bots were retired, so the account's value went blank day after day; HYLD (Toronto-listed) had no
// price on the Trading book because the feed was asked for the US symbol. Now HYLD is read as HYLD.TO in C$, and Money Hub
// re-marks the entry itself after each close from what the Trading book holds, moving the balance by the same difference.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { pool } from '../db.js';
import { stockLine } from '../lib/options/book.js';
import { days, feedSymbol, listedIn, clearMarketCache } from '../lib/options/market.js';
import { markOf, remarkWealthsimple } from '../lib/options/wsMark.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
let db; let acct; let mvId;
const AFTER_CLOSE = new Date('2026-12-22T22:00:00Z'); // Tuesday, 17:00 in New York
const fx = () => ({ rate: 1.44 });
// His book on Dec 21, shaped as tradingBook returns it: AAPL and HYLD shares, the QQQ and PLTR spreads modelled.
const BOOK = {
  stocks: [
    { symbol: 'AAPL', shares: 5, price: 340.62, listed_currency: 'USD', market_value: 1703.1 },
    { symbol: 'HYLD', shares: 100, price: 13.53, listed_currency: 'CAD', market_value: 939.58 },
  ],
  underlyings: [
    { symbol: 'PLTR', structures: [{ expiry: '2026-12-31', label: 'Put credit spread', contracts: 1, net: 123, pnl_now: 60, staged: false }] },
    { symbol: 'QQQ', structures: [{ expiry: '2026-12-31', label: 'Put debit spread', contracts: 1, net: -210, pnl_now: -40, staged: false },
      { expiry: '2027-01-16', label: 'Put credit spread', contracts: 1, net: 100, pnl_now: null, staged: true }] },
  ],
};
const usdOf = (b) => b.stocks.reduce((t, s) => t + s.market_value, 0) + (60 - 123) + (-40 + 210);

before(async () => {
  db = new PGlite({ parsers: { 1082: (s) => s, 1700: (s) => s } });
  await db.exec(readFileSync(join(__dirname, '..', 'schema.sql'), 'utf8'));
  const q = (text, params) => (/^\s*SET TRANSACTION/i.test(text) ? { rows: [] } : db.query(text, params));
  pool.query = q;
  pool.connect = async () => ({ query: q, release() {} });
  acct = (await db.query(`INSERT INTO accounts (name, ledger, account_type, opening_balance) VALUES ('Wealthsimple - Jake', 'personal', 'investment', 5000) RETURNING id`)).rows[0].id;
  const cat = (await db.query(`INSERT INTO expense_categories (name, class, ledger, kind) VALUES ('Market value adjustment', 'variable_seasonal', 'personal', 'expense') RETURNING id`)).rows[0].id;
  mvId = (await db.query(`INSERT INTO transactions (account_id, ledger, date, amount, description, category_id) VALUES ($1, 'personal', '2026-12-15', 4039.97, 'Market value adjustment', $2) RETURNING id`, [acct, cat])).rows[0].id;
});
after(async () => { await db?.close(); });

test('HYLD is read at Toronto in C$; US stocks as before', async () => {
  assert.equal(listedIn('HYLD'), 'CAD');
  assert.equal(feedSymbol('HYLD'), 'HYLD.TO');
  assert.equal(feedSymbol('AAPL'), 'AAPL');
  clearMarketCache();
  let asked = '';
  const fetchImpl = async (url) => {
    asked = String(url);
    return { ok: true, status: 200, json: async () => ({
      'HYLD.TO': { close: [13.5, 13.53], timestamp: [1766430000, 1766430300], chartPreviousClose: 13.4 },
      AAPL: { close: [340, 340.62], timestamp: [1766430000, 1766430300], chartPreviousClose: 338 },
    }) };
  };
  const got = await days(['HYLD', 'AAPL'], { fetchImpl });
  assert.match(asked, /symbols=HYLD\.TO,AAPL/);
  assert.equal(got.get('HYLD').quote.price, 13.53);
  assert.equal(got.get('HYLD').quote.currency, 'CAD');
  assert.equal(got.get('HYLD').quote.symbol, 'HYLD');
  assert.equal(got.get('AAPL').quote.currency, 'USD');
  clearMarketCache();
});

test('a Toronto line keeps its C$ price and cost a share; its money is US$ like the rest of the book', () => {
  const s = stockLine({ symbol: 'HYLD', shares: 100, cost: 14.25 }, 13.53, { listed: 'CAD', rate: 1.44 });
  assert.equal(s.listed_currency, 'CAD');
  assert.equal(s.price, 13.53);
  assert.equal(s.cost, 14.25);
  assert.equal(s.market_value, Math.round((1353 / 1.44) * 100) / 100);
  assert.equal(s.pnl_now, Math.round((-72 / 1.44) * 100) / 100);
  assert.equal(s.cost_basis, Math.round((1425 / 1.44) * 100) / 100);
  // No rate: no money figures, never C$ counted as US$.
  const none = stockLine({ symbol: 'HYLD', shares: 100, cost: 14.25 }, 13.53, { listed: 'CAD', rate: null });
  assert.equal(none.market_value, null);
  assert.equal(none.price, 13.53);
  // A US one is unchanged.
  assert.equal(stockLine({ symbol: 'AAPL', shares: 5, cost: 340.79 }, 340.62).market_value, 1703.1);
});

test('the mark: shares at their price, structures at the book\'s model (estimates), staged plans left out', () => {
  const m = markOf(BOOK, 1.44);
  assert.equal(m.usd, Math.round(usdOf(BOOK) * 100) / 100);
  assert.equal(m.value, Math.round(usdOf(BOOK) * 1.44 * 100) / 100);
  assert.equal(m.estimated, true);
  assert.deepEqual(m.missing, []);
  assert.equal(m.lines.length, 4);
  assert.ok(m.lines.some((l) => /HYLD at C\$13\.53/.test(l.what)));
  // A holding with no price is said, not counted as nothing.
  const gap = markOf({ stocks: [{ symbol: 'HYLD', shares: 100, market_value: null }], underlyings: [] }, 1.44);
  assert.deepEqual(gap.missing, ['HYLD shares']);
});

test('before the close, and on a day with no market, nothing is marked', async () => {
  const book = async () => BOOK;
  assert.equal((await remarkWealthsimple({ now: new Date('2026-12-22T20:00:00Z'), book, fx })).why, 'before the close');
  assert.equal((await remarkWealthsimple({ now: new Date('2026-12-26T22:00:00Z'), book, fx })).why, 'not a trading day');
  assert.equal((await db.query('SELECT date FROM transactions WHERE id = $1', [mvId])).rows[0].date, '2026-12-15');
});

test('held, with why, when a holding has no price or the value would jump by more than half', async () => {
  const noPrice = await remarkWealthsimple({ now: AFTER_CLOSE, fx, book: async () => ({ ...BOOK, stocks: [{ ...BOOK.stocks[1], market_value: null }] }) });
  assert.equal(noPrice.held, true);
  assert.match(noPrice.why, /HYLD/);
  const jump = await remarkWealthsimple({ now: AFTER_CLOSE, fx, book: async () => ({ stocks: [], underlyings: [] }) });
  assert.equal(jump.held, true);
  assert.match(jump.why, /would move/);
  const { rows: [t] } = await db.query('SELECT date, amount FROM transactions WHERE id = $1', [mvId]);
  assert.deepEqual([t.date, Number(t.amount)], ['2026-12-15', 4039.97], 'the entry untouched');
  const { rows: [s] } = await db.query(`SELECT value FROM settings WHERE key = 'ws_mark'`);
  assert.equal(s.value.held, true);
});

test('after the close the one entry is re-marked in place and the balance moves by the same difference; once a day', async () => {
  const r = await remarkWealthsimple({ now: AFTER_CLOSE, fx, book: async () => BOOK });
  assert.equal(r.marked, true);
  const value = Math.round(usdOf(BOOK) * 1.44 * 100) / 100;
  assert.equal(r.value, value);
  const { rows: [t] } = await db.query('SELECT date, amount, description FROM transactions WHERE id = $1', [mvId]);
  assert.equal(t.date, '2026-12-22');
  assert.equal(Number(t.amount), value);
  assert.match(t.description, /^Market value adjustment: Money Hub's mark at the 2026-12-22 close .*estimates/);
  const { rows: [a] } = await db.query('SELECT opening_balance FROM accounts WHERE id = $1', [acct]);
  assert.equal(Number(a.opening_balance), Math.round((5000 + value - 4039.97) * 100) / 100);
  const { rows: n } = await db.query(`SELECT id FROM transactions WHERE account_id = $1`, [acct]);
  assert.equal(n.length, 1, 'never a second entry');
  // Later the same evening: already marked.
  assert.equal((await remarkWealthsimple({ now: new Date('2026-12-22T23:30:00Z'), fx, book: async () => BOOK })).why, 'already marked today');
});

test('a mark made by hand today stands', async () => {
  await db.query(`UPDATE transactions SET date = '2026-12-23', amount = 3933.37 WHERE id = $1`, [mvId]);
  const r = await remarkWealthsimple({ now: new Date('2026-12-23T22:00:00Z'), fx, book: async () => BOOK });
  assert.equal(r.why, 'already marked today');
  assert.equal(Number((await db.query('SELECT amount FROM transactions WHERE id = $1', [mvId])).rows[0].amount), 3933.37);
});
