// Credit and lending standing (Jake, Dec 6, #359, asked in Grant Ashby's chat: "a credit lending worthiness tracker"): what a
// lender would see when he asks for money. His scores by bureau (TransUnion, Equifax) with the date each was read; each card's
// balance, limit, utilization (flagged at 30%), minimum and due date; his loans and when each term matures; the late payments on
// file; and the farm's debt coverage. Every figure is something he entered or Money Hub already holds: a figure nobody has
// entered is said to be missing, never filled in.
//
// buildCredit() is pure (tested); loadCredit() reads the database and calls it.
import { pool } from '../db.js';
import { todayISO, toISODate, addMonths } from './dates.js';
import { cardBalances } from './cardLedger.js';
import { loadBalanceSheet } from './balanceSheet.js';
import { termDebtCoverage } from './calculations.js';
import { loadLender } from './lenderProducts.js';

export const BUREAUS = { transunion: 'TransUnion', equifax: 'Equifax' };
export const MARK_KINDS = { late_payment: 'Late payment', collection: 'Collection', inquiry: 'Hard inquiry', other: 'Other' };
// Equifax Canada's published score ranges (300-900), which TransUnion Canada's apps use too.
export const BANDS = [
  { min: 760, name: 'Excellent' }, { min: 725, name: 'Very good' }, { min: 660, name: 'Good' },
  { min: 560, name: 'Fair' }, { min: 300, name: 'Poor' },
];
export const UTIL_FLAG = 30;       // % of a limit: at or above it a card is flagged (Jake's line, and the lenders' usual one)
const LOOKBACK_MONTHS = 24;        // late payments older than this aren't counted in the summary
const REPORTABLE_DAYS = 30;        // a payment 30+ days past due is what reaches a bureau

const round2 = (n) => Math.round(n * 100) / 100;
const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const day = (v) => (v == null ? null : toISODate(v));
const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
export const bandOf = (score) => (score == null ? null : (BANDS.find((b) => score >= b.min) || BANDS[BANDS.length - 1]).name);
const notHis = (segment) => segment === 'ashley'; // Ashley's cards and loans are on her credit file, not his

/** Scores by bureau: latest, the one before, the change, and every reading (newest first). */
export function scoreView(scores) {
  return Object.entries(BUREAUS).map(([key, name]) => {
    const own = scores.filter((s) => s.bureau === key)
      .map((s) => ({ id: s.id, score: Number(s.score), read_on: day(s.read_on), source: s.source || null, notes: s.notes || null }))
      .sort((a, b) => b.read_on.localeCompare(a.read_on) || b.id - a.id);
    const latest = own[0] || null;
    const prev = own[1] || null;
    const first = own[own.length - 1] || null;
    return {
      bureau: key, name, latest, band: latest ? bandOf(latest.score) : null,
      change: latest && prev ? latest.score - prev.score : null, since: prev ? prev.read_on : null,
      change_all: latest && first && first !== latest ? latest.score - first.score : null, first_read_on: first && first !== latest ? first.read_on : null,
      history: own,
    };
  });
}

/**
 * Each of his cards: the latest reading he entered (else Money Hub's own balance and statement), its utilization and flag, the
 * next payment, and its reading history. `ledger` is Map card id -> { outstanding } from cardBalances.
 */
export function cardView(cards, readings, statements, ledger, today) {
  return cards.filter((c) => !notHis(c.segment)).map((c) => {
    const own = readings.filter((r) => r.credit_card_id === c.id)
      .map((r) => ({
        id: r.id, read_on: day(r.read_on), balance: num(r.balance), credit_limit: num(r.credit_limit), minimum_payment: num(r.minimum_payment),
        due_date: day(r.due_date), due_confirmed: !!r.due_confirmed, source: r.source || null, notes: r.notes || null,
      }))
      .sort((a, b) => b.read_on.localeCompare(a.read_on) || b.id - a.id);
    for (const r of own) {
      const lim = r.credit_limit ?? num(c.credit_limit);
      r.utilization_pct = lim ? round2((r.balance / lim) * 100) : null;
    }
    const latest = own[0] || null;
    const cycle = (s) => day(s.statement_date || s.due_date);
    const st = statements.filter((s) => s.credit_card_id === c.id).sort((a, b) => cycle(b).localeCompare(cycle(a)) || b.id - a.id)[0] || null;
    const ledgerBal = ledger.get(c.id)?.outstanding ?? null;
    const balance = latest ? latest.balance : ledgerBal;
    const limit = (latest && latest.credit_limit != null) ? latest.credit_limit : num(c.credit_limit);
    const util = limit && balance != null ? round2((Math.max(balance, 0) / limit) * 100) : null;
    // The next payment: a statement still open beats a reading's date (a statement is confirmed); else the reading's.
    const stOpen = st && !st.paid ? st : null;
    let due = null;
    if (stOpen && (!latest?.due_date || day(stOpen.due_date) >= latest.due_date)) {
      due = { date: day(stOpen.due_date), minimum: num(stOpen.minimum_payment), confirmed: true, from: 'statement' };
    } else if (latest?.due_date) {
      due = { date: latest.due_date, minimum: latest.minimum_payment, confirmed: latest.due_confirmed, from: 'reading' };
    }
    if (due) due.days = daysBetween(today, due.date);
    return {
      id: c.id, name: c.name, issuer: c.issuer || null, status: c.status, apr: num(c.apr_purchase),
      balance, credit_limit: limit, utilization_pct: util, flagged: util != null && util >= UTIL_FLAG,
      to_reach_flag: util != null && util >= UTIL_FLAG ? round2(Math.max(0, balance - (UTIL_FLAG / 100) * limit) + 0.01) : 0,
      balance_from: latest ? 'reading' : (ledgerBal != null ? 'money_hub' : null), read_on: latest?.read_on || null,
      money_hub_balance: ledgerBal != null ? round2(ledgerBal) : null,
      due, history: own,
    };
  }).filter((c) => c.status === 'active' || c.history.length);
}

/**
 * Late payments: what he entered from his credit report, and what Money Hub's own records show (a card statement whose minimum
 * wasn't paid by its due date; a loan payment paid after its due date). An unpaid loan payment past due is listed apart: Money Hub
 * often just hasn't been told it was paid, so it isn't counted as late.
 */
export function lateView({ marks, cardStatements, loanPayments, today }) {
  const from = addMonths(today, -LOOKBACK_MONTHS);
  const reported = marks.map((m) => ({
    id: m.id, kind: m.kind, label: MARK_KINDS[m.kind] || m.kind, bureau: m.bureau || null, creditor: m.creditor || null,
    on_date: day(m.on_date), days_late: num(m.days_late), notes: m.notes || null,
  })).sort((a, b) => b.on_date.localeCompare(a.on_date) || b.id - a.id);
  const records = [];
  for (const s of cardStatements) {
    const due = day(s.due_date);
    if (due < from || due >= today) continue;
    const needed = num(s.minimum_payment) ?? (num(s.statement_balance) > 0 ? 0.01 : 0);
    if (!(needed > 0)) continue;
    const byDue = Number(s.paid_by_due || 0);
    if (byDue + 0.005 >= needed) continue;
    const metOn = s.minimum_met_on ? day(s.minimum_met_on) : null;
    const days = daysBetween(due, metOn || today);
    records.push({ what: 'card', name: s.card, due_date: due, paid_on: metOn, days_late: days, open: !metOn, reportable: days >= REPORTABLE_DAYS });
  }
  const unrecorded = [];
  for (const p of loanPayments) {
    const due = day(p.due_date);
    if (due < from || due >= today) continue;
    if (p.paid && p.paid_date) {
      const days = daysBetween(due, day(p.paid_date));
      if (days > 0) records.push({ what: 'loan', name: p.loan, due_date: due, paid_on: day(p.paid_date), days_late: days, open: false, reportable: days >= REPORTABLE_DAYS });
    } else if (!p.paid) unrecorded.push({ name: p.loan, due_date: due });
  }
  records.sort((a, b) => b.due_date.localeCompare(a.due_date));
  const reportedLates = reported.filter((m) => m.kind === 'late_payment' || m.kind === 'collection');
  return {
    since: from, reported, records, loan_payments_not_recorded: unrecorded,
    on_report: reportedLates.length,
    reportable_in_records: records.filter((r) => r.reportable).length,
    minor_in_records: records.filter((r) => !r.reportable).length,
    inquiries: reported.filter((m) => m.kind === 'inquiry' && m.on_date >= addMonths(today, -12)).length,
  };
}

/** The checks a lender makes, each good | watch | problem | unknown, with the figure behind it. */
export function readiness({ scores, cards, loans, lates, coverage }) {
  const out = [];
  // Utilization: all his cards together, and any one card at or over 30%.
  const withLimit = cards.filter((c) => c.status === 'active' && c.credit_limit && c.balance != null);
  const owed = withLimit.reduce((t, c) => t + Math.max(c.balance, 0), 0);
  const limits = withLimit.reduce((t, c) => t + c.credit_limit, 0);
  const total = limits ? round2((owed / limits) * 100) : null;
  const hot = cards.filter((c) => c.flagged).sort((a, b) => b.utilization_pct - a.utilization_pct);
  out.push({
    key: 'utilization', label: 'Card utilization',
    status: total == null ? 'unknown' : total >= UTIL_FLAG ? 'problem' : hot.length ? 'watch' : 'good',
    value: total == null ? null : `${Math.round(total)}%`,
    detail: total == null ? 'No card with a limit and a balance on file.'
      : `${Math.round(owed).toLocaleString('en-CA')} owed of ${Math.round(limits).toLocaleString('en-CA')} in limits${hot.length ? `; over ${UTIL_FLAG}%: ${hot.map((c) => `${c.name} ${Math.round(c.utilization_pct)}%`).join(', ')}` : ''}`,
  });
  // Scores: the latest from each bureau; a bureau never read is said.
  const read = scores.filter((s) => s.latest);
  const missing = scores.filter((s) => !s.latest).map((s) => s.name);
  const low = read.length ? Math.min(...read.map((s) => s.latest.score)) : null;
  out.push({
    key: 'score', label: 'Credit score',
    status: !read.length ? 'unknown' : low >= 725 ? 'good' : low >= 660 ? 'watch' : 'problem',
    value: read.map((s) => `${s.name} ${s.latest.score}`).join(' · ') || null,
    detail: [read.map((s) => `${s.name}: ${s.band}, read ${s.latest.read_on}`).join('; '), missing.length ? `${missing.join(' and ')} not read yet` : null].filter(Boolean).join('. '),
  });
  // Trend: each bureau's change since its reading before.
  const moved = read.filter((s) => s.change != null);
  out.push({
    key: 'trend', label: 'Score trend',
    status: !moved.length ? 'unknown' : moved.some((s) => s.change < 0) ? 'watch' : 'good',
    value: moved.map((s) => `${s.name} ${s.change > 0 ? '+' : ''}${s.change}`).join(' · ') || null,
    detail: moved.length ? moved.map((s) => `${s.name} ${s.change > 0 ? 'up' : s.change < 0 ? 'down' : 'unchanged'} ${Math.abs(s.change)} since ${s.since}`).join('; ')
      : 'A trend needs two readings from the same bureau.',
  });
  // Late payments: what's on his report, then Money Hub's own records.
  out.push({
    key: 'lates', label: 'Late payments on file',
    status: lates.on_report || lates.reportable_in_records ? 'problem' : lates.minor_in_records ? 'watch' : 'good',
    value: String(lates.on_report + lates.reportable_in_records),
    detail: [`On his credit report (entered): ${lates.on_report}`,
      `Money Hub's records since ${lates.since}: ${lates.reportable_in_records} 30+ days late, ${lates.minor_in_records} paid late by under 30 days`,
      lates.loan_payments_not_recorded.length ? `${lates.loan_payments_not_recorded.length} loan payment(s) past due not recorded as paid (not counted)` : null].filter(Boolean).join('. '),
  });
  // Debt coverage: the farm's projected term debt coverage, the lender's own test.
  const p = coverage?.projected;
  out.push({
    key: 'coverage', label: 'Debt coverage (next 12 months)',
    status: !p || p.ratio == null ? 'unknown' : p.passes ? 'good' : 'problem',
    value: p && p.ratio != null ? `${p.ratio.toFixed(2)}x` : null,
    detail: !p ? 'Debt coverage could not be worked out.' : p.ratio == null ? 'No term debt scheduled in the next 12 months.'
      : `Lenders want ${coverage.threshold}x or more; trailing 12 months ${coverage.historical?.ratio != null ? `${coverage.historical.ratio.toFixed(2)}x` : 'n/a'}`,
  });
  // Terms maturing in the next year: a renewal a lender will look at.
  const soon = loans.filter((l) => l.matures_on && l.months_to_maturity != null && l.months_to_maturity <= 12 && l.outstanding > 0);
  const debt = loans.reduce((t, l) => t + l.outstanding, 0);
  out.push({
    key: 'loans', label: 'Loans',
    status: !loans.length ? 'unknown' : soon.length ? 'watch' : 'good',
    value: loans.length ? Math.round(debt).toLocaleString('en-CA') : null,
    detail: loans.length ? `${loans.length} loan${loans.length === 1 ? '' : 's'} owing${soon.length ? `; maturing within a year: ${soon.map((l) => `${l.name} ${l.matures_on}`).join(', ')}` : ''}` : 'No loans on file.',
  });
  // Due dates read off a statement, not taken on word.
  const unconfirmed = cards.filter((c) => c.due && !c.due.confirmed && c.due.days >= 0);
  if (unconfirmed.length) {
    out.push({ key: 'due', label: 'Due dates to confirm', status: 'watch', value: String(unconfirmed.length),
      detail: unconfirmed.map((c) => `${c.name} ${c.due.date} (not yet from a statement)`).join('; ') });
  }
  const verdict = out.some((c) => c.status === 'problem') ? 'problem' : out.some((c) => c.status === 'watch') ? 'watch' : out.every((c) => c.status === 'unknown') ? 'unknown' : 'good';
  return { verdict, checks: out };
}

/** Loans of his with their balance, rate and maturity. */
export function loanView(loans, lastPaymentBy, today) {
  return loans.filter((l) => !notHis(l.segment) && l.outstanding > 0.005).map((l) => {
    const matures = day(l.matures_on) || null;
    const schedEnd = lastPaymentBy.get(l.id) || null;
    return {
      id: l.id, name: l.name || l.lender, lender: l.lender, purpose: l.purpose, rate_pct: num(l.interest_rate_pct), rate_type: l.rate_type,
      outstanding: round2(l.outstanding), matures_on: matures, schedule_ends: schedEnd ? day(schedEnd) : null,
      months_to_maturity: matures ? Math.round(daysBetween(today, matures) / 30.44) : null,
    };
  }).sort((a, b) => b.outstanding - a.outstanding);
}

/**
 * Each card's next statement close (#372, Jake, Dec 7: warn him a few days before each Capital One statement closes so the
 * balance reports under 30%). The close is the day the balance is reported to the bureaus, taken from the statements in Money
 * Hub: the latest statement's date carried forward a month at a time (from that anchor, so a 31st doesn't drift). A card with no
 * statement date on file has none (said, not guessed). `cards` is cardView's output.
 */
export function closeView(cards, statements, today) {
  return cards.filter((c) => c.status === 'active').map((c) => {
    const dates = statements.filter((s) => s.credit_card_id === c.id && s.statement_date).map((s) => day(s.statement_date)).sort();
    const last = dates[dates.length - 1] || null;
    if (!last) return { id: c.id, name: c.name, closes_on: null, from_statement: null };
    let next = last;
    for (let k = 1; next < today && k < 240; k++) next = addMonths(last, k);
    const limit = c.credit_limit;
    return {
      id: c.id, name: c.name, closes_on: next, days: daysBetween(today, next), from_statement: last,
      balance: c.balance, credit_limit: limit, utilization_pct: c.utilization_pct, balance_from: c.balance_from, read_on: c.read_on,
      line: limit ? round2((UTIL_FLAG / 100) * limit) : null, flagged: c.flagged, to_get_under: c.to_reach_flag,
    };
  });
}

export function buildCredit({ scores, cards, readings, statements, ledger, marks, cardStatements, loans, loanPayments, lastPaymentBy, coverage, today }) {
  const s = scoreView(scores);
  const c = cardView(cards, readings, statements, ledger, today);
  const l = loanView(loans, lastPaymentBy, today);
  const lates = lateView({ marks, cardStatements, loanPayments, today });
  const r = readiness({ scores: s, cards: c, loans: l, lates, coverage });
  return {
    as_of: today, ...r, scores: s, cards: c, loans: l, lates, closes: closeView(c, statements, today),
    coverage: coverage ? {
      threshold: coverage.threshold,
      projected: coverage.projected ? { ratio: coverage.projected.ratio, passes: coverage.projected.passes } : null,
      historical: coverage.historical ? { ratio: coverage.historical.ratio, passes: coverage.historical.passes } : null,
    } : null,
  };
}

export async function loadCredit({ today = todayISO() } = {}) {
  const from = addMonths(today, -LOOKBACK_MONTHS);
  const [{ rows: scores }, { rows: cards }, { rows: readings }, { rows: statements }, { rows: marks }, { rows: cardStatements },
    { rows: loanPayments }, { rows: ends }, sheet, coverage] = await Promise.all([
    pool.query('SELECT * FROM credit_scores'),
    pool.query('SELECT * FROM credit_cards'),
    pool.query('SELECT * FROM credit_card_readings'),
    pool.query('SELECT id, credit_card_id, statement_date, due_date, statement_balance, minimum_payment, paid FROM credit_card_statements'),
    pool.query('SELECT * FROM credit_report_marks'),
    // Each card statement due in the window: what was paid toward it by its due date, and the day its minimum was met.
    pool.query(
      `SELECT s.id, s.due_date, s.minimum_payment, s.statement_balance, c.name AS card, c.segment,
              (SELECT COALESCE(SUM(-t.amount), 0) FROM transactions t
                 WHERE t.credit_card_statement_id = s.id AND t.account_id IS NOT NULL AND t.date <= s.due_date)
                + CASE WHEN s.outside_paid_date <= s.due_date THEN COALESCE(s.outside_paid_amount, 0) ELSE 0 END AS paid_by_due,
              -- A payment made outside the ledger (#369) runs with the ledger's, on its own date.
              (SELECT MIN(x.date) FROM (SELECT p.date, SUM(p.amt) OVER (ORDER BY p.date, p.ord) AS run FROM (
                   SELECT t.date, -t.amount AS amt, t.id AS ord FROM transactions t
                     WHERE t.credit_card_statement_id = s.id AND t.account_id IS NOT NULL
                   UNION ALL
                   SELECT s.outside_paid_date, s.outside_paid_amount, 0
                     WHERE s.outside_paid_amount > 0 AND s.outside_paid_date IS NOT NULL) p) x
                 WHERE x.run + 0.005 >= COALESCE(s.minimum_payment, 0.01)) AS minimum_met_on
       FROM credit_card_statements s JOIN credit_cards c ON c.id = s.credit_card_id
       WHERE s.due_date >= $1 AND s.due_date < $2`, [from, today]),
    pool.query(
      `SELECT lp.due_date, lp.paid, lp.paid_date, COALESCE(NULLIF(l.name, ''), l.lender) AS loan, l.segment
       FROM loan_payments lp JOIN loans l ON l.id = lp.loan_id
       WHERE NOT lp.is_adjustment AND lp.due_date >= $1 AND lp.due_date < $2`, [from, today]),
    pool.query('SELECT loan_id, MAX(due_date) AS last FROM loan_payments WHERE NOT is_adjustment GROUP BY loan_id'),
    loadBalanceSheet(),
    termDebtCoverage().catch(() => null),
  ]);
  const ledger = await cardBalances(pool, cards);
  const built = buildCredit({
    scores, cards, readings, statements, ledger, marks,
    cardStatements: cardStatements.filter((s) => !notHis(s.segment)),
    loans: sheet.loans, loanPayments: loanPayments.filter((p) => !notHis(p.segment)),
    lastPaymentBy: new Map(ends.map((e) => [e.loan_id, e.last])), coverage, today,
  });
  // Lender products and where he stands for each (#368, #370).
  built.lender = await loadLender(built.checks);
  return built;
}

// ---- Entries --------------------------------------------------------------
const bad = (msg) => Object.assign(new Error(msg), { status: 400 });
const isDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v));

export function scoreFields(b, cur = {}) {
  const m = { ...cur, ...Object.fromEntries(Object.entries(b || {}).filter(([, v]) => v !== undefined)) };
  const bureau = String(m.bureau || '').toLowerCase().replace(/\s+/g, '');
  if (!BUREAUS[bureau]) throw bad('bureau must be transunion or equifax');
  const score = Number(m.score);
  if (!Number.isInteger(score) || score < 300 || score > 900) throw bad('score must be a whole number from 300 to 900');
  const readOn = day(m.read_on);
  if (!isDate(readOn)) throw bad('read_on (the date the score was read) is required, YYYY-MM-DD');
  return { bureau, score, read_on: readOn, source: m.source || null, notes: m.notes || null };
}

export function readingFields(b, cur = {}) {
  const m = { ...cur, ...Object.fromEntries(Object.entries(b || {}).filter(([, v]) => v !== undefined)) };
  const card = Number(m.credit_card_id);
  if (!Number.isInteger(card) || card <= 0) throw bad('credit_card_id is required');
  const readOn = day(m.read_on);
  if (!isDate(readOn)) throw bad('read_on is required, YYYY-MM-DD');
  const balance = num(m.balance);
  if (balance == null) throw bad('balance is required');
  const limit = num(m.credit_limit);
  if (limit != null && limit <= 0) throw bad('credit_limit must be more than 0');
  const due = m.due_date ? day(m.due_date) : null;
  if (due && !isDate(due)) throw bad('due_date must be YYYY-MM-DD');
  return { credit_card_id: card, read_on: readOn, balance, credit_limit: limit, minimum_payment: num(m.minimum_payment), due_date: due,
    due_confirmed: m.due_confirmed === true || m.due_confirmed === 'true', source: m.source || null, notes: m.notes || null };
}

export function markFields(b, cur = {}) {
  const m = { ...cur, ...Object.fromEntries(Object.entries(b || {}).filter(([, v]) => v !== undefined)) };
  if (!MARK_KINDS[m.kind]) throw bad(`kind must be one of ${Object.keys(MARK_KINDS).join(', ')}`);
  const bureau = m.bureau ? String(m.bureau).toLowerCase() : null;
  if (bureau && !BUREAUS[bureau]) throw bad('bureau must be transunion or equifax');
  const on = day(m.on_date);
  if (!isDate(on)) throw bad('on_date is required, YYYY-MM-DD');
  const daysLate = num(m.days_late);
  return { kind: m.kind, bureau, creditor: m.creditor || null, on_date: on, days_late: daysLate == null ? null : Math.round(daysLate), notes: m.notes || null };
}
