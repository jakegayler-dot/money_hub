// #477/#480 (Dec 15, Jake to Vince: "So fix it"). Three things the desk got wrong with his real week:
//  1. GET /api/trading/day/2026-12-11 and -14 said positions: [] (and no open P&L) while the same answer's opened[] held NVDA,
//     AAPL and two open spreads: the day only read the bot's close, which never came. Now the journal's fills say what was held.
//  2. The trading book read only the broker snapshot's positions, so the PLTR Dec 31 170/165 put credit spread opened Dec 14 (after
//     the 175/170 closed Dec 11) was missing from the book, its max loss and the caps. Now every open journal position is in it.
//  3. NVDA and AAPL, bought on margin Dec 11, are held but the book had no place for shares. Now they're their own Stocks section.
// Data shaped like his: PLTR 175/170 opened and closed Dec 11, NVDA and AAPL bought Dec 11, PLTR 170/165 and QQQ 630/625 Dec 14.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { pool } from '../db.js';
import { saveFills, dayView, positionsAt } from '../lib/trading.js';
import { tradingBook, journalOnly, stockLine } from '../lib/options/book.js';
import { clearMarketCache } from '../lib/options/market.js';
import { _reset as resetFx, convert } from '../lib/options/fx.js';
import { usdFields, rowInCurrency } from '../lib/sentinelRead.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const NOW = new Date('2026-12-15T17:00:00Z'); // Tuesday, noon in New York
const PRICE = { PLTR: 172, QQQ: 628, INTC: 21, UBER: 70, NVDA: 131, AAPL: 338 };
const PREV = { PLTR: 170, QQQ: 630, INTC: 21.5, UBER: 69, NVDA: 129, AAPL: 340 };
const realFetch = globalThis.fetch;
let db;

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const opt = (id, time, symbol, type, strike, side, price, effect, expiry = '2026-12-31') => ({ id, time, underlying: symbol, kind: 'option', type, strike, expiry, side, quantity: 1, price, effect });
const stock = (id, time, symbol, side, quantity, price) => ({ id, time, symbol, side, quantity, price });

const FILLS = [
  // Dec 11: the PLTR 175/170 put credit spread opened and closed the same day; NVDA and AAPL bought (on margin)
  opt('f1', '2026-12-11T10:05:00-05:00', 'PLTR', 'put', 175, 'sell', 3.10, 'open'),
  opt('f2', '2026-12-11T10:05:00-05:00', 'PLTR', 'put', 170, 'buy', 1.60, 'open'),
  stock('f3', '2026-12-11T11:00:00-05:00', 'NVDA', 'buy', 10, 128.5987),
  stock('f4', '2026-12-11T11:02:00-05:00', 'AAPL', 'buy', 5, 340.79),
  opt('f5', '2026-12-11T15:30:00-05:00', 'PLTR', 'put', 175, 'buy', 2.00, 'close'),
  opt('f6', '2026-12-11T15:30:00-05:00', 'PLTR', 'put', 170, 'sell', 0.80, 'close'),
  // Dec 14: a new PLTR 170/165 put credit spread for US$1.23, and a QQQ 630/625 put debit spread
  opt('f7', '2026-12-14T10:15:00-05:00', 'PLTR', 'put', 170, 'sell', 2.98, 'open'),
  opt('f8', '2026-12-14T10:15:00-05:00', 'PLTR', 'put', 165, 'buy', 1.75, 'open'),
  opt('f9', '2026-12-14T11:40:00-05:00', 'QQQ', 'put', 630, 'buy', 6.10, 'open'),
  opt('f10', '2026-12-14T11:40:00-05:00', 'QQQ', 'put', 625, 'sell', 4.20, 'open'),
];

before(async () => {
  db = new PGlite({ parsers: { 1082: (s) => s, 1700: (s) => s } });
  await db.exec(readFileSync(join(__dirname, '..', 'schema.sql'), 'utf8'));
  const q = (text, params) => (/^\s*SET TRANSACTION/i.test(text) ? { rows: [] } : db.query(text, params));
  pool.query = q;
  pool.connect = async () => ({ query: q, release() {} });
  clearMarketCache(); resetFx();
  globalThis.fetch = async (url) => {
    const u = new URL(String(url));
    if (u.hostname.includes('finance.yahoo.com') && u.pathname.endsWith('/spark')) {
      const t = Date.parse('2026-12-15T16:55:00Z') / 1000;
      return json(Object.fromEntries(u.searchParams.get('symbols').split(',').filter((s) => PRICE[s]).map((s) => [s, { timestamp: [t], close: [PRICE[s]], chartPreviousClose: PREV[s] }])));
    }
    if (u.hostname.includes('bankofcanada.ca')) return json({ observations: [{ d: '2026-12-14', FXUSDCAD: { v: '1.4400' } }] });
    return json({}, 503); // nothing else reaches the network
  };
  await saveFills({ fills: FILLS }, { by: 'test' });
  // The broker snapshot as it last stood: INTC, QQQ (an older call spread) and UBER, NVDA and AAPL's shares; PLTR closed Dec 11.
  const ins = (symbol, shares, cost, legs, status = 'open') => db.query(`INSERT INTO options_positions (symbol, shares, cost, opened_on, legs, premium_collected, status, source) VALUES ($1, $2, $3, '2026-12-01', $4, 0, $5, 'broker')`,
    [symbol, shares, cost, JSON.stringify(legs), status]);
  const L = (side, type, strike, premium, expiry = '2027-01-15') => ({ side, type, strike, expiry, premium, contracts: 1 });
  await ins('INTC', 0, 0, [L('short', 'put', 19, 0.40), L('long', 'put', 18, 0.15)]);
  await ins('QQQ', 0, 0, [L('short', 'call', 660, 2.10), L('long', 'call', 665, 1.50)]);
  await ins('UBER', 0, 0, [L('short', 'put', 65, 0.90), L('long', 'put', 62, 0.40)]);
  await ins('NVDA', 10, 128.5987, []);
  await ins('AAPL', 5, 340.79, []);
  await ins('PLTR', 0, 0, [], 'closed');
  // His account size: 5% of it is the C$387 (US$268.75) per-position cap
  await db.query(`INSERT INTO settings (key, value) VALUES ('trading_book', $1)`, [JSON.stringify({ account_usd: 5375 })]);
});
after(async () => { globalThis.fetch = realFetch; await db?.close(); });

const closes = { NVDA: 130, AAPL: 339 };
const deps = { closeOf: async (s) => closes[s] ?? null, ledger: async () => null };

test('1. Dec 11: the day lists the shares still held at the close, priced at the day\'s close, with the open P&L', async () => {
  const d = await dayView('2026-12-11', deps);
  assert.deepEqual(d.positions.map((p) => [p.symbol, p.kind, p.quantity]), [['AAPL', 'stock', 5], ['NVDA', 'stock', 10]]); // the PLTR 175/170 closed that day
  const nvda = d.positions.find((p) => p.symbol === 'NVDA');
  assert.equal(nvda.entry, 128.5987);
  assert.equal(nvda.mark, 130);
  assert.equal(nvda.price_source, 'daily_close');
  assert.equal(nvda.unrealized, 14.01);
  assert.equal(d.positions.find((p) => p.symbol === 'AAPL').unrealized, -8.95);
  assert.equal(d.unrealized, 5.06);
  assert.equal(d.unrealized_source, 'positions');
  assert.equal(d.usd_cad, 1.44);
  assert.equal(nvda.unrealized_cad, convert(14.01, 'USD', 'CAD', 1.44));
  assert.equal(d.opened.length, 2);
});

test('1. Dec 14: both spreads leg by leg and the shares; an option with no price has no P&L, never a made-up one', async () => {
  const d = await dayView('2026-12-14', { ...deps, ledger: async (day) => (day === '2026-12-14' ? 5402.5 : null) });
  const keys = d.positions.map((p) => `${p.symbol} ${p.kind === 'option' ? `${p.strike}${p.opt_type[0].toUpperCase()} ${p.quantity}` : p.quantity}`);
  assert.deepEqual(keys, ['AAPL 5', 'NVDA 10', 'PLTR 165P 1', 'PLTR 170P -1', 'QQQ 625P -1', 'QQQ 630P 1']);
  const short170 = d.positions.find((p) => p.symbol === 'PLTR' && p.strike === 170);
  assert.equal(short170.entry, 2.98); // the new spread's own fill, not the Dec 11 170 leg
  assert.equal(short170.opened, '2026-12-14');
  assert.equal(short170.mark, null);
  assert.equal(short170.unrealized, null);
  assert.equal(d.unrealized, null); // not every line has a price
  assert.equal(d.account_value, 5402.5);
  assert.equal(d.account_value_source, 'ledger');
});

test('1. the bot\'s close, when it sent one, prices its lines', async () => {
  await db.query(`INSERT INTO trade_days (day, unrealized, account_value, positions) VALUES ('2026-12-14', 12.5, 5410, $1)`,
    [JSON.stringify([{ symbol: 'PLTR', kind: 'option', opt_type: 'put', strike: 170, expiry: '2026-12-31', quantity: -1, avg_cost: 2.98, mark: 2.50, unrealized: 48 }])]);
  try {
    const d = await dayView('2026-12-14', deps);
    const p = d.positions.find((x) => x.symbol === 'PLTR' && x.strike === 170);
    assert.equal(p.mark, 2.5); assert.equal(p.price_source, 'close'); assert.equal(p.unrealized, 48);
    assert.equal(d.unrealized, 12.5); assert.equal(d.unrealized_source, 'close');
    assert.equal(d.account_value, 5410); assert.equal(d.account_value_source, 'close');
  } finally { await db.query(`DELETE FROM trade_days WHERE day = '2026-12-14'`); }
});

test('positionsAt: a spread closed on a stock never hides a new one on other strikes, and an expired option is gone', () => {
  const f = (id, date, strike, side, price, expiry = '2026-12-31') => ({ id, fill_id: `x${id}`, filled_at: `${date}T15:00:00.000Z`, trade_date: date, symbol: 'PLTR', kind: 'option', opt_type: 'put', strike, expiry, side, quantity: 1, price, effect: null });
  const fills = [f(1, '2026-12-11', 175, 'sell', 3.1), f(2, '2026-12-11', 170, 'buy', 1.6), f(3, '2026-12-11', 175, 'buy', 2), f(4, '2026-12-11', 170, 'sell', 0.8),
    f(5, '2026-12-14', 170, 'sell', 2.98), f(6, '2026-12-14', 165, 'buy', 1.75), f(7, '2026-12-01', 150, 'sell', 1, '2026-12-04')];
  assert.deepEqual(positionsAt(fills, '2026-12-11').map((p) => p.key), []);
  assert.deepEqual(positionsAt(fills, '2026-12-14').map((p) => [p.strike, p.quantity, p.entry]), [[165, 1, 1.75], [170, -1, 2.98]]);
  assert.deepEqual(positionsAt(fills, '2026-12-03').map((p) => p.strike), [150]); // held until its expiry
});

test('2. the book holds the PLTR 170/165 from the journal: its max loss in the book and over the per-position cap', async () => {
  const b = await tradingBook(NOW);
  assert.deepEqual(b.underlyings.map((g) => g.symbol).sort(), ['INTC', 'PLTR', 'QQQ', 'UBER']);
  const pltr = b.underlyings.find((g) => g.symbol === 'PLTR');
  assert.equal(pltr.structures.length, 1);
  const st = pltr.structures[0];
  assert.equal(st.kind, 'put_credit_spread');
  assert.deepEqual(st.legs.map((l) => [l.side, l.strike]), [['short', 170], ['long', 165]]);
  assert.equal(st.credit, 123);
  assert.equal(st.max_loss, 377);
  assert.equal(st.source, 'journal');
  assert.ok(st.checks.some((c) => c.rule === 'journal'));
  // QQQ: the older call spread on record and the Dec 14 put debit spread from the journal, both
  const qqq = b.underlyings.find((g) => g.symbol === 'QQQ').structures.map((x) => x.kind).sort();
  assert.deepEqual(qqq, ['call_credit_spread', 'put_debit_spread']);
  assert.equal(b.caps.caps.position, 268.75); // his caps unchanged: 5% of the account he set
  assert.ok(b.caps.breaches.some((x) => x.cap === 'position' && /^PLTR Put credit spread 2026-12-31/.test(x.what) && x.used === 377), JSON.stringify(b.caps.breaches));
  assert.ok(b.caps.total >= 377 + 190);
  // In C$ at the app's rate: the C$544 he was told
  assert.equal(Math.round(convert(377, 'USD', 'CAD', 1.44)), 543);
});

test('2. a position the broker snapshot already holds is not counted twice', () => {
  const held = [{ symbol: 'PLTR', kind: 'option', opt_type: 'put', strike: 170, expiry: '2026-12-31', quantity: -1, entry: 2.98, opened: '2026-12-14' },
    { symbol: 'PLTR', kind: 'option', opt_type: 'put', strike: 165, expiry: '2026-12-31', quantity: 1, entry: 1.75, opened: '2026-12-14' },
    { symbol: 'NVDA', kind: 'stock', quantity: 10, entry: 128.5987, opened: '2026-12-11' }, { symbol: 'TSLA', kind: 'stock', quantity: 3, entry: 400, opened: '2026-12-14' }];
  const rows = [{ symbol: 'PLTR', shares: 0, legs: [{ side: 'short', type: 'put', strike: 170, expiry: '2026-12-31', contracts: 1 }, { side: 'long', type: 'put', strike: 165, expiry: '2026-12-31', contracts: 1 }] },
    { symbol: 'NVDA', shares: 10, legs: [] }];
  const j = journalOnly(held, rows);
  assert.deepEqual(j.rows, []);
  assert.deepEqual(j.stocks.map((x) => x.symbol), ['TSLA']);
  // the snapshot holding one of the two: only the other comes from the journal
  const half = journalOnly(held, [{ symbol: 'PLTR', shares: 0, legs: [rows[0].legs[0]] }]);
  assert.deepEqual(half.rows[0].legs.map((l) => l.strike), [165]);
});

test('3. NVDA and AAPL are the book\'s Stocks: shares, cost, last price, P&L; no stop, no defined max loss, on margin', async () => {
  const b = await tradingBook(NOW);
  assert.deepEqual(b.stocks.map((x) => x.symbol).sort(), ['AAPL', 'NVDA']);
  const nvda = b.stocks.find((x) => x.symbol === 'NVDA');
  assert.equal(nvda.shares, 10);
  assert.equal(nvda.cost, 128.5987);
  assert.equal(nvda.cost_basis, 1285.99);
  assert.equal(nvda.price, 131);
  assert.equal(nvda.pnl_now, 24.01);
  assert.equal(nvda.pnl_day, 20);
  assert.equal(nvda.no_stop, true); assert.equal(nvda.max_loss, null); assert.equal(nvda.max_loss_defined, false);
  assert.equal(nvda.on_margin, true); // his rules buy on margin (30% his own by default)
  assert.deepEqual(nvda.checks.map((c) => c.rule), ['no_stop', 'max_loss', 'margin']);
  assert.equal(b.stocks.find((x) => x.symbol === 'AAPL').pnl_now, -13.95);
  assert.equal(b.stock_totals.pnl_now, 10.06);
  // the agents' read: a stock row's money converts to C$, the share price and cost a share stay US$
  const fields = usdFields('trading_book');
  const row = { id: 'stock:NVDA', kind: 'stock', price: 131, cost: 128.5987, cost_basis: 1285.99, market_value: 1310, pnl_now: 24.01, pnl_day: 20 };
  const cad = rowInCurrency(row, fields, 'CAD', 1.44);
  assert.equal(cad.pnl_now, convert(24.01, 'USD', 'CAD', 1.44));
  assert.equal(cad.cost_basis, convert(1285.99, 'USD', 'CAD', 1.44));
  assert.equal(cad.market_value, convert(1310, 'USD', 'CAD', 1.44));
  assert.equal(cad.price, 131); assert.equal(cad.cost, 128.5987);
});

test('3. a stock with no price says so: no P&L made up', () => {
  const s = stockLine({ symbol: 'XYZ', shares: 4, cost: 10, source: 'journal' }, null, { marginPct: 100 });
  assert.equal(s.pnl_now, null); assert.equal(s.market_value, null); assert.equal(s.on_margin, false);
  assert.deepEqual(s.checks.map((c) => c.rule), ['no_stop', 'max_loss', 'journal']);
});

// Dec 22: Andrew enters each Wealthsimple fill email; a spread comes with one net price for both legs.
test('a spread entered from its email carries its net price on both legs; one booked with no price still says so', () => {
  const f = (fill_id, side, strike, price, extra = {}) => ({ id: null, fill_id, filled_at: '2026-12-21T15:17:00.000Z', trade_date: '2026-12-21', symbol: 'NVO', kind: 'option', opt_type: 'call', strike, expiry: '2027-01-15', side, quantity: 2, price, effect: 'open', ...extra });
  const mail = positionsAt([f('1a2992e04b3d7a13:1', 'sell', 40, 0.48), f('1a2992e04b3d7a13:2', 'buy', 42.5, 0)], '2026-12-22');
  assert.deepEqual(mail.map((p) => [p.strike, p.entry, p.net_priced]), [[40, 0.48, true], [42.5, 0, true]]);
  const booked = positionsAt([f('ledger:2895:0', 'sell', 40, 0, { source: 'ledger' }), f('ledger:2895:1', 'buy', 42.5, 0, { source: 'ledger' })], '2026-12-22');
  assert.ok(booked.every((p) => !p.net_priced));
});
