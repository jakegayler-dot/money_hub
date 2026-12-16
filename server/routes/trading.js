// The trading journal for the hidden desk (lib/trading.js, Dec 3).
//   GET  /api/trading/calendar?month=YYYY-MM   each day's realized, change in unrealized, and P&L
//   GET  /api/trading/day/:date                one day: fills, trades opened and closed, the close, the judgement
//   GET  /api/trading/journal?from&to          stats, what worked and what didn't, the trades, the judgements
//   POST /api/trading/why       { fill_id | id, why, setup?, by }   Moretti or Claude: why a trade was taken
//   POST /api/trading/judgement { date, judgement, grade?, by }     Moretti: the day judged
//   POST /api/trading/fills     { fills: [...], by }                a real fill from a broker email the bot missed
//                                (Andrew or Vince through the general bridge, which can't reach /api/sentinel; Dec 10, #410)
//   POST /api/trading/set-aside { fill_id | id, reason, by } or { fill_id | id, restore: true }   a fill sent twice under
//                                two ids left out of positions and P&L (kept, never deleted; #499). The day and the journal
//                                list possible_duplicates to find it.
// The Grok bot's fills and closes come in through /api/sentinel/actions/trading/* (its own key).
import { Router } from 'express';
import { ah } from '../lib/asyncHandler.js';
import { calendar, dayView, journal, setWhy, setJudgement, saveFills, setAside } from '../lib/trading.js';

const router = Router();
const ISO = /^\d{4}-\d{2}-\d{2}$/;
const fail = (res, e) => { if (!e.status) throw e; res.status(e.status).json({ error: e.message }); };

router.get('/calendar', ah(async (req, res) => res.json(await calendar(req.query.month))));
router.get('/day/:date', ah(async (req, res) => { try { res.json(await dayView(req.params.date)); } catch (e) { fail(res, e); } }));
router.get('/journal', ah(async (req, res) => res.json(await journal({
  from: ISO.test(String(req.query.from || '')) ? req.query.from : null, to: ISO.test(String(req.query.to || '')) ? req.query.to : null,
}))));
router.post('/why', ah(async (req, res) => { try { res.json(await setWhy(req.body || {})); } catch (e) { fail(res, e); } }));
router.post('/judgement', ah(async (req, res) => { try { res.json(await setJudgement(req.body || {})); } catch (e) { fail(res, e); } }));
// Same shape and checks as the bot's route (lib/trading.js readFills): any bad line and nothing is saved; a fill
// sent again with the same id replaces the earlier copy.
router.post('/fills', ah(async (req, res) => {
  const body = req.body || {};
  const by = String(body.by || '').trim().slice(0, 60) || 'Andrew';
  try { res.json(await saveFills(body, { by })); } catch (e) { fail(res, e); }
}));
// #499 (Dec 16): one fill sent twice under two ids kept a closed spread open. Kept, never deleted; put back with restore: true.
router.post('/set-aside', ah(async (req, res) => {
  const body = req.body || {};
  try { res.json(await setAside({ ...body, by: String(body.by || '').trim().slice(0, 60) || 'Andrew' })); } catch (e) { fail(res, e); }
}));

export default router;
