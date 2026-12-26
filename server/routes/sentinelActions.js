// Actions for Sentinel and other agents (POST), behind the same key as the
// read API: Authorization: Bearer <SENTINEL_ACTION_KEY>. Mounted in
// index.js before the app's sign-in guard.
//
//   GET  /api/sentinel/actions            what's here and what each takes
//   POST /api/sentinel/actions/purchase   can we afford it? optionally saved
//                                         as a what-if on the Cash Flow page
//   POST /api/sentinel/actions/advisor    a turn with Jake's financial advisor
//                                         (lib/advisor): Sentinel's question, or
//                                         Jake's words in a Sentinel thread
//   GET  /api/sentinel/actions/goals      the goals, with their studies
//   POST /api/sentinel/actions/goals      add or change a goal (and save a study)
//   PATCH /api/sentinel/actions/tasks/:id { status: "open"|"done" }  tick a tax, GST, program or statement
//                                         task off (or reopen it); answers { source_id, item } as Sentinel stores it
//   POST /api/sentinel/actions/goals/:id/study  the money side of a goal study
//                                         (lib/goalStudy.js); not saved
//   POST /api/sentinel/actions/positions  his brokerage account as it stands, from a Grok bot through Andrew
//                                         (submit_positions): the covered-call desk's positions (lib/options/desk.js)
//   POST /api/sentinel/actions/trading/fills  every fill, from the Grok bot (lib/trading.js, the hidden desk's journal)
//   POST /api/sentinel/actions/trading/eod    the positions at a close, from the Grok bot
//   POST /api/sentinel/actions/trading/why    why a trade was taken (Moretti or Claude)
//   POST /api/sentinel/actions/trading/judgement  a trading day judged (Moretti)
//   POST /api/sentinel/actions/receipt-file { transaction_id, data_base64 }  a document (PDF or photo) filed on a
//                                         ledger entry, after Jake's yes in Andrew: not read, nothing on the entry changes
//   GET  /api/sentinel/actions/trading/day?date=  one day, to judge it; GET …/trading/journal the stats
import { Router } from 'express';
import { pool } from '../db.js';
import { ah } from '../lib/asyncHandler.js';
import { requireActionKey } from './sentinelRead.js';
import { runAndJudge, purchaseFromInput, agentAnswer, PURCHASE_FIELDS } from '../lib/purchaseCheck.js';
import { advise } from '../lib/advisor/advisor.js';
import { AdvisorToolError } from '../lib/advisor/tools.js';
import { clean as cleanGoal, COLS as GOAL_COLS, shape as goalShape } from './goals.js';
import { studyGoal, flowsFromInput } from '../lib/goalStudy.js';
import { setTaskDone } from '../lib/calendar.js';
import { loadCalendarDeadlines } from '../lib/sentinel.js';
import { taskSnapshotItem } from '../lib/sentinelSnapshot.js';
import { budgetView, setLine, LINES } from '../lib/householdBudget.js';
import { sniff } from './receipts.js';
import { toISODate as isoDay } from '../lib/dates.js';

const router = Router();
router.use(requireActionKey);
router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

router.get('/', (req, res) => res.json({
  app: 'money_hub',
  actions: [{
    name: 'purchase', method: 'POST', path: '/api/sentinel/actions/purchase',
    description: 'Can the farm afford a capital purchase on a loan? Runs the live cash forecast with the deposit, loan payments, GST back and the change in income tax, then judges it like a farm lender: cash floor, term debt coverage with the new payments (1.25x), money down (15%+), cash up front vs free cash, operating line. Answers viable / tight / not_viable with the reasons and the numbers. With "save": true it is also saved as a what-if the user can open on the Cash Flow page (same "name" replaces the earlier one).',
    body: {
      ...PURCHASE_FIELDS,
      save: 'true to keep it as a what-if on the Cash Flow page (default false)',
      name: 'the saved what-if\'s name (default: the label)',
      months: 'forecast length: 12 (default), 18 or 24',
      scope: '"everything" (default, farm and household), "farm" or "personal"',
    },
    example: { label: 'Used S780 combine', price: 485000, trade_in: 150000, deposit: 40000, rate: 6.9, years: 7, per_year: 1, month: '2027-03', save: true },
  }, {
    name: 'advisor', method: 'POST', path: '/api/sentinel/actions/advisor',
    description: 'One turn with Jake\'s financial advisor, the agent in Money Hub that owns everything to do with money (farm, household, debt, tax, investing). It reads all of Money Hub, runs decisions through the forecast and what-ifs, searches a Canadian tax library and cites it, remembers what Jake tells it, and can save a what-if on the Cash Flow page (its only write). Takes 20 seconds to a couple of minutes. The reply is plain text; when author is "sentinel" it is at most about 200 words, answer first.',
    body: {
      thread: '{ id, title, kind: "direct"|"group" }: the Andrew thread this turn belongs to',
      author: '"sentinel" (Andrew asking) or "jake" (Jake\'s words in that thread)',
      text: 'the message',
      transcript: 'optional: the thread\'s recent messages [{ author: "jake"|"sentinel"|"advisor", body }], oldest first, without this one',
      depth: '"quick" (a fast check) or "deep" (default: a decision worth thinking through)',
    },
    example: { thread: { id: '7f1c…', title: 'Money: Andrew and the advisor', kind: 'group' }, author: 'sentinel', text: 'Jake asks whether to prepay fertilizer before Dec 31 or wait for the spring price.', depth: 'deep' },
  }, {
    name: 'goals', method: 'GET', path: '/api/sentinel/actions/goals',
    description: "Jake's goals (status exploring, active, bought, dropped) with Andrew's latest study and the weekly re-checks (history).",
  }, {
    name: 'goal', method: 'POST', path: '/api/sentinel/actions/goals',
    description: 'Adds a goal (as "exploring" unless a status is given) or changes one (with id). details (acres, use, buy_month…) are merged; study replaces the saved study; history_add appends one weekly check.',
    body: { id: 'the goal to change (omit to add)', name: 'what it is', kind: 'land|cattle|tractor|combine|machinery|truck|building|other', price: 'price', down_pct: '%', rate: '%', years: 'term', status: 'exploring|active|bought|dropped', details: '{ acres, cultivated_acres, use, buy_month, … }', study: 'object', history_add: 'object' },
  }, {
    name: 'goal_study', method: 'POST', path: '/api/sentinel/actions/goals/:id/study',
    description: 'The money side of a goal study (nothing saved): the 24-month cash forecast with the goal bought, in the bad, normal and good years Andrew simulated, each judged like a lender; how far sales can fall (break_even_revenue, a share of the normal year’s); the most it could cost (max_price); and the changes tried (more down, longer term, lower price, later, costs trimmed).',
    body: { farm: '{ cases: { bad, base, good }: { flows: [{ label, amount, month: "YYYY-MM", revenue, part: "farm"|"goal", kind?: "rent" }] } }', buy_month: 'YYYY-MM', scope: 'everything (default) or farm' },
  }, {
    name: 'household_budget', method: 'GET', path: '/api/sentinel/actions/budget',
    description: 'The household budget (what isn\'t a bill or loan payment) for a month: each line\'s budget and what was spent, and every month of the year so far. ?month=YYYY-MM (default this month), ?who=both|jake|ashley.',
  }, {
    name: 'set_budget_line', method: 'POST', path: '/api/sentinel/actions/budget',
    description: `Sets one household budget line from a month on (it stays until changed). Lines: ${LINES.map((l) => `${l.key} (${l.label})`).join(', ')}. amount null puts the line back to the standard bracket's share of Cash Flow's total. Cash Flow spends the lines' total.`,
    body: { key: 'the line', amount: 'dollars a month, or null', from_month: 'YYYY-MM (default this month)' },
    example: { key: 'groceries', amount: 1400, from_month: '2026-11' },
  }, {
    name: 'trading_fills', method: 'POST', path: '/api/sentinel/actions/trading/fills',
    description: 'Every fill in the brokerage account into the trading journal (the Grok bot, daily). A fill sent again (same id) replaces the earlier copy. Any bad line and nothing is saved.',
    body: { fills: '[{ id: broker execution id, time: ISO with offset, symbol (stock) or occ / underlying+type+strike+expiry (option), side: buy|sell, quantity: shares or contracts, price: a share, fees?, effect?: open|close, realized_pnl?: the broker\'s figure on a closing fill }]', account: 'optional', by: 'who sent it' },
    example: { fills: [{ id: 'X91823', time: '2026-12-03T10:02:11-05:00', occ: 'NVDA261219C00190000', side: 'sell', quantity: 1, price: 2.15, fees: 0.65, effect: 'open' }] },
  }, {
    name: 'trading_eod', method: 'POST', path: '/api/sentinel/actions/trading/eod',
    description: 'The account at a close (the Grok bot, after 4 pm New York): every position with its open P&L, for the P&L calendar\'s unrealized. Sending a day again replaces it.',
    body: { date: 'YYYY-MM-DD', positions: '[{ symbol or occ / underlying+type+strike+expiry, quantity (negative = sold), avg_cost, mark, unrealized_pnl? }]', unrealized_pnl: 'optional: the account total', account_value: 'optional', by: 'who sent it' },
  }, {
    name: 'trading_why', method: 'POST', path: '/api/sentinel/actions/trading/why',
    description: 'Why a trade was taken, on its opening fill (Moretti or Claude; never the bot). setup is a short name the journal groups by (e.g. "drop rule covered call", "earnings put"), so keep names consistent.',
    body: { fill_id: 'the opening fill\'s id', why: 'the reason, in words', setup: 'optional short name', by: 'Vince Moretti or Claude' },
  }, {
    name: 'trading_judgement', method: 'POST', path: '/api/sentinel/actions/trading/judgement',
    description: 'A trading day judged (Moretti): what worked, what didn\'t, against Jake\'s rules. Read GET /api/sentinel/actions/trading/day?date= first. Sending a day again replaces it.',
    body: { date: 'YYYY-MM-DD', judgement: 'in words', grade: 'optional A–F', by: 'Vince Moretti' },
  }, {
    name: 'trading_day', method: 'GET', path: '/api/sentinel/actions/trading/day?date=YYYY-MM-DD',
    description: 'One trading day: realized, change in unrealized, P&L, every fill, the trades opened and closed (with their notes), the positions at the close, the judgement.',
  }, {
    name: 'trading_journal', method: 'GET', path: '/api/sentinel/actions/trading/journal?from=&to=',
    description: 'The journal: win rate, average win and loss, profit factor, expectancy; net and win rate by setup, structure, stock and holding time; the trades; trades with no note yet; the judgements.',
  }],
}));

router.post('/advisor', ah(async (req, res) => {
  const b = req.body || {};
  const t = b.thread || {};
  if (!t.id || !/^[\w-]{1,80}$/.test(String(t.id))) return res.status(422).json({ error: 'thread.id is required (the Andrew thread\'s id).' });
  const author = b.author === 'jake' ? 'jake' : 'sentinel';
  const text = String(b.text || '').trim();
  if (!text) return res.status(422).json({ error: 'text is required.' });
  if (text.length > 8000) return res.status(422).json({ error: 'text is too long (8,000 characters at most).' });
  try {
    const out = await advise({
      threadKey: `sentinel:${t.id}`, threadTitle: String(t.title || 'Andrew').slice(0, 120), kind: t.kind === 'group' ? 'group' : 'direct',
      author, text, transcript: Array.isArray(b.transcript) ? b.transcript : null, depth: b.depth === 'quick' ? 'quick' : 'deep',
    });
    res.json({ reply: out.reply, model: out.model, cost_usd: out.cost_usd, tools: out.tools, saved: out.saved, remembered: out.remembered,
      cites: out.cites, sources: out.sources, budget_stopped: !!out.budget });
  } catch (err) {
    if (err instanceof AdvisorToolError) return res.status(422).json({ error: err.message });
    console.error('advisor (Sentinel):', err.message);
    res.status(502).json({ error: `The advisor couldn't answer: ${err.message}` });
  }
}));

// The advisor's spend by day and model (Oct 29: Sentinel's AI usage window tracks every driver over time).
router.get('/advisor/usage', ah(async (req, res) => {
  const days = Math.min(400, Math.max(1, Number(req.query.days) || 30));
  const { rows } = await pool.query(
    `SELECT to_char((created_at AT TIME ZONE 'America/Regina')::date, 'YYYY-MM-DD') AS day, model,
            COUNT(*)::int AS calls, ROUND(SUM(cost_usd)::numeric, 4)::float AS usd
       FROM advisor_usage WHERE created_at > now() - make_interval(days => $1)
      GROUP BY 1, 2 ORDER BY 1, 2`, [days]);
  res.json({ days, rows });
}));

// Every Claude call this app makes, by day, feature and model: the advisor (advisor_usage) and the rest (ai_usage).
router.get('/ai-usage', ah(async (req, res) => {
  const days = Math.min(400, Math.max(1, Number(req.query.days) || 30));
  const { rows } = await pool.query(
    `SELECT day, feature, model, SUM(calls)::int AS calls, ROUND(SUM(usd)::numeric, 4)::float AS usd FROM (
       SELECT to_char((created_at AT TIME ZONE 'America/Regina')::date, 'YYYY-MM-DD') AS day, 'advisor' AS feature, model, 1 AS calls, cost_usd AS usd
         FROM advisor_usage WHERE created_at > now() - make_interval(days => $1)
       UNION ALL
       SELECT to_char((created_at AT TIME ZONE 'America/Regina')::date, 'YYYY-MM-DD'), feature, model, 1, cost_usd
         FROM ai_usage WHERE created_at > now() - make_interval(days => $1)) x
     GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`, [days]);
  res.json({ app: 'money_hub', days, rows });
}));

// ---- Goals and their studies (Oct 27) ----
const goalOut = (g) => ({ ...goalShape(g), history: (g.history || []).slice(-26) });
router.get('/goals', ah(async (req, res) => {
  const { rows } = await pool.query("SELECT * FROM goals ORDER BY CASE status WHEN 'exploring' THEN 0 WHEN 'active' THEN 1 ELSE 2 END, priority, id");
  res.json({ goals: rows.map(goalOut) });
}));

router.post('/goals', ah(async (req, res) => {
  const b = req.body || {};
  let cur = null;
  if (b.id != null) {
    ({ rows: [cur] } = await pool.query('SELECT * FROM goals WHERE id = $1', [Number(b.id)]));
    if (!cur) return res.status(404).json({ error: `No goal ${b.id}.` });
  }
  let v;
  try { v = cleanGoal({ status: 'exploring', ...b }, cur ? goalShape(cur) : {}); } catch (err) { return res.status(422).json({ error: err.message }); }
  if (!cur && !b.status) v.status = 'exploring';
  const details = b.details && typeof b.details === 'object' ? { ...(cur?.details || {}), ...b.details } : (cur?.details || {});
  const vals = GOAL_COLS.map((k) => v[k]);
  const { rows: [g] } = cur
    ? await pool.query(`UPDATE goals SET ${GOAL_COLS.map((k, i) => `${k} = $${i + 1}`).join(', ')}, details = $${GOAL_COLS.length + 1} WHERE id = $${GOAL_COLS.length + 2} RETURNING *`, [...vals, details, cur.id])
    : await pool.query(`INSERT INTO goals (${GOAL_COLS.join(', ')}, details) VALUES (${GOAL_COLS.map((_, i) => `$${i + 1}`).join(', ')}, $${GOAL_COLS.length + 1}) RETURNING *`, [...vals, details]);
  let out = g;
  if (b.study && typeof b.study === 'object') {
    ({ rows: [out] } = await pool.query('UPDATE goals SET study = $1, studied_at = now() WHERE id = $2 RETURNING *', [b.study, g.id]));
  }
  if (b.history_add && typeof b.history_add === 'object') {
    ({ rows: [out] } = await pool.query("UPDATE goals SET history = (COALESCE(history, '[]'::jsonb) || $1::jsonb) WHERE id = $2 RETURNING *", [JSON.stringify([b.history_add]), g.id]));
  }
  res.status(cur ? 200 : 201).json({ goal: goalOut(out), created: !cur });
}));

router.post('/goals/:id/study', ah(async (req, res) => {
  const { rows: [g] } = await pool.query('SELECT * FROM goals WHERE id = $1', [Number(req.params.id)]);
  if (!g) return res.status(404).json({ error: `No goal ${req.params.id}.` });
  const b = req.body || {};
  const cases = {};
  for (const k of ['bad', 'base', 'good']) {
    if (!b.farm?.cases?.[k]) continue;
    const { flows, error } = flowsFromInput(b.farm.cases[k].flows || []);
    if (error) return res.status(422).json({ error: `${k}: ${error}` });
    cases[k] = { flows };
  }
  const goal = { ...goalShape(g), buy_month: b.buy_month || g.details?.buy_month || null };
  const scope = ['everything', 'farm'].includes(b.scope) ? b.scope : 'everything';
  res.json(await studyGoal(goal, { cases }, { scope }));
}));

// The household budget, read and set by Sentinel (Nov 1: "editable by me or sentinel").
// The agents' books (Dec 10, Jake: "these need to be tracked by mike in moneyhubs agent salaries"): Andrew sends the whole picture
// every hour it changes (its agentBank.js); kept as sent, shown on the Agent salaries page, read collection agent_salaries.
router.post('/agent-salaries', ah(async (req, res) => {
  const b = req.body || {};
  if (!Array.isArray(b.agents)) return res.status(422).json({ error: 'agents: a list' });
  await pool.query(`INSERT INTO settings (key, value) VALUES ('agent_salaries', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [JSON.stringify({ ...b, received_at: new Date().toISOString() })]);
  res.json({ ok: true, agents: b.agents.length });
}));

router.get('/budget', ah(async (req, res) => {
  res.json(await budgetView({ month: req.query.month, who: ['both', 'jake', 'ashley'].includes(req.query.who) ? req.query.who : 'both' }));
}));
router.post('/budget', ah(async (req, res) => {
  try { res.json(await setLine({ ...(req.body || {}), set_by: 'sentinel' })); }
  catch (e) { if (e.status) return res.status(e.status).json({ error: e.message }); throw e; }
}));

// A Money Hub task ticked off or reopened in Sentinel (Jake, Oct 31). Money Hub keeps the record; the answer
// is the task as the next snapshot will send it (item null: outside the snapshot's window).
router.patch('/tasks/:id', ah(async (req, res) => {
  const id = String(req.params.id || '');
  const b = req.body || {};
  const other = Object.keys(b).filter((k) => k !== 'status' && b[k] !== undefined);
  if (other.length) return res.status(422).json({ error: 'Money Hub tasks can be ticked off or reopened from Andrew; dates and titles come from Money Hub.' });
  if (!['open', 'done'].includes(b.status)) return res.status(422).json({ error: 'status is open or done' });
  const all = await loadCalendarDeadlines();
  const d = all.find((x) => String(x.id) === id && x.task);
  if (!d) return res.status(404).json({ error: 'No such Money Hub task' });
  await setTaskDone(id, b.status === 'done');
  d.done = b.status === 'done' || (d.done && !d.ticked); // a filed return stays done
  res.json({ source_id: `task:${id}`, item: taskSnapshotItem(d, { appUrl: process.env.APP_URL || null }) });
}));

router.post('/purchase', ah(async (req, res) => {
  const b = req.body || {};
  const { purchase, error } = purchaseFromInput(b);
  if (error) return res.status(422).json({ error });
  const months = [12, 18, 24].includes(Number(b.months)) ? Number(b.months) : 12;
  const scope = ['everything', 'farm', 'personal', 'grain', 'livestock', 'jake', 'ashley'].includes(b.scope) ? b.scope : 'everything';
  const scenario = { purchases: [purchase] };
  const result = await runAndJudge(scenario, { months, scope, includeTax: true });
  const answer = agentAnswer(result);
  if (b.save === true || b.save === 'true') {
    const name = String(b.name || purchase.label || 'Capital purchase').trim().slice(0, 120);
    const { rows: [old] } = await pool.query('SELECT id FROM forecast_scenarios WHERE lower(name) = lower($1) ORDER BY id LIMIT 1', [name]);
    const { rows: [row] } = old
      ? await pool.query('UPDATE forecast_scenarios SET data = $1, updated_at = now() WHERE id = $2 RETURNING id, name', [scenario, old.id])
      : await pool.query('INSERT INTO forecast_scenarios (name, data) VALUES ($1, $2) RETURNING id, name', [name, scenario]);
    answer.saved = { id: row.id, name: row.name, replaced: !!old, open: `/cash-flow?whatif=${row.id}` };
  }
  res.json(answer);
}));

// A document filed on a ledger entry (Jake, Dec 26: a student goes through his business entries for the ones with no
// receipt; one found in his email goes on the entry once he says yes in Andrew). Kept exactly where it's put: not
// read, not matched, and nothing on the entry changes. The same file sent twice for an entry is kept once.
router.post('/receipt-file', ah(async (req, res) => {
  const txId = Number(req.body?.transaction_id);
  if (!Number.isInteger(txId) || txId < 1) return res.status(400).json({ error: 'transaction_id: the ledger entry it belongs to.' });
  const buf = Buffer.from(String(req.body?.data_base64 || ''), 'base64');
  const mime = buf.length ? sniff(buf) : null;
  if (!mime || mime === 'heic') return res.status(415).json({ error: 'data_base64: a PDF, JPEG, PNG, WebP or GIF.' });
  const { rows: [tx] } = await pool.query('SELECT t.date, t.amount, p.name AS payee FROM transactions t LEFT JOIN payees p ON p.id = t.payee_id WHERE t.id = $1', [txId]);
  if (!tx) return res.status(404).json({ error: 'Transaction not found.' });
  const { rows: [had] } = await pool.query('SELECT id FROM receipts WHERE transaction_id = $1 AND bytes = $2 AND image = $3', [txId, buf.length, buf]);
  if (had) return res.json({ ok: true, id: had.id, already: true });
  const ex = { is_receipt: true, doc_type: 'receipt', party: tx.payee || null, date: isoDay(tx.date), total: Math.abs(Number(tx.amount)), notes: 'Filed from Andrew.' };
  const { rows: [r] } = await pool.query(
    `INSERT INTO receipts (source, mime, bytes, image, transaction_id, extracted, status, matched_at)
     VALUES ('app', $1, $2, $3, $4, $5, 'filed', now()) RETURNING id`, [mime, buf.length, buf, txId, ex]);
  res.status(201).json({ ok: true, id: r.id });
}));

router.post('/positions', ah(async (req, res) => {
  const { syncPositions } = await import('../lib/options/desk.js');
  try {
    res.json(await syncPositions(req.body || {}, { by: req.body?.by ? String(req.body.by).slice(0, 80) : null }));
  } catch (e) {
    if (!e.status) throw e;
    res.status(e.status).json({ error: e.message });
  }
}));

// The trading journal (lib/trading.js, Dec 3): the Grok bot's fills and closes, Moretti's notes and judgements.
const trade = (fn) => ah(async (req, res) => {
  try { res.json(await fn(req)); } catch (e) { if (!e.status) throw e; res.status(e.status).json({ error: e.message }); }
});
const tradingLib = () => import('../lib/trading.js');
const sentBy = (req) => (req.body?.by ? String(req.body.by).slice(0, 80) : null);
router.post('/trading/fills', trade(async (req) => (await tradingLib()).saveFills(req.body || {}, { by: sentBy(req) })));
router.post('/trading/eod', trade(async (req) => (await tradingLib()).saveEod(req.body || {}, { by: sentBy(req) })));
router.post('/trading/why', trade(async (req) => (await tradingLib()).setWhy(req.body || {})));
router.post('/trading/judgement', trade(async (req) => (await tradingLib()).setJudgement(req.body || {})));
router.get('/trading/day', trade(async (req) => (await tradingLib()).dayView(req.query.date)));
router.get('/trading/journal', trade(async (req) => (await tradingLib()).journal({ from: req.query.from || null, to: req.query.to || null })));
// The spread desk (Dec 6): Vince proposes and withdraws tickets and reads the desk; approving and the limits are Jake's alone.
const desk = () => import('../lib/options/tickets.js');
router.get('/trading/desk', trade(async () => (await desk()).deskView()));
router.get('/trading/screen', trade(async () => (await desk()).deskScreen()));
router.post('/trading/tickets', trade(async (req) => (await desk()).propose(req.body || {}, { by: sentBy(req) || 'trader' })));
router.post('/trading/tickets/:id/cancel', trade(async (req) => (await desk()).cancel(req.params.id)));

export default router;
