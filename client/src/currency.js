// The header's USD/CAD toggle (#411, Jake Dec 10: "Make sure all of the Money Hub final amounts are switchable from USD/CAD with
// a toggle using today's FX rate"). One currency for the whole screen at one rate: the Bank of Canada's FXUSDCAD from GET /api/fx,
// the same the agents' reads use (server lib/options/fx.js). CAD by default; his choice is kept on the server (and this device).
// Money amounts follow the toggle; market quotes (share and option prices, strikes, per-share limits) stay US$, as the market
// quotes them. No React here: the formatters (format.js, ccFormat.js, desk/fmt.js) read it; components re-render through
// useCurrency (CurrencyToggle.jsx).
export const CURRENCIES = ['CAD', 'USD'];
const LOCAL = 'moneyhub.currency';

const fromDevice = () => {
  try { return typeof localStorage !== 'undefined' && localStorage.getItem(LOCAL) === 'USD' ? 'USD' : 'CAD'; } catch { return 'CAD'; }
};
let show = fromDevice();
let fx = null; // { rate, date, source, fallback }
const subs = new Set();
const tell = () => { for (const f of subs) f(); };

export const subscribe = (f) => { subs.add(f); return () => subs.delete(f); };
export const shown = () => show;
export const fxInfo = () => fx;
export const fxRate = () => (fx?.rate > 0 ? fx.rate : null);

/** An amount in `from` (CAD | USD) in `to`, at `rate` CAD per US$; to the cent. The server's lib/options/fx.js convert, line for line. */
export function convert(n, from, to, rate) {
  if (n == null || n === '' || !Number.isFinite(Number(n))) return n;
  const v = Number(n);
  if (from === to || !(rate > 0)) return v;
  const out = from === 'USD' ? v * rate : v / rate;
  return Math.round(out * 100) / 100;
}

/** { value, currency, label }: an amount in `from`, as the screen shows it now. With no rate yet it stays in its own currency. */
export function inShown(n, from = 'CAD') {
  const rate = fxRate();
  const to = rate ? show : from;
  const value = convert(n, from, to, rate);
  // C$ marks a figure turned from US$; a CAD figure in CAD mode keeps Money Hub's plain $. Anything in US$ says US$.
  const label = to === 'USD' ? 'US$' : from === 'USD' ? 'C$' : '$';
  return { value, currency: to, label };
}

/** A money amount labelled for the screen: −C$1,234 / US$1,234.56. sign: '+' on gains. */
export function amt(n, from = 'CAD', { d = 0, sign = false } = {}) {
  if (n == null || !Number.isFinite(Number(n))) return '—';
  const { value, label } = inShown(n, from);
  const body = Math.abs(value).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
  return `${value < 0 ? '−' : sign && value > 0 ? '+' : ''}${label}${body}`;
}

export function setFxInfo(info) {
  fx = info?.rate > 0 ? { rate: Number(info.rate), date: info.date || null, source: info.source || null, fallback: !!info.fallback } : fx;
  tell();
}

export function setShown(c, { save = true } = {}) {
  const v = CURRENCIES.includes(c) ? c : 'CAD';
  if (v === show) return;
  show = v;
  try { localStorage.setItem(LOCAL, v); } catch { /* private window */ }
  if (save) fetch('/api/fx/currency', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ currency: v }) }).catch(() => {});
  tell();
}

/** The rate and his saved choice (the server's, so the phone and the desktop agree). */
export async function loadFx() {
  const r = await fetch('/api/fx');
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const d = await r.json();
  if (CURRENCIES.includes(d.currency)) setShown(d.currency, { save: false });
  setFxInfo(d);
  return d;
}

/** "Dec 10" from 2026-12-10. */
export const rateDay = (iso) => (iso ? new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }) : '');
