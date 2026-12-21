// The trading book (Jake, Nov 24: "a dedicated trading book section on moneyhub, with the ability to simulate returns by sliding
// the price ticker on each stock in the position"; his options income brief). Every open (and staged) position sorted into what
// it is, priced, checked against his management rules and his sizing caps; each stock has a price slider and the whole book a
// date slider and a move-everything slider, and the P&L is worked here, live, by Black-Scholes at each leg's implied volatility
// (50% when none is known, said). Money in US$, as the account is. Nothing here trades: staged positions are his plans.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { send, usd, cad, getFx, pctS, day, when } from './ccFormat.js';
import { shown } from '../currency.js';
// #411 (Dec 10): money figures (credits, max loss, caps, P&L, the account) follow the header's USD/CAD toggle (cad()); share
// prices, strikes and breakevens stay US$ (usd()), the market's own quote.
const inCad = () => shown() === 'CAD' && !!getFx();
import './tradingBook.css';
import FarmBook from './FarmBook.jsx';

const RATE = 0.04; // as the server prices (strategy.js)
const DAY = 86400e3;
function erf(x) { const s = Math.sign(x); const a = Math.abs(x); const t = 1 / (1 + 0.3275911 * a);
  return s * (1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-a * a)); }
const ncdf = (x) => 0.5 * (1 + erf(x / Math.SQRT2));
function bs(type, S, K, T, v) {
  if (!(T > 0) || !(v > 0) || !(S > 0)) return Math.max(0, type === 'call' ? S - K : K - S);
  const s = v * Math.sqrt(T); const d1 = (Math.log(S / K) + (RATE + (v * v) / 2) * T) / s; const d2 = d1 - s; const disc = K * Math.exp(-RATE * T);
  return type === 'call' ? S * ncdf(d1) - disc * ncdf(d2) : disc * ncdf(-d2) - S * ncdf(-d1);
}
// the close on an expiry day, New York time (4 pm, 1 pm on a half-day)
const nyHour = (ms) => Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23' }).format(new Date(ms)));
const closeOf = (expiry, half) => { const noon = Date.parse(`${expiry}T12:00:00Z`); const off = 12 - nyHour(noon); return Date.parse(`${expiry}T${half[expiry] ? '13' : '16'}:00:00Z`) + off * 3600e3; };
/** A structure's P&L in US$ at price S at time `at` (ms). */
const pnlAt = (st, S, at, half) => st.net + st.legs.reduce((t, l) => t + (l.side === 'long' ? 1 : -1) * bs(l.type, S, l.strike, Math.max(0, closeOf(l.expiry, half) - at) / (365 * DAY), l.iv || 0.5) * l.contracts * 100, 0);
const held = (st, S) => st.net + st.legs.reduce((t, l) => t + (l.side === 'long' ? 1 : -1) * Math.max(0, l.type === 'call' ? S - l.strike : l.strike - S) * l.contracts * 100, 0);
const sgn = (n) => (n > 0.5 ? 'tb-pos' : n < -0.5 ? 'tb-neg' : '');
const money = (n) => (n == null || !Number.isFinite(n) ? '—' : `${n > 0.5 ? '+' : ''}${cad(n)}`); // a US$ amount, in the toggle's currency (#411)

export default function TradingBook() {
  const [b, setB] = useState(null);
  const [err, setErr] = useState(null);
  const [px, setPx] = useState({});      // symbol → simulated price
  const [all, setAll] = useState(0);     // move everything, %
  const [ahead, setAhead] = useState(0); // days from now
  const [staged, setStaged] = useState(true);
  const [showSet, setShowSet] = useState(false);
  const load = useCallback(() => send('GET', '/api/options/book').then((d) => { setB(d); setErr(null); }).catch((e) => setErr(e.message)), []);
  useEffect(() => { load(); const t = setInterval(load, 60000); return () => clearInterval(t); }, [load]);

  const half = useMemo(() => Object.fromEntries((b?.half_days || []).map((h) => [h.date, h.closes_ny])), [b]);
  const now = Date.now();
  const lastExpiry = useMemo(() => (b ? b.underlyings.flatMap((g) => g.structures).map((s) => s.expiry).sort().at(-1) : null), [b]);
  const maxAhead = lastExpiry ? Math.max(0, Math.ceil((closeOf(lastExpiry, half) - now) / DAY)) : 0;
  const at = Math.min(now + ahead * DAY, lastExpiry ? closeOf(lastExpiry, half) : now);

  if (err && !b) return <div className="tb-page"><h1 className="tb-h1">Trading book</h1><div className="tb-card tb-err">Couldn't load the book: {err}</div></div>;
  if (!b) return <div className="tb-page"><h1 className="tb-h1">Trading book</h1><div className="tb-card tb-muted">Loading…</div></div>;

  const groups = b.underlyings.map((g) => ({ ...g, structures: g.structures.filter((s) => staged || !s.staged) })).filter((g) => g.structures.length);
  const simPrice = (g) => (px[g.symbol] != null ? px[g.symbol] : g.price ? g.price * (1 + all / 100) : null);
  let nowTot = 0; let simTot = 0; let theta = 0; let worst = 0;
  for (const g of groups) for (const s of g.structures) {
    if (!g.price) continue;
    nowTot += pnlAt(s, g.price, now, half); simTot += pnlAt(s, simPrice(g), at, half);
    theta += pnlAt(s, g.price, now + DAY, half) - pnlAt(s, g.price, now, half);
    worst += s.max_loss || 0;
  }
  const caps = staged ? b.caps_with_staged : b.caps;
  const anyAssumed = groups.some((g) => g.structures.some((s) => s.iv_assumed));
  const reset = () => { setPx({}); setAll(0); setAhead(0); };

  return (
    <div className="tb-page">
      <div className="tb-top">
        <div>
          <h1 className="tb-h1">Trading book</h1>
          <div className="tb-muted tb-small">Prices {when(b.as_of)} · account {cad(b.settings.account_usd)} · {inCad() ? `money in C$ at today's ${getFx().toFixed(4)}; share and option prices US$` : 'US$ throughout'}{anyAssumed ? ' · option values at an assumed 50% volatility where no quote' : ''}</div>
        </div>
        <div className="tb-top-r">
          <label className="tb-check"><input type="checkbox" checked={staged} onChange={(e) => setStaged(e.target.checked)} /> Include staged ({b.totals.staged})</label>
          <button className="tb-btn" onClick={() => setShowSet((v) => !v)}>Settings</button>
        </div>
      </div>

      <div className="tb-stats">
        <Stat k="P&L now" v={money(nowTot)} cls={sgn(nowTot)} sub="what closing everything would bring, by model" />
        <Stat k="P&L simulated" v={money(simTot)} cls={sgn(simTot)} sub={`${all ? `everything ${pctS(all)}` : 'at the sliders'}${ahead ? `, ${day(new Date(at).toISOString().slice(0, 10))}` : ', today'}`} />
        <Stat k="Time decay" v={money(theta)} cls={sgn(theta)} sub="a day, at today's prices" />
        <Stat k="Most it can lose" v={cad(worst)} sub={`uses ${caps.caps.total ? Math.round((caps.total / caps.caps.total) * 100) : 0}% of your cap (${b.settings.total_pct}% of the account, ${cad(caps.caps.total)})`} />
      </div>

      <WsLedger />

      <div className="tb-card tb-sim">
        <div className="tb-sim-row">
          <span className="tb-lab">Move everything</span>
          <input type="range" min="-30" max="30" step="0.5" value={all} onChange={(e) => { setAll(Number(e.target.value)); setPx({}); }} aria-label="Move every stock by a percentage" />
          <b className={`tb-mono ${sgn(all * 100)}`}>{pctS(all)}</b>
        </div>
        <div className="tb-sim-row">
          <span className="tb-lab">Date</span>
          <input type="range" min="0" max={maxAhead} step="1" value={Math.min(ahead, maxAhead)} onChange={(e) => setAhead(Number(e.target.value))} aria-label="Days ahead" />
          <b className="tb-mono">{ahead ? day(new Date(at).toISOString().slice(0, 10)) : 'Today'}</b>
        </div>
        <div className="tb-sim-foot"><span className="tb-muted tb-small">Risk-off: slide everything down together. Each stock has its own slider below.</span>
          {(all || ahead || Object.keys(px).length > 0) && <button className="tb-link" onClick={reset}>Back to now</button>}</div>
      </div>

      {groups.map((g) => <Underlying key={g.symbol} g={g} sim={simPrice(g)} setSim={(v) => setPx((p) => ({ ...p, [g.symbol]: v }))} at={at} now={now} half={half} />)}
      {!groups.length && <div className="tb-card tb-muted">No open positions{!staged && b.totals.staged ? ' (staged ones are hidden)' : ''}.</div>}
      {b.stocks?.length > 0 && <Stocks list={b.stocks} tot={b.stock_totals} />}
      {b.ledger_unread?.length > 0 && (
        <div className="tb-card tb-small">
          <b>Not in the book: {b.ledger_unread.length} Wealthsimple ledger {b.ledger_unread.length === 1 ? 'line' : 'lines'} couldn't be read as fills</b>
          <div className="tb-muted">Each leg needs buy or sell, contracts, the stock, expiry, strike and call or put, e.g. "sell to open 3 NFLX Jan 15 2027 $63 call / buy to open 3 NFLX Jan 15 2027 $64 call".</div>
          {b.ledger_unread.slice(0, 8).map((x) => <div key={x.transaction_id} className="tb-mono">{x.date} · tx {x.transaction_id} · {x.words}</div>)}
        </div>
      )}

      <Caps caps={caps} settings={b.settings} staged={staged} />
      {showSet && <Settings b={b} onSaved={(d) => setB(d)} />}
      <FarmBook />
      <SpreadDesk />
    </div>
  );
}

// The Wealthsimple account as a plain ledger (Dec 9, #398: "please dont estimate my wealthsimple account value change, it should be
// updated using a simple x +/- days realized gains method"): the starting value, then each day's closed trades and money moved in or
// out, and the value after; days with nothing carry over and are folded into one line. No model.
const START_WORD = { broker: "Wealthsimple's own value at the close", set: 'the account size you set (Settings)', money_hub: "Money Hub's Wealthsimple account when the ledger began" };
function WsLedger() {
  const [l, setL] = useState(null);
  const [err, setErr] = useState(null);
  const [all, setAll] = useState(false);
  useEffect(() => { send('GET', '/api/options/ledger').then(setL).catch((e) => setErr(e.message)); }, []);
  if (err) return <section className="tb-card tb-err">Wealthsimple ledger: {err}</section>;
  if (!l) return null;
  if (!l.start) return <section className="tb-card"><div className="tb-h2">Wealthsimple account</div><div className="tb-small tb-muted">{l.note}</div></section>;
  const moved = l.days.filter((d) => d.change !== 0);
  const rows = all ? moved : moved.slice(-8);
  return (
    <section className="tb-card">
      <div className="tb-top">
        <div>
          <div className="tb-h2">Wealthsimple account</div>
          <div className="tb-small tb-muted">The starting value, plus the trades closed each day, plus money moved in or out. Open positions aren't marked: nothing here is estimated.</div>
        </div>
        <div className="tb-und-pnl">
          <div className="tb-stat-v tb-mono">{cad(l.value)}</div>
          <div className="tb-small tb-muted">Today <b className={`tb-mono ${sgn(l.change.d)}`}>{money(l.change.d)}</b> · 7 days <b className={`tb-mono ${sgn(l.change.w)}`}>{money(l.change.w)}</b> · 30 days <b className={`tb-mono ${sgn(l.change.m)}`}>{money(l.change.m)}</b></div>
        </div>
      </div>
      <table className="tb-ledger">
        <thead><tr><th>Day</th><th>Closed trades</th><th>Moved in / out</th><th>Value</th></tr></thead>
        <tbody>
          <tr><td>{day(l.start.date)}</td><td colSpan="2" className="tb-muted">Start: {START_WORD[l.start.source] || l.start.label}</td><td className="tb-mono">{cad(l.start.value)}</td></tr>
          {!all && moved.length > rows.length && <tr><td colSpan="4"><button className="tb-link" onClick={() => setAll(true)}>{moved.length - rows.length} earlier days with trades</button></td></tr>}
          {rows.map((d) => <tr key={d.date}><td>{day(d.date)}</td><td className={`tb-mono ${sgn(d.realized)}`}>{d.realized ? money(d.realized) : '—'}</td><td className={`tb-mono ${sgn(d.flows)}`}>{d.flows ? money(d.flows) : '—'}</td><td className="tb-mono">{cad(d.value)}</td></tr>)}
          {!moved.length && <tr><td colSpan="4" className="tb-muted">No trades closed since; the value carries over.</td></tr>}
        </tbody>
      </table>
      <div className="tb-small tb-muted">{inCad() ? `Kept in US$; shown in C$ at today's ${getFx().toFixed(4)}, history included (not each day's own rate)` : 'US$'}{l.start.flows_uncounted ? ' · money moved in or out isn\'t counted: no exchange rate' : ''}. A new starting value comes in when the trading bot sends Wealthsimple's value at a close, or when you change the account size in Settings.</div>
    </section>
  );
}

function Stat({ k, v, sub, cls = '' }) {
  return <div className="tb-stat"><div className="tb-stat-k">{k}</div><div className={`tb-stat-v tb-mono ${cls}`}>{v}</div>{sub && <div className="tb-stat-s">{sub}</div>}</div>;
}

function Underlying({ g, sim, setSim, at, now, half }) {
  const strikes = g.structures.flatMap((s) => s.legs.map((l) => l.strike));
  const lo = Math.min(g.price || strikes[0], ...strikes) * 0.85; const hi = Math.max(g.price || strikes[0], ...strikes) * 1.15;
  const step = g.price > 200 ? 0.5 : g.price > 50 ? 0.1 : 0.05;
  const sp = sim ?? g.price;
  const movePct = g.price ? ((sp - g.price) / g.price) * 100 : 0;
  const simTot = g.structures.reduce((t, s) => t + pnlAt(s, sp, at, half), 0);
  const nowTot = g.structures.reduce((t, s) => t + pnlAt(s, g.price, now, half), 0);
  return (
    <section className="tb-card tb-und">
      <div className="tb-und-head">
        <div>
          <span className="tb-sym">{g.symbol}</span> <span className="tb-chip">{g.sector}</span>
          <div className="tb-small tb-muted">{usd(g.price, 2)}{g.day && <span className={sgn(g.day.change_pct * 100)}> {pctS(g.day.change_pct)} today</span>}</div>
        </div>
        <div className="tb-und-pnl">
          <div className="tb-small tb-muted">Now <b className={`tb-mono ${sgn(nowTot)}`}>{money(nowTot)}</b></div>
          <div className="tb-small tb-muted">At {usd(sp, 2)} <b className={`tb-mono ${sgn(simTot)}`}>{money(simTot)}</b></div>
        </div>
      </div>
      <div className="tb-slider">
        <input type="range" min={lo.toFixed(2)} max={hi.toFixed(2)} step={step} value={sp} onChange={(e) => setSim(Number(e.target.value))} aria-label={`${g.symbol} price`} />
        <div className="tb-slider-r"><b className="tb-mono">{usd(sp, 2)}</b> <span className={`tb-small ${sgn(movePct * 100)}`}>{pctS(movePct)}</span></div>
      </div>
      <Payoff g={g} sp={sp} at={at} now={now} half={half} lo={lo} hi={hi} onPick={setSim} />
      <div className="tb-rows">
        {g.structures.map((s, i) => <StructureRow key={i} s={s} price={g.price} sp={sp} at={at} now={now} half={half} />)}
      </div>
    </section>
  );
}

function Payoff({ g, sp, at, now, half, lo, hi, onPick }) {
  const W = 760, H = 220, L = 58, R = 12, T = 12, B = 26;
  const n = 120;
  const xs = Array.from({ length: n + 1 }, (_, i) => lo + ((hi - lo) * i) / n);
  const atLine = xs.map((S) => g.structures.reduce((t, s) => t + pnlAt(s, S, at, half), 0));
  const exp = xs.map((S) => g.structures.reduce((t, s) => t + held(s, S), 0));
  const all = [...atLine, ...exp, 0];
  let yLo = Math.min(...all), yHi = Math.max(...all); const pad = (yHi - yLo) * 0.08 || 10; yLo -= pad; yHi += pad;
  const x = (S) => L + ((S - lo) / (hi - lo)) * (W - L - R);
  const y = (v) => T + ((yHi - v) / (yHi - yLo)) * (H - T - B);
  const path = (vs) => vs.map((v, i) => `${i ? 'L' : 'M'}${x(xs[i]).toFixed(1)},${y(v).toFixed(1)}`).join('');
  const ticks = []; const raw = (yHi - yLo) / 4; const mag = 10 ** Math.floor(Math.log10(raw)); const st = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw);
  for (let t = Math.ceil(yLo / st) * st; t <= yHi; t += st) ticks.push(t);
  const shorts = [...new Set(g.structures.flatMap((s) => s.short_strikes.map((k) => k.strike)))].sort((a, b) => a - b);
  // strike labels closer than ~34 px step down a row so they don't print over each other
  const labelY = shorts.map((k, i) => (i && x(k) - x(shorts[i - 1]) < 34 ? 1 : 0)).map((row, i, rows) => (row && rows[i - 1] ? 0 : row));
  const simV = g.structures.reduce((t, s) => t + pnlAt(s, sp, at, half), 0);
  const pick = (e) => { const r = e.currentTarget.getBoundingClientRect(); const px = ((e.clientX - r.left) / r.width) * W; const S = lo + ((px - L) / (W - L - R)) * (hi - lo); if (S >= lo && S <= hi) onPick(Number(S.toFixed(2))); };
  return (
    <div className="tb-chart">
      <div className="tb-legend"><span><i className="tb-sw tb-sw-at" />{at > now + 3600e3 ? `On ${day(new Date(at).toISOString().slice(0, 10))}` : 'Today'}</span><span><i className="tb-sw tb-sw-exp" />At expiry</span><span><i className="tb-sw tb-sw-k" />Sold strikes</span></div>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${g.symbol} profit and loss by price`} onClick={pick}>
        {ticks.map((t) => <g key={t}><line x1={L} x2={W - R} y1={y(t)} y2={y(t)} className={t === 0 ? 'tb-zero' : 'tb-grid'} /><text x={L - 6} y={y(t) + 4} textAnchor="end" className="tb-ax">{cad(t)}</text></g>)}
        {shorts.map((k, i) => <g key={k}><line x1={x(k)} x2={x(k)} y1={T} y2={H - B} className="tb-kline" /><text x={x(k)} y={labelY[i] ? T + 10 : H - 8} textAnchor="middle" className="tb-ax">{k}</text></g>)}
        <path d={path(exp)} className="tb-exp" />
        <path d={path(atLine)} className="tb-at" />
        {g.price && <line x1={x(g.price)} x2={x(g.price)} y1={T} y2={H - B} className="tb-now" />}
        <line x1={x(sp)} x2={x(sp)} y1={T} y2={H - B} className="tb-simline" />
        <circle cx={x(sp)} cy={y(simV)} r="5" className="tb-dot" />
        <text x={Math.min(x(sp) + 8, W - R - 90)} y={Math.max(T + 12, y(simV) - 8)} className="tb-dotlab">{money(simV)}</text>
      </svg>
      <div className="tb-small tb-muted">Tap the chart to put the price there. The thin white line is today's price.</div>
    </div>
  );
}

function StructureRow({ s, price, sp, at, now, half }) {
  const pNow = price ? pnlAt(s, price, now, half) : null;
  const pSim = pnlAt(s, sp, at, half);
  const dte = Math.max(0, (closeOf(s.expiry, half) - now) / DAY);
  return (
    <div className={`tb-row${s.staged ? ' tb-staged' : ''}`}>
      <div className="tb-row-main">
        <div className="tb-row-name"><b>{s.label}</b>{s.contracts > 1 ? ` ×${s.contracts}` : ''} {s.staged && <span className="tb-chip tb-chip-staged">Staged</span>}
          <div className="tb-small tb-muted">{s.legs.map((l) => `${l.side === 'long' ? '+' : '−'}${l.strike}${l.type === 'put' ? 'P' : 'C'}`).join(' / ')} · {day(s.expiry)} ({dte < 1 ? `${Math.round(dte * 24)} h` : `${dte.toFixed(1)} d`})</div>
        </div>
        <Fig k={s.credit ? 'Credit' : 'Debit'} v={cad(s.credit || s.debit)} />
        <Fig k="Max loss" v={s.max_loss == null ? 'No limit' : cad(s.max_loss)} cls={s.max_loss == null ? 'tb-neg' : ''} />
        <Fig k="Max gain" v={s.max_gain == null ? 'No limit' : cad(s.max_gain)} />
        <Fig k="Now" v={money(pNow)} cls={sgn(pNow)} />
        <Fig k="Simulated" v={money(pSim)} cls={sgn(pSim)} />
        <Fig k="To sold strikes" v={s.short_strikes.length && price ? s.short_strikes.map((k) => `${k.strike}${k.type === 'put' ? 'P' : 'C'} ${pctS(((price - k.strike) / k.strike) * 100)}`).join(', ') : '—'} />
      </div>
      {s.breakevens?.length > 0 && <div className="tb-small tb-muted">Breakeven at expiry {s.breakevens.map((x) => usd(x, 2)).join(' and ')}{s.iv_assumed ? ' · volatility assumed 50%' : ''}</div>}
      {s.checks?.length > 0 && <div className="tb-checks">{s.checks.map((c, i) => <span key={i} className={`tb-check-chip tb-${c.level}`}>{c.text}</span>)}</div>}
    </div>
  );
}
// His stocks (#477, Dec 15): shares held outright, their own section. No stop and no defined max loss, so they're outside the caps
// above; margin as his rules buy. Cost and price a share in US$ (the quote); the money in the toggle's currency.
function Stocks({ list, tot }) {
  return (
    <section className="tb-card">
      <div className="tb-top">
        <div>
          <div className="tb-h2">Stocks</div>
          <div className="tb-small tb-muted">Shares held outright. No stop and no defined max loss, so they aren't in the caps below.</div>
        </div>
        <div className="tb-und-pnl">
          <div className="tb-small tb-muted">Cost <b className="tb-mono">{cad(tot.cost_basis)}</b>{tot.market_value != null && <> · worth <b className="tb-mono">{cad(tot.market_value)}</b></>}</div>
          <div className="tb-small tb-muted">P&amp;L <b className={`tb-mono ${sgn(tot.pnl_now)}`}>{money(tot.pnl_now)}</b></div>
        </div>
      </div>
      <div className="tb-rows">
        {list.map((x) => {
          // A Toronto-listed one (HYLD, #528): its share price and cost are C$, as quoted; the money beside them as the rest.
          const each = (n) => (x.listed_currency === 'CAD' ? `C$${Number(n).toFixed(2)}` : usd(n, 2));
          return (
          <div key={x.symbol} className="tb-row">
            <div className="tb-row-main">
              <div className="tb-row-name"><b>{x.symbol}</b> <span className="tb-chip">{x.sector}</span>{x.listed_currency === 'CAD' && <span className="tb-chip">TSX</span>}
                <div className="tb-small tb-muted">{x.shares} shares at {each(x.cost)}{x.opened_on ? ` · since ${day(x.opened_on)}` : ''}{x.with_options ? ' · options on it above' : ''}</div>
              </div>
              <Fig k="Cost" v={cad(x.cost_basis)} />
              <Fig k="Last" v={x.price == null ? '—' : each(x.price)} />
              <Fig k="Worth" v={x.market_value == null ? '—' : cad(x.market_value)} />
              <Fig k="P&L" v={money(x.pnl_now)} cls={sgn(x.pnl_now)} />
              <Fig k="Today" v={money(x.pnl_day)} cls={sgn(x.pnl_day)} />
              <Fig k="Max loss" v="Not defined" cls="tb-neg" />
            </div>
            {x.checks?.length > 0 && <div className="tb-checks">{x.checks.map((c, i) => <span key={i} className={`tb-check-chip tb-${c.level}`}>{c.text}</span>)}</div>}
          </div>
          );
        })}
      </div>
    </section>
  );
}

const Fig = ({ k, v, cls = '' }) =><div className="tb-fig"><div className="tb-fig-k">{k}</div><div className={`tb-fig-v tb-mono ${cls}`}>{v}</div></div>;

function Caps({ caps, settings, staged }) {
  const bar = (label, used, limit) => {
    const pct = limit ? Math.min(100, (used / limit) * 100) : 0;
    return <div className="tb-cap" key={label}><div className="tb-cap-k"><span>{label}</span><span className="tb-mono">{cad(used)} / {cad(limit)}</span></div>
      <div className="tb-bar"><div className={`tb-bar-in${used > limit ? ' tb-over' : pct > 80 ? ' tb-near' : ''}`} style={{ width: `${pct}%` }} /></div></div>;
  };
  return (
    <section className="tb-card">
      <div className="tb-h2">Against your caps {staged ? '(with staged)' : '(open only)'}</div>
      <div className="tb-small tb-muted">Max loss, on an account of {cad(caps.account_usd)}: the book {settings.total_pct}%, one position {settings.position_pct}% ({cad(caps.caps.position)}), one underlying {settings.underlying_pct}%, one sector {settings.sector_pct}%.</div>
      <div className="tb-caps">
        {bar('The whole book', caps.total, caps.caps.total)}
        {caps.by_underlying.map((u) => bar(u.symbol, u.used, caps.caps.underlying))}
        {caps.by_sector.map((u) => bar(`${u.sector} (sector)`, u.used, caps.caps.sector))}
      </div>
      {caps.breaches.length > 0 ? <div className="tb-checks">{caps.breaches.map((x, i) => <span key={i} className="tb-check-chip tb-bad">Over the {x.cap} cap: {x.what}{x.used != null ? ` ${cad(x.used)} of ${cad(x.limit)}` : ''}</span>)}</div>
        : <div className="tb-small tb-pos">Inside every cap.</div>}
    </section>
  );
}

function Settings({ b, onSaved }) {
  const s = b.settings;
  const [f, setF] = useState({ account_usd: s.account_usd, total_pct: s.total_pct, position_pct: s.position_pct, underlying_pct: s.underlying_pct, sector_pct: s.sector_pct });
  const [sec, setSec] = useState(Object.fromEntries(b.underlyings.map((g) => [g.symbol, g.sector])));
  const [msg, setMsg] = useState(null);
  const save = () => send('PUT', '/api/options/book/settings', { ...f, sectors: sec }).then((d) => { onSaved(d); setMsg('Saved.'); }).catch((e) => setMsg(e.message));
  const num = (k, label) => <label className="tb-field" key={k}><span>{label}</span><input type="number" value={f[k]} onChange={(e) => setF({ ...f, [k]: e.target.value })} /></label>;
  return (
    <section className="tb-card">
      <div className="tb-h2">Settings</div>
      <div className="tb-fields">{num('account_usd', 'Account (US$)')}{num('total_pct', 'Book cap %')}{num('position_pct', 'Position cap %')}{num('underlying_pct', 'Underlying cap %')}{num('sector_pct', 'Sector cap %')}</div>
      <div className="tb-small tb-muted" style={{ margin: '10px 0 6px' }}>Sectors</div>
      <div className="tb-fields">{Object.keys(sec).map((k) => <label className="tb-field" key={k}><span>{k}</span><input value={sec[k]} onChange={(e) => setSec({ ...sec, [k]: e.target.value })} /></label>)}</div>
      {s.blocks?.length > 0 && <div className="tb-small tb-muted" style={{ marginTop: 10 }}>Blocked: {s.blocks.map((x) => `${x.symbol} until ${day(x.until)} (${x.why})`).join(' · ')}</div>}
      <div style={{ marginTop: 12, display: 'flex', gap: 10, alignItems: 'center' }}><button className="tb-btn tb-btn-gold" onClick={save}>Save</button>{msg && <span className="tb-small tb-muted">{msg}</span>}</div>
    </section>
  );
}

// The spread desk (Dec 6): Vince proposes tickets inside these limits; nothing is placed until you approve it here (or tap it in
// Andrew's chat) and, live, put the order in Wealthsimple yourself at the limit price or better. Paper fills on paper.
const LIMIT_KEYS = ['vol_premium_pct', 'rv_days', 'dte_min', 'dte_max', 'short_otm_pct', 'width_max', 'min_credit_pct', 'max_open', 'max_contracts', 'daily_loss_usd', 'weekly_loss_usd'];
const STATUS = { refused: 'Refused by the rules', proposed: 'Waiting for you', approved: 'Approved: place it in Wealthsimple', declined: 'Declined', cancelled: 'Withdrawn',
  expired: 'Expired', filled: 'Filled', paper_open: 'Paper: open', paper_closed: 'Paper: closed' };

function SpreadDesk() {
  const [v, setV] = useState(null);
  const [err, setErr] = useState(null);
  const [f, setF] = useState(null);
  const [msg, setMsg] = useState(null);
  const [busy, setBusy] = useState(null);
  const [showLog, setShowLog] = useState(false);
  const take = (d) => { setV(d); setErr(null); setF({ ...Object.fromEntries(LIMIT_KEYS.map((k) => [k, d.desk[k] ?? ''])), symbols: (d.desk.symbols || []).join(', '), no_earnings: d.desk.no_earnings, on: d.desk.on, mode: d.desk.mode }); };
  const load = useCallback(() => send('GET', '/api/options/desk').then(take).catch((e) => setErr(e.message)), []);
  useEffect(() => { load(); const t = setInterval(load, 60000); return () => clearInterval(t); }, [load]);
  if (err && !v) return <section className="tb-card tb-err">Spread desk: {err}</section>;
  if (!v || !f) return null;
  const save = (extra = {}) => {
    const body = { ...Object.fromEntries(LIMIT_KEYS.map((k) => [k, f[k] === '' ? null : f[k]])), symbols: String(f.symbols || '').split(/[\s,]+/).filter(Boolean), no_earnings: f.no_earnings, on: f.on, mode: f.mode, ...extra };
    return send('PUT', '/api/options/desk', body).then((d) => { take(d); setMsg('Saved.'); }).catch((e) => setMsg(e.message));
  };
  const act = (id, what) => { setBusy(id); send('POST', `/api/options/tickets/${id}/${what}`).then(load).catch((e) => setMsg(e.message)).finally(() => setBusy(null)); };
  const Ticket = ({ t, buttons }) => (
    <div className="tb-card" style={{ margin: '8px 0', padding: 12 }}>
      <div className="tb-small tb-muted">{t.action === 'close' ? 'Close' : 'Open'} · {t.mode === 'live' ? 'LIVE' : 'paper'} · {STATUS[t.status] || t.status} · by {t.proposed_by || '—'}</div>
      <div style={{ margin: '6px 0' }}>{t.order}</div>
      {t.reason && <div className="tb-small tb-muted">Why: {t.reason}</div>}
      {Array.isArray(t.checks) && t.checks.length > 0 && <div className="tb-small" style={{ marginTop: 6 }}>{t.checks.map((c) => <div key={c.rule} className={c.ok ? 'tb-muted' : 'tb-err'}>{c.ok ? '✓' : '✗'} {c.text}</div>)}</div>}
      {buttons && <div style={{ marginTop: 8, display: 'flex', gap: 8 }}>
        <button className="tb-btn tb-btn-gold" disabled={busy === t.id} onClick={() => act(t.id, 'approve')}>Approve</button>
        <button className="tb-btn" disabled={busy === t.id} onClick={() => act(t.id, 'decline')}>Decline</button></div>}
    </div>
  );
  const num = (k) => <label className="tb-field" key={k}><span>{v.required[k] || (k === 'rv_days' ? 'days of closes for realized volatility' : k)}</span><input type="number" value={f[k]} onChange={(e) => setF({ ...f, [k]: e.target.value })} /></label>;
  return (
    <section className="tb-card">
      <div className="tb-h2">Spread desk (Vince)</div>
      <div className="tb-small tb-muted">Vince proposes; the rules below are checked in code; nothing happens until you approve. Live tickets you place in Wealthsimple yourself, as one order, at the limit or better, that day only.</div>
      <div style={{ display: 'flex', gap: 14, alignItems: 'center', margin: '10px 0' }}>
        <label className="tb-check"><input type="checkbox" checked={!!f.on} onChange={(e) => setF({ ...f, on: e.target.checked })} /> Desk on</label>
        <label className="tb-check"><input type="radio" checked={f.mode === 'paper'} onChange={() => setF({ ...f, mode: 'paper' })} /> Paper</label>
        <label className="tb-check"><input type="radio" checked={f.mode === 'live'} disabled={v.missing.length > 0} onChange={() => setF({ ...f, mode: 'live' })} /> Live</label>
        <span className="tb-small tb-muted">Today {day(v.today)} · realized today {cad(v.realized_today)} · this week {cad(v.realized_week)}</span>
      </div>
      {Object.keys(v.realized_vol || {}).length > 0 && <div className="tb-small tb-muted" style={{ marginBottom: 8 }}>Realized volatility ({v.desk.rv_days || 20} days): {Object.entries(v.realized_vol).map(([k, x]) => `${k} ${x == null ? '—' : `${(x * 100).toFixed(1)}%`}`).join(' · ')}. A spread opens only where the sold strike's implied volatility is above this by at least your premium.</div>}
      {v.missing.length > 0 && <div className="tb-small tb-err" style={{ marginBottom: 8 }}>Nothing opens until these are set: {v.missing.map((m) => m.what).join('; ')}.</div>}
      <div className="tb-fields">
        <label className="tb-field"><span>{v.required.symbols}</span><input value={f.symbols} placeholder="IWM, SPY" onChange={(e) => setF({ ...f, symbols: e.target.value })} /></label>
        {LIMIT_KEYS.map(num)}
      </div>
      <label className="tb-check" style={{ marginTop: 8 }}><input type="checkbox" checked={!!f.no_earnings} onChange={(e) => setF({ ...f, no_earnings: e.target.checked })} /> No earnings before expiry</label>
      <div style={{ marginTop: 10, display: 'flex', gap: 10, alignItems: 'center' }}><button className="tb-btn tb-btn-gold" onClick={() => save()}>Save limits</button>{msg && <span className="tb-small tb-muted">{msg}</span>}</div>

      <div className="tb-h2" style={{ marginTop: 16 }}>Waiting for you ({v.waiting.length})</div>
      {v.waiting.length ? v.waiting.map((t) => <Ticket key={t.id} t={t} buttons />) : <div className="tb-small tb-muted">No tickets today.</div>}
      {v.approved.length > 0 && <><div className="tb-h2" style={{ marginTop: 16 }}>Approved, to place in Wealthsimple</div>{v.approved.map((t) => <Ticket key={t.id} t={t} />)}
        <div className="tb-small tb-muted">Each fills here when its fills come in from Wealthsimple.</div></>}

      <div className="tb-h2" style={{ marginTop: 16 }}>Paper book · realized {cad(v.paper.realized)}</div>
      {v.paper.open.length ? v.paper.open.map((t) => <Ticket key={t.id} t={t} />) : <div className="tb-small tb-muted">No paper positions open.</div>}
      {v.paper.closed.length > 0 && <div className="tb-small" style={{ marginTop: 6 }}>{v.paper.closed.map((t) => <div key={t.id}>{t.symbol} {t.kind?.replace(/_/g, ' ')} {t.expiry}: <b className={sgn(t.realized)}>{money(t.realized)}</b>{t.closed_on ? ` · closed ${day(t.closed_on)}` : ''}</div>)}</div>}

      <button className="tb-link" style={{ marginTop: 12 }} onClick={() => setShowLog((x) => !x)}>{showLog ? 'Hide' : 'Show'} the log ({v.log.length})</button>
      {showLog && v.log.map((t) => <Ticket key={t.id} t={t} />)}
    </section>
  );
}
