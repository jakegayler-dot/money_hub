import { pool } from '../db.js';
import { toISODate } from './dates.js';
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

export async function activeEstimates() {
  const { rows } = await pool.query(`SELECT * FROM cash_estimates WHERE status = 'active'`);
  return rows;
}
