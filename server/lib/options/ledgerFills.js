// The fills booked in the Wealthsimple ledger count in the trading book (#530, Dec 21). The Grok bots that sent the journal its
// fills and the broker its snapshots were retired Dec 17; since then Mike books each Wealthsimple fill email into the account as an
// "Investment buy/sell" transaction (tx 2891-2896), and the book, reading only the journal and the last snapshot, still showed the
// QQQ, PLTR and UBER spreads and the HYLD shares he had closed, and none of the NFLX, NOW and QQQ spreads he had opened.
//
// Now:
//   1. Each buy/sell line on the Wealthsimple account is read into fills (parseLedgerLine): "sell to open 3 NFLX Jan 15 2027 $63
//      call", "buy to close 1 QQQ 2026-12-31 $630 put", an OCC symbol, "Sell 100 HYLD @ C$13.60"; a spread's legs may share one line,
//      split by "/", ";" or " and ". A line it can't read is listed on the book (ledger_unread), never guessed.
//   2. They join the journal's own fills, less the ones the journal already holds (the same contract, side and quantity within
//      three days: the bot sent the fill and the ledger has its cash), from the journal's first day on (mergeFills).
//   3. A position on the broker snapshot is cut by what the fills after that snapshot closed (closedAfter), so a spread closed since
//      the bots stopped leaves the book. The daily mark (wsMark.js) prices the book, so it prices exactly these legs.
// Read only: the transactions are never changed.
import { pool } from '../../db.js';
import { toISODate } from '../dates.js';
import { parseOcc } from './market.js';

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
const pad = (n) => String(n).padStart(2, '0');
const DAY_MS = 864e5;
const keyOf = (f) => (f.kind === 'option' ? `${f.symbol} ${f.expiry} ${Number(f.strike)} ${f.opt_type}` : f.symbol);

/** "Jan 15 2027", "Jan 15, 2027", "Jan 15" (the next one on or after the line's date), "2027-01-15" → YYYY-MM-DD, or null. */
function expiryOf(text, date) {
  const iso = /\b(20\d\d)-(\d\d)-(\d\d)\b/.exec(text);
  if (iso) return iso[0];
  const m = /\b(jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(20\d\d|'?\d\d)\b)?/i.exec(text);
  if (!m) return null;
  const mo = MONTHS[m[1].toLowerCase()]; const d = Number(m[2]);
  if (!(d >= 1 && d <= 31)) return null;
  if (m[3]) { const y = m[3].replace("'", ''); return `${y.length === 2 ? `20${y}` : y}-${pad(mo)}-${pad(d)}`; }
  const y0 = Number(String(date).slice(0, 4));
  const at = `${y0}-${pad(mo)}-${pad(d)}`;
  return at >= String(date) ? at : `${y0 + 1}-${pad(mo)}-${pad(d)}`;
}

const SIDE = /\b(buy|bought|sell|sold|btc|bto|stc|sto)\b(?:\s+to\s+(open|close))?/i;
const sideOf = (w) => (/^(buy|bought|btc|bto)$/i.test(w) ? 'buy' : 'sell');
const effectOf = (w, word) => (word ? word.toLowerCase() : /^(bto|sto)$/i.test(w) ? 'open' : /^(btc|stc)$/i.test(w) ? 'close' : null);
const NOT_SYM = new Set(['TO', 'OPEN', 'CLOSE', 'CALL', 'CALLS', 'PUT', 'PUTS', 'X', 'OF', 'SHARES', 'SHARE', 'SH', 'AT', 'US', 'C', 'P']);

/** One leg of a line: { kind, symbol, opt_type, strike, expiry, side, quantity, price, effect } or null. Pure. */
function legOf(seg, date, carry, optionLine) {
  const s = SIDE.exec(seg);
  if (!s) return null;
  const rest = seg.slice(s.index + s[0].length);
  const side = sideOf(s[1]); const effect = effectOf(s[1], s[2]);
  const price = (() => { const p = /(?:@|\bat)\s*(?:US|C)?\$?\s*(\d+(?:\.\d+)?)/i.exec(rest); return p ? Number(p[1]) : null; })();
  const occ = /\b([A-Z]{1,6})\s?(\d{6}[CP]\d{8})\b/.exec(rest);
  const qtyM = /^\s*([\d,]+(?:\.\d+)?)\b/.exec(rest);
  const quantity = qtyM ? Number(qtyM[1].replace(/,/g, '')) : null;
  if (occ) {
    const o = parseOcc(`${occ[1]}${occ[2]}`);
    if (o && quantity > 0) return { kind: 'option', symbol: o.root, opt_type: o.type, strike: o.strike, expiry: o.expiry, side, quantity, price, effect };
  }
  if (!(quantity > 0)) return null;
  const after = rest.slice(qtyM[0].length);
  const symM = /^\s*(?:x\s+)?(?:shares?\s+(?:of\s+)?|sh\s+)?\$?([A-Z]{1,6}(?:\.[A-Z]{1,2})?)\b/.exec(after);
  const symbol = symM && !NOT_SYM.has(symM[1]) ? symM[1] : carry.symbol;
  if (!symbol) return null;
  const tail = symM ? after.slice(symM[0].length) : after;
  const type = /\b(calls?|puts?)\b/i.exec(tail) || /\$?\d+(?:\.\d+)?\s?([CP])\b/.exec(tail);
  if (type) {
    const opt_type = /^c/i.test(type[1]) ? 'call' : 'put';
    const strikeM = /\$\s*(\d+(?:\.\d+)?)/.exec(tail.replace(/(?:@|\bat)\s*(?:US|C)?\$?\s*\d+(?:\.\d+)?/i, '')) || /\b(\d+(?:\.\d+)?)\s?[CP]\b/.exec(tail) || /\b(\d+(?:\.\d+)?)\s+(?:calls?|puts?)\b/i.exec(tail);
    const expiry = expiryOf(tail, date) || carry.expiry;
    const strike = strikeM ? Number(strikeM[1]) : null;
    if (!(strike > 0) || !expiry) return null;
    return { kind: 'option', symbol, opt_type, strike, expiry, side, quantity, price, effect };
  }
  // shares: no option words anywhere in the line ("Put credit spread: sell to open 1 META" names no strike: unread, not 1 share)
  if (optionLine) return null;
  return { kind: 'stock', symbol, opt_type: null, strike: null, expiry: null, side, quantity, price, effect };
}

/** One ledger line's words → { fills, read } (read false: words that look like a trade but couldn't be read whole). Pure. */
export function parseLedgerLine(text, date) {
  const words = String(text || '').replace(/\s+/g, ' ').trim();
  // The line's title ("Call credit spread: ...") is left off; the legs are split on / ; and "and".
  const body = words.replace(/^[^:]{0,60}:\s*/, (m) => (SIDE.test(m) ? m : ''));
  const segs = body.split(/\s*(?:\/|;|\band\b)\s*/i).filter((x) => SIDE.test(x));
  if (!segs.length) return { fills: [], read: !/\b(calls?|puts?|spread|shares?)\b/i.test(words) };
  const optionLine = /\b(calls?|puts?|spread|condor|options?)\b/i.test(words) || /\b[A-Z]{1,6}\s?\d{6}[CP]\d{8}\b/.test(words);
  const fills = []; const carry = { symbol: null, expiry: null };
  for (const seg of segs) {
    const l = legOf(seg, date, carry, optionLine);
    if (!l) return { fills: [], read: false };
    carry.symbol = l.symbol; if (l.expiry) carry.expiry = l.expiry;
    fills.push(l);
  }
  return { fills, read: true };
}

/**
 * The ledger's fills joined to the journal's (pure). journal: the journal's fills; ledger: [{ id, date, words, fills }] from the
 * Wealthsimple account. A ledger fill the journal already has (same contract, side and quantity, within 3 days) is the same fill;
 * a ledger line before the journal's first day is history the snapshot already holds. Returns { fills: journal + the rest, sorted,
 * added: how many came from the ledger }.
 */
export function mergeFills(journal = [], ledger = [], { since = null, record = [] } = {}) {
  const first = since || journal.map((f) => f.trade_date).sort()[0] || null;
  // A line that doesn't say open or close: selling shares closes them (the account can't short); an option bought or sold against
  // a leg the snapshot holds on the other side closes it. Said so, a fill closing nothing is left out (positionsAt), never a new
  // position the other way.
  const closes = (l) => (l.kind === 'stock' ? l.side === 'sell' : record.some((r) => r.symbol === l.symbol && (r.legs || []).some((x) =>
    toISODate(x.expiry) === l.expiry && Number(x.strike) === Number(l.strike) && x.type === l.opt_type && (x.side === 'short') === (l.side === 'buy'))));
  const pool_ = journal.map((f) => ({ f, used: false }));
  const out = [...journal];
  let added = 0;
  for (const t of ledger) {
    if (first && t.date < first) continue;
    t.fills.forEach((l, i) => {
      const same = pool_.find((x) => !x.used && keyOf(x.f) === keyOf(l) && x.f.side === l.side && Number(x.f.quantity) === Number(l.quantity)
        && Math.abs(Date.parse(`${x.f.trade_date}T12:00:00Z`) - Date.parse(`${t.date}T12:00:00Z`)) <= 3 * DAY_MS);
      if (same) { same.used = true; return; }
      added += 1;
      // A ledger line has a date and no time: it counts at that day's close (21:00 UTC, 16:00 in New York in winter).
      out.push({ id: null, fill_id: `ledger:${t.id}:${i}`, filled_at: `${t.date}T21:00:00.000Z`, trade_date: t.date, ...l, effect: l.effect || (closes(l) ? 'close' : null), price: l.price ?? 0, price_known: l.price != null, fees: 0, realized: null, source: 'ledger', transaction_id: t.id });
    });
  }
  out.sort((a, b) => String(a.filled_at).localeCompare(String(b.filled_at)) || (a.id || 0) - (b.id || 0));
  return { fills: out, added };
}

/**
 * The broker snapshot's positions less what the fills after it closed (pure). rows: the open positions on record, each with its
 * synced_at (the snapshot's time; a row with none, entered by hand, is left as it is). For each leg, the fills on the same contract
 * after the snapshot: what they take off (net, in the closing direction) comes off the leg, never below none; shares the same.
 * Returns the rows with legs cut, the emptied legs gone, and closed_after: [what was cut].
 */
export function closedAfter(fills = [], rows = []) {
  const closed = [];
  const net = (at, key) => fills.filter((f) => keyOf(f) === key && Date.parse(f.filled_at) > at)
    .reduce((t, f) => t + (f.side === 'buy' ? 1 : -1) * Number(f.quantity), 0);
  const out = rows.map((r) => {
    const at = r.synced_at ? Date.parse(r.synced_at) : NaN;
    if (!Number.isFinite(at)) return r;
    const legs = (r.legs || []).map((l) => {
      const key = `${r.symbol} ${toISODate(l.expiry)} ${Number(l.strike)} ${l.type}`;
      const dir = l.side === 'short' ? 1 : -1; // buying closes a short leg, selling a long one
      const off = Math.min(Number(l.contracts) || 0, Math.max(0, dir * net(at, key)));
      if (off > 0) closed.push(`${r.symbol} ${toISODate(l.expiry)} ${l.strike} ${l.type} ${l.side} x${off}`);
      return { ...l, contracts: (Number(l.contracts) || 0) - off };
    }).filter((l) => l.contracts > 0);
    let shares = Number(r.shares) || 0;
    if (shares > 0) {
      const off = Math.min(shares, Math.max(0, -net(at, r.symbol)));
      if (off > 0) { closed.push(`${r.symbol} ${off} shares`); shares -= off; }
    }
    return { ...r, legs, shares };
  });
  return { rows: out, closed_after: closed };
}

/** The Wealthsimple account's buy/sell lines, read: [{ id, date, words, fills }] and unread: [{ id, date, words }]. */
export async function ledgerLines({ db = pool, since = null } = {}) {
  const { rows } = await db.query(
    `SELECT t.id, t.date, CONCAT_WS(' ', t.description, t.review_note) AS words
       FROM transactions t JOIN accounts a ON a.id = t.account_id JOIN expense_categories c ON c.id = t.category_id
      WHERE a.name ILIKE '%wealthsimple%' AND a.account_type = 'investment' AND c.name ILIKE 'investment buy/sell%'
        AND ($1::date IS NULL OR t.date >= $1::date)
      ORDER BY t.date, t.id`, [since]);
  const read = []; const unread = [];
  for (const r of rows) {
    const date = toISODate(r.date);
    const p = parseLedgerLine(r.words, date);
    if (p.fills.length) read.push({ id: r.id, date, words: r.words, fills: p.fills });
    else if (!p.read) unread.push({ id: r.id, date, words: r.words });
  }
  return { read, unread };
}
