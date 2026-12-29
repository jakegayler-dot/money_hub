import { pool } from '../db.js';
import { toISODate, todayISO } from './dates.js';
import { cycleDate, repeats } from './billDates.js';

/**
 * Dates on which an estimate occurs within [fromISO, toISOExclusive).
 * Occurrences before fromISO (normally today) are dropped on purpose: an
 * estimate whose date passed without the money moving is stale, not an
 * obligation — unlike an overdue bill, nobody is owed it.
 */
export function occurrences(est, fromISO, toISOExclusive) {
  const start = toISODate(est.start_date);
  const end = est.end_date ? toISODate(est.end_date) : null;
  const out = [];
  if (!repeats(est.frequency)) {
    if (start >= fromISO && start < toISOExclusive) out.push(start);
    return out;
  }
  for (let k = 0; k < 1200; k++) {
    const d = cycleDate(start, est.frequency, k);
    if (d >= toISOExclusive || (end && d > end)) break;
    if (d >= fromISO) out.push(d);
  }
  return out;
}

/** Signed amount of one occurrence: + for inflow, − for outflow. */
export const signedAmount = (est) => (est.direction === 'inflow' ? 1 : -1) * Number(est.amount);

/**
 * A cull the cattle manager forecasts but hasn't booked (#570, Dec 27): it sends this month's cull line dated the day it's sent,
 * every day, so the money always looked like it was landing today. With no sale date of its own it's undated: listed, not counted.
 * A date after the day it was sent is a real one and counts.
 */
const CULL = /\bculls?\b/i;
export function undatedCull(row, today = todayISO()) {
  if (row.source !== 'cattle-manager' || !CULL.test(`${row.name || ''} ${row.commodity || ''}`)) return false;
  const date = toISODate(row.start_date ?? row.expected_sale_date);
  const sent = row.updated_at ? toISODate(new Date(row.updated_at)) : today;
  return !!date && date <= (sent > today ? sent : today);
}

export async function allActiveEstimates() {
  const { rows } = await pool.query(`SELECT * FROM cash_estimates WHERE status = 'active'`);
  return rows;
}
/** The active estimates that count: an unbooked cull is left out (undatedCull). */
export async function activeEstimates() {
  return (await allActiveEstimates()).filter((e) => !undatedCull(e));
}
