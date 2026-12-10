// Credit & lending (#359, lib/credit.js): the page's read, and his entries (scores, card readings, credit report marks).
import { Router } from 'express';
import { pool } from '../db.js';
import { ah } from '../lib/asyncHandler.js';
import { loadCredit, scoreFields, readingFields, markFields } from '../lib/credit.js';
import { productFields, eligibilityFields, TERMS } from '../lib/lenderProducts.js';
import { listScorecards, makeScorecard } from '../lib/creditScorecard.js';

const router = Router();

const guard = (fn) => ah(async (req, res) => {
  try {
    await fn(req, res);
  } catch (e) {
    if (e.status) return res.status(e.status).json({ error: e.message });
    if (e.code === '23505') return res.status(400).json({ error: 'There is already a reading from that bureau on that date: change that one instead.' });
    if (e.code === '23503') return res.status(400).json({ error: 'No such card.' });
    throw e;
  }
});

router.get('/', ah(async (req, res) => {
  res.json(await loadCredit());
}));

// ---- Scores ---------------------------------------------------------------
router.post('/scores', guard(async (req, res) => {
  const f = scoreFields(req.body);
  const { rows } = await pool.query(
    `INSERT INTO credit_scores (bureau, score, read_on, source, notes) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
    [f.bureau, f.score, f.read_on, f.source, f.notes]);
  res.status(201).json(rows[0]);
}));

router.patch('/scores/:id', guard(async (req, res) => {
  const { rows: cur } = await pool.query('SELECT * FROM credit_scores WHERE id = $1', [req.params.id]);
  if (!cur.length) return res.status(404).json({ error: 'not found' });
  const f = scoreFields(req.body, cur[0]);
  const { rows } = await pool.query(
    `UPDATE credit_scores SET bureau = $1, score = $2, read_on = $3, source = $4, notes = $5 WHERE id = $6 RETURNING *`,
    [f.bureau, f.score, f.read_on, f.source, f.notes, req.params.id]);
  res.json(rows[0]);
}));

router.delete('/scores/:id', ah(async (req, res) => {
  const { rowCount } = await pool.query('DELETE FROM credit_scores WHERE id = $1', [req.params.id]);
  if (!rowCount) return res.status(404).json({ error: 'not found' });
  res.status(204).end();
}));

// ---- Card readings (balance, limit, minimum, due date as he read them) ----------
router.post('/readings', guard(async (req, res) => {
  const f = readingFields(req.body);
  const { rows } = await pool.query(
    `INSERT INTO credit_card_readings (credit_card_id, read_on, balance, credit_limit, minimum_payment, due_date, due_confirmed, source, notes)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
    [f.credit_card_id, f.read_on, f.balance, f.credit_limit, f.minimum_payment, f.due_date, f.due_confirmed, f.source, f.notes]);
  res.status(201).json(rows[0]);
}));

router.patch('/readings/:id', guard(async (req, res) => {
  const { rows: cur } = await pool.query('SELECT * FROM credit_card_readings WHERE id = $1', [req.params.id]);
  if (!cur.length) return res.status(404).json({ error: 'not found' });
  const f = readingFields(req.body, cur[0]);
  const { rows } = await pool.query(
    `UPDATE credit_card_readings SET credit_card_id = $1, read_on = $2, balance = $3, credit_limit = $4, minimum_payment = $5,
       due_date = $6, due_confirmed = $7, source = $8, notes = $9 WHERE id = $10 RETURNING *`,
    [f.credit_card_id, f.read_on, f.balance, f.credit_limit, f.minimum_payment, f.due_date, f.due_confirmed, f.source, f.notes, req.params.id]);
  res.json(rows[0]);
}));

router.delete('/readings/:id', ah(async (req, res) => {
  const { rowCount } = await pool.query('DELETE FROM credit_card_readings WHERE id = $1', [req.params.id]);
  if (!rowCount) return res.status(404).json({ error: 'not found' });
  res.status(204).end();
}));

// ---- What's on his credit report ----------------------------------------------
router.post('/marks', guard(async (req, res) => {
  const f = markFields(req.body);
  const { rows } = await pool.query(
    `INSERT INTO credit_report_marks (kind, bureau, creditor, on_date, days_late, notes) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
    [f.kind, f.bureau, f.creditor, f.on_date, f.days_late, f.notes]);
  res.status(201).json(rows[0]);
}));

router.delete('/marks/:id', ah(async (req, res) => {
  const { rowCount } = await pool.query('DELETE FROM credit_report_marks WHERE id = $1', [req.params.id]);
  if (!rowCount) return res.status(404).json({ error: 'not found' });
  res.status(204).end();
}));

// ---- Lender products (#368, #370; lib/lenderProducts.js) -------------------------
const PRODUCT_COLS = ['lender', 'name', 'category', 'sort', ...TERMS, 'requires', 'for_farmers', 'source_url', 'checked_on', 'confirmed'];
const productArgs = (f) => PRODUCT_COLS.map((k) => (k === 'requires' ? JSON.stringify(f.requires) : f[k]));

// The agents' salaries, savings and loans as Andrew last sent them (Mike's page, Dec 10).
router.get('/agent-salaries', ah(async (req, res) => {
  const { rows } = await pool.query("SELECT value FROM settings WHERE key = 'agent_salaries'");
  res.json(rows[0]?.value || { agents: [] });
}));

router.get('/products', ah(async (req, res) => {
  const c = await loadCredit();
  res.json(c.lender);
}));

router.post('/products', guard(async (req, res) => {
  const f = productFields(req.body);
  try {
    const { rows } = await pool.query(
      `INSERT INTO lender_products (${PRODUCT_COLS.join(', ')}) VALUES (${PRODUCT_COLS.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
      productArgs(f));
    res.status(201).json(rows[0]);
  } catch (e) {
    if (e.code === '23505') return res.status(400).json({ error: `${f.lender} already has a product called "${f.name}": change that one instead.` });
    throw e;
  }
}));

router.patch('/products/:id', guard(async (req, res) => {
  const { rows: cur } = await pool.query('SELECT * FROM lender_products WHERE id = $1', [req.params.id]);
  if (!cur.length) return res.status(404).json({ error: 'not found' });
  const f = productFields(req.body, cur[0]);
  try {
    const { rows } = await pool.query(
      `UPDATE lender_products SET ${PRODUCT_COLS.map((k, i) => `${k} = $${i + 1}`).join(', ')} WHERE id = $${PRODUCT_COLS.length + 1} RETURNING *`,
      [...productArgs(f), req.params.id]);
    res.json(rows[0]);
  } catch (e) {
    if (e.code === '23505') return res.status(400).json({ error: `${f.lender} already has a product called "${f.name}".` });
    throw e;
  }
}));

router.delete('/products/:id', ah(async (req, res) => {
  const { rowCount } = await pool.query('DELETE FROM lender_products WHERE id = $1', [req.params.id]);
  if (!rowCount) return res.status(404).json({ error: 'not found' });
  res.status(204).end();
}));

// His answers to what a lender asks (under 40, a business plan, statements, ID): true, false or null (not answered).
router.put('/eligibility', guard(async (req, res) => {
  const { rows } = await pool.query(`SELECT value FROM settings WHERE key = 'lender_eligibility'`);
  const v = eligibilityFields(req.body, rows[0]?.value || {});
  await pool.query(`INSERT INTO settings (key, value) VALUES ('lender_eligibility', $1)
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify(v)]);
  res.json(v);
}));

// ---- Grant's monthly scorecards (#372; lib/creditScorecard.js) -------------------------
router.get('/scorecards', ah(async (req, res) => {
  res.json(await listScorecards());
}));

// Make (or redo) this month's now: by hand, or after a reading entered late. The 2nd's run does it on its own.
router.post('/scorecards/make', ah(async (req, res) => {
  res.status(201).json(await makeScorecard({ force: true }));
}));

// ---- A loan's term maturity (renewal or balance due) -----------------------------
router.put('/loans/:id/matures', guard(async (req, res) => {
  const v = req.body?.matures_on;
  if (v != null && v !== '' && !(typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v))) return res.status(400).json({ error: 'matures_on must be YYYY-MM-DD, or empty to clear it' });
  const { rows } = await pool.query('UPDATE loans SET matures_on = $1 WHERE id = $2 RETURNING id, matures_on', [v || null, req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'not found' });
  res.json(rows[0]);
}));

export default router;
