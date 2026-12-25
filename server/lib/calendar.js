// The money calendar: everything with a date on it, in one list.
//
//   bills, recurring bills, loan payments, card statements, contract
//   payments  — from their own tables (already sent to Sentinel)
//   tax       — CRA: the Dec 31 farm instalment, the Apr 30 balance and the
//               Jun 15 filing deadline, with the amounts from the Tax tab
//   gst       — each GST return's due date, from the filing frequency set
//               on the Tax tab, with the refund or payment
//   deadlines — farm program dates (SCIC, AgriStability, AgriInvest, LPI),
//               year-end and anything added by hand: stored once as a
//               month and day (or "2nd Thursday of June") and repeated
//               every year, so a date that moves is fixed in one place
//
// Recurring payments are also LEARNED from the ledger: a payee paid on a
// steady cycle is suggested as a recurring bill, which once confirmed
// lands here, in Cash Flow, and in bill matching like any other bill.
import { pool, getSetting } from '../db.js';
import { toISODate, todayISO, addMonths, addDays } from './dates.js';
import { billDates } from './billDates.js';
import { LATEST_STATEMENTS_SQL } from './cardLedger.js';
import { applyPaidDeadlines } from './deadlinePaid.js';

const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const pad = (n) => String(n).padStart(2, '0');
const lastDay = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const dayNum = (d) => { const [y, m, dd] = toISODate(d).split('-').map(Number); return Date.UTC(y, m - 1, dd) / 86400000; };
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const ORD = ['', '1st', '2nd', '3rd', '4th', 'last'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** The date a deadline falls on in `year`: a fixed day (clamped to month end) or the nth weekday. */
export function deadlineDate(d, year) {
  const m = Number(d.month);
  if (d.weekday != null && d.nth != null) {
    if (Number(d.nth) === 5) { // last
      for (let day = lastDay(year, m); day > 0; day--) if (new Date(Date.UTC(year, m - 1, day)).getUTCDay() === Number(d.weekday)) return `${year}-${pad(m)}-${pad(day)}`;
    }
    let count = 0;
    for (let day = 1; day <= lastDay(year, m); day++) {
      if (new Date(Date.UTC(year, m - 1, day)).getUTCDay() === Number(d.weekday) && ++count === Number(d.nth)) return `${year}-${pad(m)}-${pad(day)}`;
    }
  }
  return `${year}-${pad(m)}-${pad(Math.min(Number(d.day) || 1, lastDay(year, m)))}`;
}

/** "Jun 30", "2nd Thursday of June". */
export const describeRule = (d) => (d.weekday != null && d.nth != null
  ? `${ORD[d.nth]} ${DAYS[d.weekday]} of ${MONTHS[d.month - 1]}`
  : `${MONTHS[d.month - 1]} ${d.day}`);

const fill = (s, year) => String(s || '').replaceAll('{year}', String(year)).replaceAll('{prev}', String(year - 1)).replaceAll('{next}', String(year + 1));

/** Program and year-end deadlines in [from, to]. */
export async function deadlineItems(from, to, db = pool) {
  const { rows } = await db.query('SELECT * FROM calendar_deadlines WHERE enabled ORDER BY month, day, id');
  const out = [];
  const y0 = Number(from.slice(0, 4));
  const y1 = Number(to.slice(0, 4));
  for (const d of rows) {
    for (let y = y0; y <= y1; y++) {
      const date = deadlineDate(d, y);
      if (date < from || date > to) continue;
      out.push({
        id: `deadline:${d.key}:${date}`, date, kind: d.kind || 'program', title: fill(d.title, y),
        notes: fill(d.notes, y) || null, url: d.url || null, deadline_id: d.id, rule: describeRule(d), amount: null,
      });
    }
  }
  // A payment deadline already paid this season is done, not something still to pay (lib/deadlinePaid.js).
  return applyPaidDeadlines(out, db);
}

/** CRA income tax dates for the years around [from, to], with amounts from the Tax tab. */
export async function taxItems(from, to) {
  const { farmIncomeTax } = await import('./tax.js');
  const out = [];
  const y0 = Number(from.slice(0, 4)) - 1;
  const y1 = Number(to.slice(0, 4));
  for (let y = y0; y <= y1; y++) {
    const dates = { inst: `${y}-12-31`, bal: `${y + 1}-04-30`, file: `${y + 1}-06-15` };
    if (![dates.inst, dates.bal, dates.file].some((d) => d >= from && d <= to)) continue;
    const t = await farmIncomeTax(y).catch(() => null);
    const basis = t ? (t.scenario || t.projected) : null;
    const total = basis ? Number(basis.tax.total) : null;
    const paid = await getSetting(`tax_instalment_paid_${y}`, null);
    const inst = t?.instalment;
    if (dates.inst >= from && dates.inst <= to && inst?.required) {
      out.push({ id: `tax:inst:${y}`, date: dates.inst, kind: 'tax', title: `Farm income tax instalment for ${y} (CRA)`,
        amount: -r2(paid?.amount ?? inst.amount), done: !!paid, notes: `Two-thirds of the estimated tax, or of last year's — whichever is less.${inst.prior_year_status === 'unassessed' ? ' Last year\'s figure is unassessed.' : ''} On the Tax tab.`, link: '/tax' });
    }
    if (dates.bal >= from && dates.bal <= to && total != null) {
      const owing = Math.max(0, total - Number(paid?.amount ?? (inst?.required ? inst.amount : 0)));
      out.push({ id: `tax:bal:${y}`, date: dates.bal, kind: 'tax', title: `${y} income tax balance due (CRA)`,
        amount: owing > 0.5 ? -r2(owing) : null, notes: 'Interest runs from today on anything unpaid, even though the return isn\'t due until June 15.', link: '/tax' });
    }
    if (dates.file >= from && dates.file <= to) {
      out.push({ id: `tax:file:${y}`, date: dates.file, kind: 'tax', title: `File the ${y} T1 return (self-employed farm)`, amount: null,
        notes: 'Your T1 and the farm statement (T2042). AgriStability and AgriInvest forms are due with it in Saskatchewan — see Jun 30.', link: '/tax' });
    }
  }
  return out;
}

/** GST returns due in [from, to], with the expected refund (+) or payment (−). */
export async function gstItems(from, to) {
  const { gstReport } = await import('./tax.js');
  const out = [];
  for (let y = Number(from.slice(0, 4)) - 1; y <= Number(to.slice(0, 4)); y++) {
    const rep = await gstReport(y).catch(() => null);
    for (const p of rep?.periods || []) {
      if (p.due < from || p.due > to) continue;
      const done = ['filed', 'settled'].includes(p.status);
      const net = p.filed_net ?? p.net;
      out.push({
        id: `gst:${p.start}`, date: p.due, kind: 'gst', title: `GST return — ${p.label}${done ? ' (filed)' : ''}`,
        amount: net == null || Math.abs(net) < 0.5 ? null : -r2(net), done,
        notes: net < 0 ? 'A refund — file to get it.' : 'A payment to CRA.', link: '/tax',
      });
    }
  }
  return out;
}

/**
 * Statements coming out in [from, to]: each account and open card with a
 * statement day, every month (a day past the month's end falls on its last
 * day). A reminder to send the statement in.
 */
export async function statementReleaseItems(from, to, db = pool) {
  const [{ rows: accts }, { rows: cards }, { rows: got }] = await Promise.all([
    db.query('SELECT id, name, statement_day FROM accounts WHERE statement_day IS NOT NULL'),
    db.query(`SELECT id, name, statement_day FROM credit_cards WHERE statement_day IS NOT NULL AND status = 'active'`),
    // The newest statement sent in for each: a statement-out task is done once one covering it is in.
    db.query(`SELECT account_id, credit_card_id, MAX(COALESCE(period_end, created_at::date)) AS last FROM statement_imports GROUP BY 1, 2`).catch(() => ({ rows: [] })),
  ]);
  const lastIn = new Map(got.map((g) => [g.credit_card_id ? `c${g.credit_card_id}` : `a${g.account_id}`, g.last ? toISODate(g.last) : null]));
  const out = [];
  const [fy, fm] = from.split('-').map(Number);
  const [ty, tm] = to.split('-').map(Number);
  for (const [prefix, list] of [['a', accts], ['c', cards]]) {
    for (const x of list) {
      for (let y = fy, m = fm; y < ty || (y === ty && m <= tm); m === 12 ? (y++, m = 1) : m++) {
        const date = `${y}-${pad(m)}-${pad(Math.min(Number(x.statement_day), lastDay(y, m)))}`;
        if (date < from || date > to) continue;
        const last = lastIn.get(`${prefix}${x.id}`);
        out.push({ id: `stmt-out:${prefix}${x.id}:${date}`, date, kind: 'statement', title: `Statement out — ${x.name}`, amount: null,
          done: !!last && last >= addDays(date, -5),
          notes: 'Send it in so the ledger stays current.', link: prefix === 'c' ? '/credit-cards' : '/accounts' });
      }
    }
  }
  return out;
}

/** Everything on the money calendar from `from` to `to` (inclusive), soonest first. */
export async function calendarItems({ from, to, today = todayISO() }) {
  const toExcl = addDays(to, 1);
  const [{ rows: bills }, { rows: pays }, { rows: cards }, { rows: contracts }, { rows: loans }, deadlines, tax, gst, releases] = await Promise.all([
    pool.query(`SELECT b.*, p.name AS vendor FROM bills b LEFT JOIN payees p ON p.id = b.payee_id WHERE b.status = 'unpaid'`),
    pool.query(`SELECT lp.*, COALESCE(NULLIF(l.name, ''), l.lender) AS loan FROM loan_payments lp JOIN loans l ON l.id = lp.loan_id
                WHERE NOT lp.paid AND NOT lp.is_adjustment AND lp.due_date <= $1`, [to]),
    pool.query(`SELECT s.*, cc.name AS card, GREATEST(s.statement_balance - COALESCE(s.paid_amount, 0), 0) AS owing
                FROM (${LATEST_STATEMENTS_SQL}) s JOIN credit_cards cc ON cc.id = s.credit_card_id WHERE NOT s.paid AND cc.status = 'active'`),
    pool.query(`SELECT * FROM sale_contracts WHERE status IN ('open', 'delivered') AND expected_payment_date IS NOT NULL`),
    pool.query(`SELECT id, COALESCE(NULLIF(name, ''), lender) AS name, covenant_date, covenant_notes FROM loans WHERE covenant_date IS NOT NULL`),
    deadlineItems(from, to), taxItems(from, to), gstItems(from, to), statementReleaseItems(from, to),
  ]);
  const items = [...deadlines, ...tax, ...gst, ...releases];
  for (const b of bills) {
    // Overdue ones show on today; a recurring one also shows its next cycles.
    for (const d of billDates(b, today, toExcl)) {
      const date = d < today ? today : d;
      if (date < from || date > to) continue;
      items.push({ id: `bill:${b.id}:${d}`, date, kind: 'bill', title: b.vendor && !b.name.includes(b.vendor) ? `${b.vendor} — ${b.name}` : b.name,
        amount: -r2(b.amount), overdue: d < today, due: d, recurring: b.frequency !== 'one_time', link: '/bills' });
    }
  }
  for (const p of pays) {
    const d = toISODate(p.due_date);
    const date = d < today ? today : d;
    if (date < from) continue;
    items.push({ id: `loan:${p.id}`, date, kind: 'loan', title: `Loan payment — ${p.loan}`, amount: -r2(Number(p.principal_amount) + Number(p.interest_amount)),
      overdue: d < today, due: d, link: '/loans' });
  }
  for (const c of cards) {
    const d = toISODate(c.due_date);
    const date = d < today ? today : d;
    if (date < from || date > to || Number(c.owing) < 0.5) continue;
    items.push({ id: `card:${c.id}`, date, kind: 'card', title: `${c.card} statement`, amount: -r2(c.owing), overdue: d < today, due: d, link: '/credit-cards' });
  }
  for (const c of contracts) {
    const d = toISODate(c.expected_payment_date);
    const left = Number(c.total_value) - Number(c.received_amount || 0);
    if (d < from || d > to || left < 0.5) continue;
    items.push({ id: `contract:${c.id}`, date: d, kind: 'contract', title: `${c.commodity}${c.counterparty ? ` — ${c.counterparty}` : ''} payment expected`, amount: r2(left), link: '/contracts' });
  }
  items.push(...await incomingItems(from, to, today));
  for (const l of loans) {
    const d = toISODate(l.covenant_date);
    if (d < from || d > to) continue;
    items.push({ id: `covenant:${l.id}`, date: d, kind: 'program', title: `Loan covenant / review — ${l.name}`, notes: l.covenant_notes || null, link: '/loans' });
  }
  await applyDone(items);
  items.push(...headsUp(items, from, to, today));
  return items.sort((a, b) => a.date.localeCompare(b.date) || String(a.kind).localeCompare(String(b.kind)) || a.title.localeCompare(b.title));
}

/**
 * Rebates (claim deadlines while still earning, cheques expected), gift cards about to expire with money on
 * them, and invoices the farm sent, on their due dates — on the calendar and pushed to Sentinel.
 */
export async function incomingItems(from, to, today = todayISO()) {
  const items = [];
  // Rebates (Jake, Oct 29): the claim deadline while it's still being earned, and the cheque's expected date.
  const { rows: rbs } = await pool.query(`SELECT id, program, status, claim_by, expected_date, amount, qualifying_spend, rate_pct FROM rebates WHERE status IN ('earning', 'claimed', 'approved')`).catch(() => ({ rows: [] }));
  for (const r of rbs) {
    const amt = r.amount != null ? Number(r.amount) : r.qualifying_spend != null && r.rate_pct != null ? Number(r.qualifying_spend) * Number(r.rate_pct) / 100 : 0;
    if (r.status === 'earning' && r.claim_by) {
      const d = toISODate(r.claim_by);
      if (d >= from && d <= to) items.push({ id: `rebate-claim:${r.id}`, date: d, kind: 'program', title: `Claim deadline — ${r.program}`, amount: null, link: '/rewards' });
    }
    if (r.expected_date && amt > 0) {
      const d = toISODate(r.expected_date);
      const date = d < today ? today : d;
      if (date >= from && date <= to) items.push({ id: `rebate:${r.id}`, date, kind: 'contract', title: `Rebate expected — ${r.program}`, amount: Math.round(amt * 100) / 100, overdue: d < today, due: d, link: '/rewards' });
    }
  }
  // Gift cards about to expire with money still on them.
  const { rows: gcs } = await pool.query(
    `SELECT g.id, g.merchant, g.expires, g.value - COALESCE((SELECT SUM(amount) FROM gift_card_uses u WHERE u.card_id = g.id), 0) AS left
     FROM gift_cards g WHERE g.direction = 'received' AND g.status = 'active' AND g.expires IS NOT NULL`).catch(() => ({ rows: [] }));
  for (const g of gcs) {
    const d = toISODate(g.expires);
    if (Number(g.left) > 0.005 && d >= from && d <= to) items.push({ id: `giftcard:${g.id}`, date: d, kind: 'program', title: `${g.merchant} gift card expires (${Number(g.left).toFixed(2)} left)`, amount: null, link: '/rewards' });
  }
  // Invoices the farm sent, on their due date (Jake, Oct 26).
  const { rows: invoices } = await pool.query(`SELECT id, number, party_name, total, due_date FROM farm_documents WHERE kind = 'invoice' AND status = 'open' AND due_date IS NOT NULL`).catch(() => ({ rows: [] }));
  for (const v of invoices) {
    const d = toISODate(v.due_date);
    const date = d < today ? today : d;
    if (date < from || date > to) continue;
    items.push({ id: `invoice:${v.id}`, date, kind: 'contract', title: `${v.number} — ${v.party_name} owes`, amount: r2(Number(v.total)), overdue: d < today, due: d, link: '/invoices' });
  }
  return items;
}

// ---- Tasks ------------------------------------------------------------------
// Tax, GST, program, year-end and statement dates are things to do (Jake, Oct 31: "they are meant to show
// as tasks"): each can be ticked off here or in Sentinel (PATCH /api/sentinel/actions/tasks/:id), kept in
// calendar_done by the item's id. A GST return filed or an instalment paid is done on its own.
export const TASK_KINDS = new Set(['tax', 'gst', 'program', 'year_end', 'custom', 'statement']);
export const isTask = (i) => TASK_KINDS.has(i.kind) && !i.heads_up;

/** Marks each task done that's been ticked off; returns the same list. */
export async function applyDone(items, db = pool) {
  const ids = items.filter(isTask).map((i) => String(i.id));
  if (!ids.length) return items;
  const { rows } = await db.query('SELECT task_id, done_at FROM calendar_done WHERE task_id = ANY($1)', [ids]).catch(() => ({ rows: [] }));
  const done = new Map(rows.map((r) => [r.task_id, r.done_at]));
  for (const i of items) {
    if (!isTask(i)) continue;
    i.task = true;
    if (done.has(String(i.id))) { i.done = true; i.ticked = true; }
  }
  return items;
}

export async function setTaskDone(id, done, db = pool) {
  if (done) await db.query('INSERT INTO calendar_done (task_id) VALUES ($1) ON CONFLICT (task_id) DO NOTHING', [String(id)]);
  else await db.query('DELETE FROM calendar_done WHERE task_id = $1', [String(id)]);
}

// Reminders ahead of the dates that need something done (Jake, Oct 31: "GST returns, tax return and programs like
// AgriInvest reminded on the calendar and pushed to Sentinel"): a heads-up this many days before each.
export const LEAD_DAYS = { tax: 30, gst: 14, program: 14, year_end: 30, custom: 7 };
const leadFor = (i) => (String(i.id).startsWith('stmt-out:') ? 0 : LEAD_DAYS[i.kind] || 0);

/** A heads-up for each tax, GST, program and year-end date still to come, `LEAD_DAYS` before it. */
export function headsUp(items, from, to, today = todayISO()) {
  const out = [];
  for (const i of items) {
    const lead = leadFor(i);
    if (!lead || i.done || i.heads_up || !i.date || i.date < today) continue;
    const date = addDays(i.date, -lead);
    if (date < from || date > to || date < today) continue;
    out.push({
      id: `heads:${i.id}`, date, kind: i.kind, heads_up: true, due: i.date,
      title: `Coming up in ${lead} days: ${i.title}`,
      notes: [`Due ${i.date}.`, i.notes].filter(Boolean).join(' '), url: i.url || null, link: i.link || null, amount: null,
    });
  }
  return out;
}

// ---- Learning recurring payments from the ledger -----------------------------

const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const n = s.length; return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : null; };
const CYCLES = [
  { frequency: 'monthly', days: 30.4, min: 25, max: 36, need: 3, months: 1 },
  { frequency: 'quarterly', days: 91, min: 80, max: 102, need: 3, months: 3 },
  { frequency: 'annual', days: 365, min: 340, max: 390, need: 2, months: 12 },
];

/**
 * Payees paid on a steady cycle in the last two years that don't already
 * have a recurring bill: { key, payee_id, name, frequency, amount (typical),
 * low, high, next_date, day, count, last_date, category_id, owner }.
 * A cycle counts when most gaps between payments sit inside it and there
 * are enough payments to show it (3 monthly or quarterly, 2 yearly).
 */
export async function recurringSuggestions(today = todayISO()) {
  const { rows } = await pool.query(
    `SELECT t.id, t.date, t.amount, t.payee_id, p.name AS payee, t.category_id, t.segment, t.is_segment_split,
            t.segment_grain_pct, t.segment_livestock_pct, t.segment_jake_pct, t.segment_ashley_pct, t.ledger
     FROM transactions t JOIN payees p ON p.id = t.payee_id
     WHERE t.amount < 0 AND NOT t.is_transfer AND NOT t.is_debt_service
       AND NOT (t.account_id IS NOT NULL AND t.credit_card_id IS NOT NULL)
       AND t.date >= $1::date - 730
       AND NOT EXISTS (SELECT 1 FROM loan_payments x WHERE x.linked_transaction_id = t.id)
     ORDER BY t.payee_id, t.date`, [today]);
  const { rows: have } = await pool.query(`SELECT DISTINCT payee_id FROM bills WHERE frequency <> 'one_time' AND payee_id IS NOT NULL`);
  const { rows: dismissed } = await pool.query('SELECT payee_id FROM recurring_dismissals');
  const skip = new Set([...have.map((h) => h.payee_id), ...dismissed.map((d) => d.payee_id)]);
  const byPayee = new Map();
  for (const r of rows) {
    if (skip.has(r.payee_id)) continue;
    if (!byPayee.has(r.payee_id)) byPayee.set(r.payee_id, []);
    byPayee.get(r.payee_id).push(r);
  }
  const out = [];
  for (const [payeeId, txs] of byPayee) {
    // One payment a day per payee (a split purchase isn't two bills).
    const all = [...new Map(txs.map((t) => [toISODate(t.date), t])).values()];
    if (all.length < 2) continue;
    // The longest chain of payments a cycle apart, walking back from one of
    // the last few — so a one-off extra payment to the same vendor (a
    // deposit, a second bill) doesn't hide the regular one.
    let best = null;
    for (const cycle of CYCLES) {
      for (let s = all.length - 1; s >= Math.max(0, all.length - 4); s--) {
        const chain = [all[s]];
        for (let i = s - 1; i >= 0; i--) {
          const gap = dayNum(chain[0].date) - dayNum(all[i].date);
          if (gap < cycle.min) continue;
          if (gap > cycle.max) break;
          chain.unshift(all[i]);
        }
        if (chain.length >= cycle.need && (!best || chain.length > best.days.length)) best = { cycle, days: chain };
      }
    }
    if (!best) continue;
    const { cycle, days } = best;
    const last = toISODate(days[days.length - 1].date);
    // Stopped: no payment for well over a cycle — not recurring any more.
    if (dayNum(today) - dayNum(last) > cycle.days * 1.6) continue;
    const amounts = days.map((t) => -Number(t.amount));
    const typical = median(amounts.slice(-6));
    // Wildly different amounts each time (a store, not a bill): not a bill.
    const spread = (Math.max(...amounts) - Math.min(...amounts)) / Math.max(typical, 1);
    if (cycle.frequency === 'monthly' && spread > 1.5) continue;
    const day = Math.round(median(days.map((t) => Number(toISODate(t.date).slice(8, 10)))));
    let next = addMonths(last, cycle.months);
    while (next < today) next = addMonths(next, cycle.months);
    if (cycle.frequency !== 'annual') next = `${next.slice(0, 8)}${pad(Math.min(day, lastDay(Number(next.slice(0, 4)), Number(next.slice(5, 7)))))}`;
    const recent = days[days.length - 1];
    const cats = new Map();
    for (const t of days) if (t.category_id) cats.set(t.category_id, (cats.get(t.category_id) || 0) + 1);
    const category = [...cats].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
    out.push({
      key: `payee:${payeeId}`, payee_id: payeeId, name: recent.payee, frequency: cycle.frequency,
      amount: r2(typical), low: r2(Math.min(...amounts)), high: r2(Math.max(...amounts)),
      next_date: next, day, count: days.length, last_date: last, category_id: category,
      owner: {
        segment: recent.segment, is_segment_split: recent.is_segment_split, segment_grain_pct: recent.segment_grain_pct,
        segment_livestock_pct: recent.segment_livestock_pct, segment_jake_pct: recent.segment_jake_pct, segment_ashley_pct: recent.segment_ashley_pct,
      },
      ledger: recent.ledger,
    });
  }
  return out.sort((a, b) => a.next_date.localeCompare(b.next_date));
}
