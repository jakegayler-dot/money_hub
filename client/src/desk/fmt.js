// The desk's formats. Money is the account's US dollars.
export const get = (url) => fetch(url).then(async (r) => { const d = await r.json().catch(() => ({})); if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`); return d; });
const n0 = (n, d = 0) => Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
export const money = (n, d = 0) => (n == null || !Number.isFinite(Number(n)) ? '—' : `${n < 0 ? '−' : ''}$${n0(Number(n), d)}`);
export const pnl = (n, d = 0) => (n == null || !Number.isFinite(Number(n)) ? '—' : `${n > 0 ? '+' : n < 0 ? '−' : ''}$${n0(Number(n), d)}`);
export const tone = (n) => (n > 0.5 ? 'up' : n < -0.5 ? 'dn' : '');
export const pct = (x) => (x == null ? '—' : `${Math.round(x * 100)}%`);
export const price = (n) => (n == null ? '—' : Number(n).toFixed(2));
const mon = (iso) => new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
export const shortDate = (iso) => (iso ? mon(iso) : '—');
export const longDate = (iso) => new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', timeZone: 'UTC' });
export const time = (iso) => new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' });
/** NVDA, or NVDA 190C Dec 19. */
export const instrument = (x) => (x.kind === 'option' ? `${x.symbol} ${Number(x.strike)}${x.opt_type === 'put' ? 'P' : 'C'} ${shortDate(x.expiry)}` : x.symbol);
export const held = (d) => (d == null ? '—' : d === 0 ? 'Same day' : `${d} day${d === 1 ? '' : 's'}`);
export const nyToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
