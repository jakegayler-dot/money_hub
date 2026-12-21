// #530 (Dec 21): after Mike booked every Wealthsimple fill email into the ledger (tx 2891-2896), the Trading book still showed the
// QQQ Dec 31 put debit spread, the PLTR Dec 31 put credit spread and the UBER Dec 31 call credit spread he had closed and the HYLD
// shares he had sold, and none of the NFLX, NOW and QQQ Jan 15 spreads he had opened: it read only the bots' journal and their last
// broker snapshot, both silent since the bots were retired Dec 17. Data shaped like his week.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { pool } from '../db.js';
import { saveFills } from '../lib/trading.js';
import { tradingBook } from '../lib/options/book.js';
import { markOf } from '../lib/options/wsMark.js';
import { parseLedgerLine, mergeFills, closedAfter } from '../lib/options/ledgerFills.js';
import { clearMarketCache } from '../lib/options/market.js';
import { _reset as resetFx } from '../lib/options/fx.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const NOW = new Date('2026-12-21T17:00:00Z'); // Monday, noon in New York
const PRICE = { NFLX: 61.5, NOW: 79, QQQ: 688, PLTR: 175, UBER: 68 };
const realFetch = globalThis.fetch;
let db;
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('a ledger line is read leg by leg; one that names no strike is not read, never taken for shares', () => {
  const nflx = parseLedgerLine('Call credit spread: sell to open 3 NFLX Jan 15 2027 $63 call @ $0.52 / buy to open 3 NFLX Jan 15 2027 $64 call @ $0.20', '2026-12-18');
  assert.equal(nflx.read, true);
  assert.deepEqual(nflx.fills.map((f) => [f.symbol, f.expiry, f.strike, f.opt_type, f.side, f.quantity, f.price, f.effect]),
    [['NFLX', '2027-01-15', 63, 'call', 'sell', 3, 0.52, 'open'], ['NFLX', '2027-01-15', 64, 'call', 'buy', 3, 0.2, 'open']]);
  // no year: the next Jan 15 after the line's date; the second leg may leave out the stock and the date
  const now_ = parseLedgerLine('Call credit spread: sell to open 2 NOW Jan 15 $82 call / buy to open 2 $84 call', '2026-12-18');
  assert.deepEqual(now_.fills.map((f) => [f.symbol, f.expiry, f.strike, f.side]), [['NOW', '2027-01-15', 82, 'sell'], ['NOW', '2027-01-15', 84, 'buy']]);
  const roll = parseLedgerLine('Roll: buy to close 1 SPCX Nov 20 $145 call / sell to open 1 SPCX Nov 23 $145 call', '2026-11-18');
  assert.deepEqual(roll.fills.map((f) => [f.expiry, f.effect]), [['2026-11-20', 'close'], ['2026-11-23', 'open']]);
  const occ = parseLedgerLine('Bought 2 QQQ 261231P00630000 at 6.10', '2026-12-14');
  assert.deepEqual(occ.fills.map((f) => [f.symbol, f.strike, f.opt_type, f.expiry, f.quantity, f.price]), [['QQQ', 630, 'put', '2026-12-31', 2, 6.1]]);
  const shares = parseLedgerLine('Sell 100 HYLD @ C$13.60', '2026-12-17');
  assert.deepEqual(shares.fills.map((f) => [f.kind, f.symbol, f.side, f.quantity, f.price]), [['stock', 'HYLD', 'sell', 100, 13.6]]);
  assert.deepEqual(parseLedgerLine('Put credit spread: sell to open 1 META', '2026-12-02'), { fills: [], read: false });
  assert.equal(parseLedgerLine('Interest on cash', '2026-12-02').read, true); // not a trade at all
});

test('the same fill in the journal and the ledger counts once; a close the snapshot holds comes off it', () => {
  const j = [{ id: 1, fill_id: 'b1', filled_at: '2026-12-14T16:40:00.000Z', trade_date: '2026-12-14', kind: 'option', symbol: 'QQQ', opt_type: 'put', strike: 630, expiry: '2026-12-31', side: 'buy', quantity: 1, price: 6.1, effect: 'open' }];
  const led = [{ id: 7, date: '2026-12-15', fills: parseLedgerLine('buy to open 1 QQQ Dec 31 $630 put', '2026-12-15').fills }];
  assert.equal(mergeFills(j, led).added, 0);
  const row = { symbol: 'PLTR', shares: 0, synced_at: '2026-12-15T21:30:00Z', legs: [{ side: 'short', type: 'put', strike: 170, expiry: '2026-12-31', contracts: 1 }, { side: 'long', type: 'put', strike: 165, expiry: '2026-12-31', contracts: 1 }] };
  const close = mergeFills([], [{ id: 8, date: '2026-12-17', fills: parseLedgerLine('buy 1 PLTR Dec 31 $170 put / sell 1 PLTR Dec 31 $165 put', '2026-12-17').fills }], { record: [row] }).fills;
  assert.deepEqual(close.map((f) => f.effect), ['close', 'close'], "no open or close said: against the snapshot's legs it closes them");
  const cut = closedAfter(close, [row]);
  assert.deepEqual(cut.rows[0].legs, []);
  assert.equal(cut.closed_after.length, 2);
  // a row entered by hand (no snapshot time) is left as it is
  assert.equal(closedAfter(close, [{ ...row, synced_at: null }]).rows[0].legs.length, 2);
});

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
      const t = Date.parse('2026-12-21T16:55:00Z') / 1000;
      return json(Object.fromEntries(u.searchParams.get('symbols').split(',').filter((s) => PRICE[s]).map((s) => [s, { timestamp: [t], close: [PRICE[s]], chartPreviousClose: PRICE[s] }])));
    }
    if (u.hostname.includes('bankofcanada.ca')) return json({ observations: [{ d: '2026-12-18', FXUSDCAD: { v: '1.4426' } }] });
    return json({}, 503);
  };
  const opt = (id, time, symbol, type, strike, side, price) => ({ id, time, underlying: symbol, kind: 'option', type, strike, expiry: '2026-12-31', side, quantity: 1, price, effect: 'open' });
  // The journal, from the bots: UBER's call credit spread Dec 12, QQQ's put debit spread Dec 14
  await saveFills({ fills: [opt('u1', '2026-12-12T10:00:00-05:00', 'UBER', 'call', 65, 'sell', 0.6), opt('u2', '2026-12-12T10:00:00-05:00', 'UBER', 'call', 66, 'buy', 0.3),
    opt('q1', '2026-12-14T11:40:00-05:00', 'QQQ', 'put', 630, 'buy', 6.1), opt('q2', '2026-12-14T11:40:00-05:00', 'QQQ', 'put', 625, 'sell', 4.2)] }, { by: 'test' });
  // The broker's last snapshot, Dec 15 after the close: PLTR's put credit spread and 100 HYLD
  const ins = (symbol, shares, cost, legs) => db.query(`INSERT INTO options_positions (symbol, shares, cost, opened_on, legs, status, source, synced_at) VALUES ($1, $2, $3, '2026-12-14', $4, 'open', 'broker', '2026-12-15T21:30:00Z')`, [symbol, shares, cost, JSON.stringify(legs)]);
  await ins('PLTR', 0, 0, [{ side: 'short', type: 'put', strike: 170, expiry: '2026-12-31', premium: 2.98, contracts: 1 }, { side: 'long', type: 'put', strike: 165, expiry: '2026-12-31', premium: 1.75, contracts: 1 }]);
  await ins('HYLD', 100, 14.25, []);
  // The Wealthsimple ledger as Mike booked it
  const acct = (await db.query(`INSERT INTO accounts (name, ledger, account_type, opening_balance) VALUES ('Wealthsimple - Jake', 'personal', 'investment', 5020.17) RETURNING id`)).rows[0].id;
  const cat = (await db.query(`INSERT INTO expense_categories (name, class, ledger, kind) VALUES ('Investment buy/sell', 'variable_seasonal', 'personal', 'expense') RETURNING id`)).rows[0].id;
  const tx = (date, amount, description, category = cat) => db.query(`INSERT INTO transactions (account_id, ledger, date, amount, description, category_id, is_transfer) VALUES ($1, 'personal', $2, $3, $4, $5, true)`, [acct, date, amount, description, category]);
  await tx('2026-12-15', -64.5, 'Put debit spread: buy to open 1 QQQ Dec 31 $630 put / sell to open 1 QQQ Dec 31 $625 put'); // the journal's own fill, a day late
  await tx('2026-12-15', -40, 'Call credit spread close: buy to close 1 UBER Dec 31 $65 call / sell to close 1 UBER Dec 31 $66 call');
  await tx('2026-12-17', 210, 'Put debit spread close: sell to close 1 QQQ Dec 31 2026 $630 put / buy to close 1 QQQ Dec 31 2026 $625 put');
  await tx('2026-12-17', -80, 'Put credit spread close: buy to close 1 PLTR Dec 31 $170 put / sell to close 1 PLTR Dec 31 $165 put');
  await tx('2026-12-17', 1360, 'Sell 100 HYLD @ C$13.60');
  await tx('2026-12-18', 138, 'Call credit spread: sell to open 3 NFLX Jan 15 2027 $63 call @ $0.52 / buy to open 3 NFLX Jan 15 2027 $64 call @ $0.20');
  await tx('2026-12-18', 90, 'Call credit spread: sell to open 2 NOW Jan 15 $82 call / buy to open 2 NOW Jan 15 $84 call');
  await tx('2026-12-19', -250, 'Call debit spread: buy to open 1 QQQ Jan 15 2027 $690 call / sell to open 1 QQQ Jan 15 2027 $695 call');
  await tx('2026-12-19', 60, 'Put credit spread: sell to open 1 META');
  await tx('2026-12-21', 2432.87, 'Market value adjustment', null);
});
after(async () => { globalThis.fetch = realFetch; await db?.close(); });

test('the book holds what the ledger says is open: the closed spreads and HYLD gone, NFLX, NOW and the QQQ call spread in', async () => {
  const b = await tradingBook(NOW);
  const held = b.underlyings.flatMap((g) => g.structures.map((s) => `${g.symbol} ${s.expiry} ${s.kind} x${s.contracts}`)).sort();
  assert.deepEqual(held, ['NFLX 2027-01-15 call_credit_spread x3', 'NOW 2027-01-15 call_credit_spread x2', 'QQQ 2027-01-15 call_debit_spread x1']);
  assert.deepEqual(b.stocks, [], 'HYLD sold Dec 17');
  assert.ok(b.closed_since_snapshot.some((x) => /^PLTR/.test(x)) && b.closed_since_snapshot.includes('HYLD 100 shares'), JSON.stringify(b.closed_since_snapshot));
  const nflx = b.underlyings.find((g) => g.symbol === 'NFLX').structures[0];
  assert.equal(nflx.credit, 96); // (0.52 - 0.20) x 3 x 100
  assert.equal(nflx.max_loss, 204);
  // the line it couldn't read is said, with its transaction
  assert.deepEqual(b.ledger_unread.map((x) => x.words), ['Put credit spread: sell to open 1 META']);
  // and the daily mark prices exactly these legs
  const m = markOf(b, 1.4426);
  assert.equal(m.missing.length, 0);
  assert.deepEqual(m.lines.map((l) => l.what.split(' ')[0]).sort(), ['NFLX', 'NOW', 'QQQ']);
});
