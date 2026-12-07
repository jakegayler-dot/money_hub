// Grant Ashby's monthly credit scorecard (#372, Jake, Dec 7, in Grant's chat: "Yes set that up"). On the 2nd of each month from
// January 2, 2027, Money Hub writes down where his credit stands and keeps it (table credit_scorecards, one a month) on the Credit
// & lending tracker; Andrew posts each new one in Grant's chat (and so to Telegram). What it holds: the score by bureau with the
// date it was read, each card's balance, limit and utilization, what changed since last month's card and the likely reason, and the
// AAFC and tax payments made in the month just ended (Jake thinks paying them helps his score, so they're tracked beside it).
//
// Nothing is invented: a bureau with no new reading says so and gives the last one's date; a reason is only something on file
// (a card's utilization moving, a new inquiry or late payment); a score that moved with nothing on file to explain it says that.
// buildScorecard() and scorecardText() are pure (tested); makeScorecard() reads the database and keeps the result.
import { pool } from '../db.js';
import { addMonths, addDays } from './dates.js';
import { loadCredit, UTIL_FLAG } from './credit.js';

export const FIRST_MONTH = '2027-01'; // "starting January 2, 2027"
export const ON_DAY = 2;
const AAFC_RE = /\b(aafc|agriculture and agri-?food|agri-?food canada|advance payments? program|agristability|agriinvest|agri-?recovery|ccga|canadian canola growers)\b/i;
const TAX_RE = /\b(receiver general|canada revenue|revenue canada|cra|income tax(es)?|taxes|tax|gst|property tax(es)?)\b/i;

const round2 = (n) => Math.round(n * 100) / 100;
const $ = (n) => `$${Number(n).toLocaleString('en-CA', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const pct = (n) => `${Math.round(n)}%`;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export const monthName = (ym) => `${MONTHS[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`;

/** The month a scorecard made `today` covers (the one just ended), and whether one is due. */
export function scorecardDue(today) {
  const month = today.slice(0, 7);
  const covers = addMonths(`${month}-01`, -1).slice(0, 7);
  return { month, covers, due: month >= FIRST_MONTH && Number(today.slice(8, 10)) >= ON_DAY };
}

/** Is a ledger entry an AAFC or tax payment? 'aafc' | 'tax' | null, from its payee, description and category. */
export function paymentKind(t) {
  const words = [t.payee, t.description, t.category, t.loan].filter(Boolean).join(' · ');
  if (AAFC_RE.test(words)) return 'aafc';
  if (TAX_RE.test(words)) return 'tax';
  return null;
}

/**
 * The scorecard. `credit` is loadCredit()'s answer; `prev` the last scorecard kept (or null); `entries` the month's money-out
 * ledger entries ({date, amount, payee, description, category}).
 */
export function buildScorecard({ credit, prev, entries, month, covers, today }) {
  const prevScores = new Map((prev?.scores || []).map((s) => [s.bureau, s]));
  const prevCards = new Map((prev?.cards || []).map((c) => [c.id, c]));
  const since = prev?.made_on || null;

  const scores = credit.scores.map((s) => {
    const latest = s.latest;
    const was = prevScores.get(s.bureau);
    // New this month: read after the last scorecard (or, on the first, after the start of the month it covers).
    const isNew = !!latest && latest.read_on > (since || addDays(`${covers}-01`, -1));
    const before = was?.score != null ? { score: was.score, read_on: was.read_on } : (s.history[1] ? { score: s.history[1].score, read_on: s.history[1].read_on } : null);
    return {
      bureau: s.bureau, name: s.name, score: latest?.score ?? null, read_on: latest?.read_on ?? null, band: s.band,
      new_reading: isNew, before: isNew ? before : null, change: isNew && before ? latest.score - before.score : null,
    };
  });

  const cards = credit.cards.filter((c) => c.status === 'active').map((c) => {
    const was = prevCards.get(c.id);
    return {
      id: c.id, name: c.name, balance: c.balance, credit_limit: c.credit_limit, utilization_pct: c.utilization_pct, flagged: c.flagged,
      balance_from: c.balance_from, read_on: c.read_on,
      before: was ? { balance: was.balance, utilization_pct: was.utilization_pct } : null,
    };
  });
  const withLimit = cards.filter((c) => c.credit_limit && c.balance != null);
  const owed = withLimit.reduce((t, c) => t + Math.max(c.balance, 0), 0);
  const limits = withLimit.reduce((t, c) => t + c.credit_limit, 0);
  const total = limits ? { owed: round2(owed), limits: round2(limits), utilization_pct: round2((owed / limits) * 100) } : null;

  // What changed, and what on file could explain a score's move.
  const changes = [];
  const reasons = [];
  for (const s of scores) {
    if (s.change != null && s.change !== 0) changes.push(`${s.name} ${s.change > 0 ? 'up' : 'down'} ${Math.abs(s.change)}, ${s.before.score} to ${s.score} (read ${s.before.read_on} and ${s.read_on})`);
    else if (s.change === 0) changes.push(`${s.name} unchanged at ${s.score} (read ${s.read_on})`);
  }
  for (const c of cards) {
    if (!c.before || c.utilization_pct == null || c.before.utilization_pct == null) continue;
    const d = c.utilization_pct - c.before.utilization_pct;
    if (Math.abs(d) < 1) continue;
    changes.push(`${c.name} ${c.before.balance != null ? $(c.before.balance) : '?'} to ${$(c.balance)}, utilization ${pct(c.before.utilization_pct)} to ${pct(c.utilization_pct)}`);
    const crossed = (c.before.utilization_pct >= UTIL_FLAG) !== (c.utilization_pct >= UTIL_FLAG);
    if (crossed || Math.abs(d) >= 10) reasons.push(`${c.name}'s utilization ${d < 0 ? 'fell' : 'rose'} from ${pct(c.before.utilization_pct)} to ${pct(c.utilization_pct)}${crossed ? ` (${d < 0 ? 'under' : 'over'} the ${UTIL_FLAG}% line)` : ''}: utilization is one of the biggest parts of a score`);
  }
  const from = since || `${covers}-01`;
  const newMarks = (credit.lates?.reported || []).filter((m) => m.on_date > from || (!since && m.on_date >= from));
  for (const m of newMarks) {
    const what = `${m.label.toLowerCase()}${m.creditor ? ` (${m.creditor})` : ''} on ${m.on_date}`;
    changes.push(`New on his report: ${what}`);
    if (m.kind === 'inquiry') reasons.push(`a new hard inquiry${m.creditor ? ` from ${m.creditor}` : ''} on ${m.on_date}`);
    if (m.kind === 'late_payment' || m.kind === 'collection') reasons.push(`a ${m.label.toLowerCase()}${m.creditor ? ` with ${m.creditor}` : ''} on ${m.on_date}`);
  }
  const moved = scores.some((s) => s.change);
  if (moved && !reasons.length) reasons.push('Nothing on file in Money Hub explains it: the bureau\'s own report names the factors');

  const payments = entries.map((t) => ({ ...t, kind: paymentKind(t) })).filter((t) => t.kind && Number(t.amount) < 0)
    .map((t) => ({ date: t.date, kind: t.kind, payee: t.payee || t.description || t.category || null, amount: round2(-Number(t.amount)) }))
    .sort((a, b) => a.date.localeCompare(b.date));

  return {
    month, covers, made_on: today, first: !prev, previous: prev ? { month: prev.month, made_on: prev.made_on } : null,
    scores, cards, total, inquiries_12m: credit.lates?.inquiries ?? null, changes, reasons, payments,
  };
}

/** The scorecard in words, as Grant posts it. */
export function scorecardText(sc) {
  const L = [`**Credit scorecard, ${monthName(sc.month)}** (for ${monthName(sc.covers)})`, '', '**Scores**'];
  for (const s of sc.scores) {
    if (s.score == null) { L.push(`- ${s.name}: never read. Nothing to report until you pull it.`); continue; }
    L.push(s.new_reading
      ? `- ${s.name} ${s.score} (${s.band}), read ${s.read_on}${s.change != null ? `, ${s.change > 0 ? '+' : ''}${s.change} since ${s.before.read_on}` : ''}`
      : `- ${s.name}: no new reading this month. The last was ${s.score} (${s.band}) on ${s.read_on}.`);
  }
  L.push('', '**Cards**');
  if (!sc.cards.length) L.push('- No active cards on file.');
  for (const c of sc.cards) {
    const bal = c.balance == null ? 'balance unknown' : $(c.balance);
    const lim = c.credit_limit ? ` of ${$(c.credit_limit)}` : ' (no limit on file)';
    const u = c.utilization_pct != null ? `, ${pct(c.utilization_pct)}${c.flagged ? ` (over ${UTIL_FLAG}%)` : ''}` : '';
    const src = c.balance_from === 'reading' ? ` (read ${c.read_on})` : c.balance_from === 'money_hub' ? ' (Money Hub\'s ledger)' : '';
    L.push(`- ${c.name}: ${bal}${lim}${u}${src}`);
  }
  if (sc.total) L.push(`- All cards: ${$(sc.total.owed)} of ${$(sc.total.limits)}, ${pct(sc.total.utilization_pct)}`);
  if (sc.inquiries_12m != null) L.push(`- Hard inquiries on file in the last 12 months: ${sc.inquiries_12m}`);
  L.push('', '**What changed since last month**');
  if (sc.first) L.push('- This is the first scorecard: the comparison starts next month.');
  if (sc.changes.length) for (const c of sc.changes) L.push(`- ${c}`);
  else if (!sc.first) L.push('- Nothing on file changed.');
  if (sc.reasons.length) { L.push('', '**Likely reason**'); for (const r of sc.reasons) L.push(`- ${r}`); }
  L.push('', `**AAFC and tax payments in ${monthName(sc.covers)}**`);
  if (!sc.payments.length) L.push(`- None found in Money Hub for ${monthName(sc.covers)}.`);
  for (const p of sc.payments) L.push(`- ${p.date} ${p.payee || (p.kind === 'aafc' ? 'AAFC' : 'Tax')}: ${$(p.amount)}${p.kind === 'aafc' ? ' (AAFC)' : ' (tax)'}`);
  return L.join('\n');
}

/** The month's money out, from his own accounts and cards (Ashley's left out), with payee, category and loan. */
async function monthEntries(covers) {
  const start = `${covers}-01`;
  const end = addMonths(start, 1);
  const { rows } = await pool.query(
    `SELECT t.date::text AS date, t.amount::float AS amount, t.description, p.name AS payee, c.name AS category
     FROM transactions t
     LEFT JOIN payees p ON p.id = t.payee_id
     LEFT JOIN expense_categories c ON c.id = t.category_id
     WHERE t.date >= $1 AND t.date < $2 AND t.amount < 0 AND NOT COALESCE(t.is_transfer, false)
       AND t.segment IS DISTINCT FROM 'ashley'`, [start, end]);
  return rows.map((r) => ({ ...r, date: String(r.date).slice(0, 10) }));
}

export async function listScorecards(limit = 24) {
  const { rows } = await pool.query('SELECT id, month, made_on::text AS made_on, card FROM credit_scorecards ORDER BY month DESC LIMIT $1', [limit]);
  return rows.map((r) => ({ id: r.id, ...r.card, month: r.month, made_on: String(r.made_on).slice(0, 10), text: scorecardText(r.card) }));
}

/**
 * Make this month's scorecard if it's due and not made yet (or `force` it for a month, e.g. to redo one). Returns the scorecard
 * made, or null.
 */
export const reginaToday = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Regina' });

export async function makeScorecard({ today = reginaToday(), force = false } = {}) {
  const { month, covers, due } = scorecardDue(today);
  if (!due && !force) return null;
  const { rows: have } = await pool.query('SELECT 1 FROM credit_scorecards WHERE month = $1', [month]);
  if (have.length && !force) return null;
  const { rows: prevRows } = await pool.query('SELECT month, made_on::text AS made_on, card FROM credit_scorecards WHERE month < $1 ORDER BY month DESC LIMIT 1', [month]);
  const prev = prevRows[0] ? { ...prevRows[0].card, month: prevRows[0].month, made_on: String(prevRows[0].made_on).slice(0, 10) } : null;
  const [credit, entries] = await Promise.all([loadCredit({ today }), monthEntries(covers)]);
  const sc = buildScorecard({ credit, prev, entries, month, covers, today });
  await pool.query(
    `INSERT INTO credit_scorecards (month, made_on, card) VALUES ($1, $2, $3)
     ON CONFLICT (month) DO UPDATE SET made_on = EXCLUDED.made_on, card = EXCLUDED.card`, [month, today, JSON.stringify(sc)]);
  return { ...sc, text: scorecardText(sc) };
}
