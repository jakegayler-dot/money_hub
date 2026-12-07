// The desk's edge (Jake, Dec 6: "The strategy is selling option spreads on options that show a premium over the stocks
// volatility"): a spread opens only where the options are priced for more movement than the stock has been making. Implied
// volatility (what the option's price says) against realized volatility (what the stock's daily closes actually did over the
// last rv_days trading days, annualized). The premium: implied over realized, less one, as a percentage.
import { history, optionQuotes, optionSlice, days } from './market.js';
import { impliedVol, daysTo } from './strategy.js';

const r4 = (n) => Math.round(n * 1e4) / 1e4;
/** Annualized realized volatility (decimal) from closes oldest first: the stdev of the last n daily log returns × √252. Pure. */
export function realizedVol(closes, n = 20) {
  const c = (closes || []).map(Number).filter((x) => x > 0).slice(-(n + 1));
  if (c.length < Math.min(n, 10) + 1) return null;
  const rets = c.slice(1).map((x, i) => Math.log(x / c[i]));
  const mean = rets.reduce((s, x) => s + x, 0) / rets.length;
  const v = rets.reduce((s, x) => s + (x - mean) ** 2, 0) / (rets.length - 1);
  return r4(Math.sqrt(v * 252));
}
/** The premium of implied over realized, %. Pure. */
export const premiumPct = (iv, rv) => (iv > 0 && rv > 0 ? Math.round((iv / rv - 1) * 1000) / 10 : null);
/** A stated IV: Wealthsimple shows it as a percentage (23.4); a decimal (0.234) is taken as is. */
export const asDecimal = (iv) => { const n = Number(iv); return n > 0 ? r4(n > 3 ? n / 100 : n) : null; };

/** The stock's realized volatility over the desk's window. */
export async function realizedFor(symbol, rvDays = 20, deps = {}) {
  const h = await (deps.history || history)(symbol, Math.max(25, rvDays + 5)).catch(() => []);
  // Today's bar is still forming in market hours: realized volatility is on finished days.
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(deps.now || new Date());
  const closes = h.filter((x) => x.date !== today).map((x) => x.close);
  return realizedVol(closes, rvDays);
}

/**
 * The reading a ticket's check uses: realized volatility, and the implied volatility of each sold strike. Implied comes from the
 * option's quote (MarketData, its own IV, or worked back from its price); where there's no quote, from the IV Vince read off
 * Wealthsimple for that leg (the check says which). legs: [{ type, strike, stated_iv? }].
 */
export async function volReading(symbol, expiry, legs, { rvDays = 20, price = null, deps = {}, now = new Date() } = {}) {
  const rv = await (deps.realized || realizedFor)(symbol, rvDays, { ...deps, now });
  const rows = await (deps.optionQuotes || optionQuotes)(symbol, legs.map((l) => ({ type: l.type, strike: l.strike, expiry }))).catch(() => []);
  const T = Math.max(1, daysTo(expiry, now)) / 365;
  const ivs = legs.map((l) => {
    const q = rows.find((r) => r.type === l.type && Number(r.strike) === Number(l.strike) && r.expiry === expiry);
    let iv = q?.iv > 0 ? Number(q.iv) : null; let source = iv ? `MarketData${q.as_of ? `, ${q.as_of.slice(0, 16).replace('T', ' ')} UTC` : ''}` : null;
    if (!iv && q?.mid > 0 && (q.underlying_price || price) > 0) { iv = impliedVol(l.type, q.mid, q.underlying_price || price, l.strike, T); source = iv ? 'worked from its MarketData price' : null; }
    if (!iv && asDecimal(l.stated_iv)) { iv = asDecimal(l.stated_iv); source = "Vince's reading off Wealthsimple"; }
    return { type: l.type, strike: Number(l.strike), iv: iv ? r4(iv) : null, source };
  });
  return { rv, rv_days: rvDays, ivs };
}

/**
 * The screen (Vince's morning round): for each stock on the desk, its realized volatility and the implied volatility of the put
 * and the call about as far out of the money as the desk sells, at an expiry in its window, and the premium. A few MarketData
 * credits a stock (prices a day old on the free plan: said).
 */
export async function screen(desk, deps = {}) {
  const symbols = desk.symbols || [];
  const px = await (deps.days || days)(symbols).catch(() => new Map());
  const out = [];
  for (const symbol of symbols) {
    const price = px.get?.(symbol)?.quote?.price ?? null;
    const rv = await (deps.realized || realizedFor)(symbol, desk.rv_days || 20, deps);
    const row = { symbol, price, rv, rv_days: desk.rv_days || 20, put: null, call: null };
    if (price > 0 && desk.dte_min != null && desk.dte_max != null) {
      const otm = (desk.short_otm_pct ?? 3) / 100; const band = Math.max(2, price * 0.03);
      const pick = async (side, at) => {
        const rows = await (deps.optionSlice || optionSlice)(symbol, { side, dte: `${desk.dte_min}-${desk.dte_max}`, strike: `${(at - band).toFixed(1)}-${(at + band).toFixed(1)}`, strikeLimit: 2 }).catch((e) => { row.error = e.message; return []; });
        const best = rows.filter((r) => r.iv > 0).sort((a, b) => Math.abs(a.strike - at) - Math.abs(b.strike - at))[0];
        return best ? { strike: best.strike, expiry: best.expiry, iv: r4(best.iv), bid: best.bid, ask: best.ask, premium_pct: premiumPct(best.iv, rv), as_of: best.as_of } : null;
      };
      row.put = await pick('put', price * (1 - otm));
      row.call = await pick('call', price * (1 + otm));
    }
    const need = desk.vol_premium_pct;
    row.passes = need == null ? null : { put: row.put?.premium_pct != null && row.put.premium_pct >= need, call: row.call?.premium_pct != null && row.call.premium_pct >= need };
    out.push(row);
  }
  return { need_pct: desk.vol_premium_pct, rows: out, note: 'Implied volatility from MarketData (a day old on the free plan); check it against Wealthsimple before proposing.' };
}
