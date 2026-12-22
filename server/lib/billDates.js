import { addDays, addMonths, toISODate } from './dates.js';

// How far apart a repeating bill or estimate falls. Weekly and biweekly step
// by days (Jake, Dec 21: Ashley's car loan is "bi weekly not monthly"), the
// rest by calendar months. The one list: every place that repeats a bill or
// an estimate, or checks a frequency, reads it from here.
const CYCLES = {
  weekly: { days: 7 },
  biweekly: { days: 14 },
  monthly: { months: 1 },
  quarterly: { months: 3 },
  annual: { months: 12 },
};
export const BILL_FREQUENCIES = ['one_time', ...Object.keys(CYCLES)];

/** Whether a frequency repeats (anything but one_time). */
export const repeats = (frequency) => Object.hasOwn(CYCLES, frequency ?? '');

/**
 * The date `k` cycles after `anchor`, or null for a one-time frequency.
 * Always counted from the anchor, never chained, so a 31st doesn't drift.
 */
export function cycleDate(anchor, frequency, k = 1) {
  if (!repeats(frequency)) return null;
  const { days, months } = CYCLES[frequency];
  return days ? addDays(anchor, k * days) : addMonths(anchor, k * months);
}

/**
 * Dates an unpaid bill will be owed before `toExclusive`: the bill itself
 * (even if overdue — it still hasn't been paid) plus, for a recurring bill,
 * the later instances the app creates as each one is paid. Only one
 * instance of a recurring bill exists at a time, so without this a monthly
 * bill would count once in a 12-month forecast instead of every month.
 * Later instances are counted only from tomorrow on.
 */
export function billDates(bill, todayStr, toExclusive) {
  const first = toISODate(bill.due_date);
  const out = first < toExclusive ? [first] : [];
  if (!repeats(bill.frequency) || !out.length) return out;
  for (let k = 1; k < 600; k++) {
    const d = cycleDate(first, bill.frequency, k);
    if (d >= toExclusive) break;
    if (d > todayStr) out.push(d);
  }
  return out;
}
