// US dollars to Canadian for the covered-call desk (Jake, Nov 17: "I want to see outputs in cad"). The quotes, strikes and
// premiums are the market's, in US dollars; the money figures are shown in CAD at the Bank of Canada's daily rate (Valet API,
// series FXUSDCAD, no key; published each business day). Held 6 hours; the last good rate is kept in settings so a failed
// fetch still converts, and says so (fallback: true, with the rate's own date).
//
// Dec 10 (#411, Jake: "Make sure all of the Money Hub final amounts are switchable from USD/CAD with a toggle using today's FX
// rate"): this is the one rate for the whole app. The header's toggle (settings display_currency, CAD by default), the pages and
// the agents' reads (GET /api/sentinel/read/...?currency=CAD|USD) all convert with it, so every screen and agent says the same.
import { pool, getSetting } from '../../db.js';

const URL = 'https://www.bankofcanada.ca/valet/observations/FXUSDCAD/json?recent=1';
const KEY = 'usd_cad_rate';
const SHOW_KEY = 'display_currency';
export const CURRENCIES = ['CAD', 'USD'];
let held = null; // { at, fx }

/** From the Valet API's reply: { rate, date } or null. Pure. */
export function rateFrom(j) {
  const o = (j?.observations || []).at(-1);
  const rate = Number(o?.FXUSDCAD?.v);
  return Number.isFinite(rate) && rate > 0.5 && rate < 3 ? { rate, date: o.d } : null;
}

/** { rate, date, source, fallback? } — CAD per US dollar. Null only if it has never been fetched. */
export async function usdCad({ fetchImpl = fetch, keep = true } = {}) { // keep: false for read-only callers (the agents' reads write nothing)
  const store = async (fx) => {
    await pool.query(`INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2`, [KEY, JSON.stringify(fx)]).catch(() => {});
    held.saved = true;
  };
  if (held && Date.now() - held.at < 6 * 3600e3) {
    if (keep && !held.saved && !held.fx.fallback) await store(held.fx); // fetched by a read-only caller: kept now
    return held.fx;
  }
  try {
    const res = await fetchImpl(URL, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`Bank of Canada ${res.status}`);
    const r = rateFrom(await res.json());
    if (!r) throw new Error('no rate in the reply');
    const fx = { ...r, source: 'Bank of Canada' };
    held = { at: Date.now(), fx, saved: false };
    if (keep) await store(fx);
    return fx;
  } catch {
    const last = await getSetting(KEY, null).catch(() => null);
    if (last?.rate) {
      // The last good rate, said to be one: the fetch failed (Bank of Canada down, or no network).
      const fx = { rate: Number(last.rate), date: last.date || null, source: last.source || 'Bank of Canada', fallback: true };
      held = { at: Date.now() - 5 * 3600e3, fx }; // try again within the hour
      return fx;
    }
    return null;
  }
}

/** The currency the screens show: his choice from the header's toggle, CAD unless he picked US$. */
export async function displayCurrency() {
  const v = await getSetting(SHOW_KEY, null).catch(() => null);
  return CURRENCIES.includes(v?.currency) ? v.currency : 'CAD';
}

export async function setDisplayCurrency(currency) {
  const c = String(currency || '').toUpperCase();
  if (!CURRENCIES.includes(c)) throw Object.assign(new Error('currency is CAD or USD'), { status: 422 });
  await pool.query(`INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2`, [SHOW_KEY, JSON.stringify({ currency: c })]);
  return c;
}

/** An amount in `from` (CAD | USD) in `to`, at `rate` CAD per US$; to the cent. Unchanged when the currencies match or there's no rate. Pure. */
export function convert(n, from, to, rate) {
  if (n == null || n === '' || !Number.isFinite(Number(n))) return n;
  const v = Number(n);
  if (from === to || !(rate > 0)) return v;
  const out = from === 'USD' ? v * rate : v / rate;
  return Math.round(out * 100) / 100;
}

/** A row with its money fields (top-level names) turned from `from` into `to`. Other fields (prices, strikes, counts) untouched. Pure. */
export function convertRow(row, fields, from, to, rate) {
  if (!row || from === to || !(rate > 0)) return row;
  const o = { ...row };
  for (const k of fields) if (k in o) o[k] = convert(o[k], from, to, rate);
  return o;
}

export const _reset = () => { held = null; };
