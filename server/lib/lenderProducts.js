// Lender products (Jake, Dec 7, #368 and #370, asked in Grant Ashby's chat): the loans a lender offers, each with its terms as the
// lender words them, and where Jake stands for each, from his own answers and Money Hub's figures only. A term the lender doesn't
// state is null and shows as "not stated"; a condition nobody has answered is "not assessed". Grant keeps the list current through
// /api/credit/products; Jake (or Grant on his word) answers the eligibility questions through /api/credit/eligibility.
import { pool } from '../db.js';

export const CATEGORIES = {
  operating: 'Operating and revolving credit',
  livestock: 'Livestock',
  equipment: 'Equipment',
  beginning: 'Beginning farmers and transfers',
  land: 'Land and buildings',
  flexible: 'Flexible repayment',
  rate: 'Rate options',
  other: 'Other',
};
export const TERMS = ['purpose', 'who_qualifies', 'max_amount', 'down_payment', 'term', 'repayment', 'rate', 'fees', 'prepayment', 'notes'];

// What Money Hub can check against his own answers. Each answer is true, false or null (not answered: never guessed, his age least).
export const QUESTIONS = {
  under_40: { label: 'Under 40', no: 'Not under 40' },
  business_plan: { label: 'Has a written business plan', no: 'No business plan yet' },
  financial_statements_3y: { label: 'Three years of financial statements ready', no: 'Three years of financial statements not ready' },
  photo_id: { label: 'Photo ID ready', no: 'No photo ID ready' },
};
// What FCC asks of every borrower (its application pages): the papers, and what it judges. No published minimum score.
export const FCC_ASKS = ['financial_statements_3y', 'business_plan', 'photo_id'];

const bad = (msg) => Object.assign(new Error(msg), { status: 400 });
const text = (v, max = 600) => (v == null || String(v).trim() === '' ? null : String(v).trim().slice(0, max));

/** A product as it may be saved: name and lender required, terms as text, requires only known questions. */
export function productFields(b, cur = {}) {
  const m = { ...cur, ...Object.fromEntries(Object.entries(b || {}).filter(([, v]) => v !== undefined)) };
  const out = { lender: text(m.lender, 120), name: text(m.name, 200) };
  if (!out.lender) throw bad('lender is required');
  if (!out.name) throw bad('name is required');
  out.category = CATEGORIES[m.category] ? m.category : 'other';
  out.sort = Number.isFinite(Number(m.sort)) ? Math.round(Number(m.sort)) : 0;
  for (const k of TERMS) out[k] = text(m[k]);
  const req = Array.isArray(m.requires) ? m.requires : typeof m.requires === 'string' ? (() => { try { return JSON.parse(m.requires); } catch { return []; } })() : [];
  const unknown = req.filter((r) => !QUESTIONS[r]);
  if (unknown.length) throw bad(`requires may only name ${Object.keys(QUESTIONS).join(', ')} (got ${unknown.join(', ')})`);
  out.requires = [...new Set(req)];
  out.for_farmers = m.for_farmers !== false && m.for_farmers !== 'false';
  out.source_url = text(m.source_url, 500);
  if (out.source_url && !/^https:\/\//i.test(out.source_url)) throw bad('source_url must be an https address');
  const checked = m.checked_on == null || m.checked_on === '' ? null : String(m.checked_on).slice(0, 10);
  if (checked && (!/^\d{4}-\d{2}-\d{2}$/.test(checked) || Number.isNaN(Date.parse(checked)))) throw bad('checked_on must be YYYY-MM-DD');
  out.checked_on = checked;
  out.confirmed = m.confirmed === true || m.confirmed === 'true';
  return out;
}

/** His answers, cleaned: each known question true, false or null. */
export function eligibilityFields(b, cur = {}) {
  const out = {};
  for (const k of Object.keys(QUESTIONS)) {
    const v = b && b[k] !== undefined ? b[k] : cur[k];
    out[k] = v === true || v === 'true' ? true : v === false || v === 'false' ? false : null;
  }
  return out;
}

/**
 * Where he stands for one product: 'not_for_farmers' | 'no' | 'not_assessed' | 'meets', with the reasons. Only the conditions the
 * product names are checked; the lender's own judgement (repayment, credit history, collateral) is never called a pass here.
 */
export function fitFor(p, answers) {
  if (p.for_farmers === false) return { status: 'not_for_farmers', label: 'Not for farmers', reasons: [] };
  const req = p.requires || [];
  const no = req.filter((r) => answers[r] === false).map((r) => QUESTIONS[r].no);
  if (no.length) return { status: 'no', label: "Doesn't qualify", reasons: no };
  const open = req.filter((r) => answers[r] == null).map((r) => `${QUESTIONS[r].label}: not answered`);
  if (!req.length) return { status: 'not_assessed', label: 'Not assessed', reasons: ['No stated condition Money Hub can check; the lender judges repayment, credit history and collateral'] };
  if (open.length) return { status: 'not_assessed', label: 'Not assessed', reasons: open };
  return { status: 'meets', label: 'Meets the stated conditions', reasons: req.map((r) => QUESTIONS[r].label).concat('Approval is still the lender\'s judgement') };
}

/** What a lender judges, from the credit page's own checks (repayment capacity, credit history), and the papers asked for. */
export function standingFor(checks, answers) {
  const by = Object.fromEntries((checks || []).map((c) => [c.key, c]));
  const pick = (k, label) => (by[k] ? { label, status: by[k].status, value: by[k].value ?? null, detail: by[k].detail } : { label, status: 'unknown', value: null, detail: 'Not worked out.' });
  return {
    judged: [
      pick('coverage', 'Repayment capacity (debt coverage)'),
      pick('score', 'Credit score'),
      pick('lates', 'Late payments'),
      pick('utilization', 'Card utilization'),
      { label: 'Collateral', status: 'unknown', value: null, detail: 'Not assessed: depends on what the loan is for and what he pledges.' },
    ],
    papers: FCC_ASKS.map((k) => ({ key: k, label: QUESTIONS[k].label, answer: answers[k] })),
    note: 'FCC publishes no minimum credit score.',
  };
}

/** The page's section: products grouped by category with each one's fit; his answers; the standing a lender would judge. */
export function lenderView(products, answers, checks) {
  const groups = [];
  for (const [key, label] of Object.entries(CATEGORIES)) {
    const own = products.filter((p) => (CATEGORIES[p.category] ? p.category : 'other') === key)
      .sort((a, b) => (a.sort - b.sort) || a.name.localeCompare(b.name))
      .map((p) => ({
        id: p.id, lender: p.lender, name: p.name, category: key,
        terms: Object.fromEntries(TERMS.map((k) => [k, p[k] ?? null])),
        requires: p.requires || [], for_farmers: p.for_farmers !== false,
        source_url: p.source_url || null, checked_on: p.checked_on ? String(p.checked_on).slice(0, 10) : null, confirmed: !!p.confirmed,
        fit: fitFor(p, answers),
      }));
    if (own.length) groups.push({ key, label, products: own });
  }
  return { groups, count: products.length, eligibility: answers, questions: QUESTIONS, standing: standingFor(checks, answers) };
}

export async function loadLender(checks, db = pool) {
  const [{ rows: products }, { rows: s }] = await Promise.all([
    db.query('SELECT * FROM lender_products'),
    db.query(`SELECT value FROM settings WHERE key = 'lender_eligibility'`),
  ]);
  return lenderView(products, eligibilityFields({}, s[0]?.value || {}), checks);
}
