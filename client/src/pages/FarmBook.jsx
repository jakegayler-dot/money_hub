// Grain and cattle on the Trading book (Jake, Dec 9: "I want my trading view to show a hypothetical position on holdings and
// contracts of grain and cattle"). Every commodity he holds, with the open sale contracts against it, priced at whatever he
// slides it to; plus made-up positions (sell some ahead at a price, buy some in) laid over the real ones to see what they'd do.
// Made-up positions stay on this computer (localStorage) and are never saved as contracts. Money in CAD, as the farm's is.
import { useEffect, useMemo, useState } from 'react';
import { send, plain, pctS } from './ccFormat.js';
import { farmLines, valueLine, farmTotals } from './farmBook.js';

const STORE = 'mh.farmbook.whatif';
const KIND_NAME = { grain: 'Grain', cattle: 'Market cattle', forage: 'Forage', breeding: 'Breeding stock' };
const sgn = (n) => (n > 0.5 ? 'tb-pos' : n < -0.5 ? 'tb-neg' : '');
const signed = (n) => (n == null || !Number.isFinite(n) ? '—' : `${n > 0.5 ? '+' : ''}${plain(n)}`);
const per = (l) => (l.unit === 'head' ? 0 : 2);
const unitP = (l, p) => `${plain(p, per(l))}/${l.unit}`;
const qty = (n) => Number(n || 0).toLocaleString('en-CA', { maximumFractionDigits: 0 });
const loadIfs = () => { try { return JSON.parse(localStorage.getItem(STORE) || '[]'); } catch { return []; } };

export default function FarmBook() {
  const [data, setData] = useState(null);
  const [err, setErr] = useState(null);
  const [px, setPx] = useState({});            // line key -> price he set
  const [move, setMove] = useState({ grain: 0, cattle: 0 }); // % for every line of that kind
  const [ifs, setIfs] = useState(loadIfs);
  const [breeding, setBreeding] = useState(false);
  const [adding, setAdding] = useState(false);

  useEffect(() => {
    Promise.all([send('GET', '/api/inventory'), send('GET', '/api/contracts?status=open')])
      .then(([inv, cons]) => { setData(farmLines(inv.groups || [], cons || [])); setErr(null); })
      .catch((e) => setErr(e.message));
  }, []);
  useEffect(() => { localStorage.setItem(STORE, JSON.stringify(ifs)); }, [ifs]);

  const lines = data || [];
  const shown = useMemo(() => lines.filter((l) => breeding || l.kind !== 'breeding'), [lines, breeding]);
  const simOf = (l) => (px[l.key] != null ? px[l.key] : l.price == null ? null : l.price * (1 + (move[l.kind === 'grain' ? 'grain' : 'cattle'] || 0) / 100));
  const sims = Object.fromEntries(shown.map((l) => [l.key, simOf(l)]));
  const tot = farmTotals(shown, sims, ifs);
  const liveIfs = ifs.filter((w) => shown.some((l) => l.key === w.key));
  const touched = Object.keys(px).length > 0 || move.grain || move.cattle;

  if (err && !data) return <div className="tb-card tb-err">Couldn't load grain and cattle: {err}</div>;
  if (!data) return <div className="tb-card tb-muted">Loading grain and cattle…</div>;
  if (!lines.length) return null;

  return (
    <section className="fb">
      <div className="tb-top">
        <div>
          <h2 className="fb-h2">Grain and cattle</h2>
          <div className="tb-muted tb-small">What's in the bins and the herd, and what's sold ahead, at the prices Quarter Section and the cattle manager last sent · C$ · slide a price, or make up a position to see what it would do</div>
        </div>
        <div className="tb-top-r">
          <label className="tb-check"><input type="checkbox" checked={breeding} onChange={(e) => setBreeding(e.target.checked)} /> Include breeding stock</label>
          <button className="tb-btn tb-btn-gold" onClick={() => setAdding((v) => !v)}>{adding ? 'Close' : 'Make up a position'}</button>
        </div>
      </div>

      <div className="tb-stats">
        <Stat k="Worth today" v={plain(tot.today)} sub="contracts at their price, the rest at today's" />
        <Stat k="At your prices" v={plain(tot.real)} sub={touched ? signed(tot.change) + ' from today' : 'slide a price below'} cls={touched ? sgn(tot.change) : ''} />
        <Stat k="With made-up positions" v={liveIfs.length ? plain(tot.with_ifs) : '—'} cls={liveIfs.length ? sgn(tot.ifs_change) : ''}
          sub={liveIfs.length ? `${signed(tot.ifs_change)} against holding as you are` : 'none yet'} />
        <Stat k="Moves with the market" v={exposureWords(shown, ifs)} sub="what a 10% move in every price is worth to you" />
      </div>

      {adding && <WhatIfForm lines={shown} onAdd={(w) => { setIfs((a) => [...a, w]); setAdding(false); }} />}

      <div className="tb-card tb-sim">
        {['grain', 'cattle'].map((k) => (
          <div className="tb-sim-row" key={k}>
            <span className="tb-lab">{k === 'grain' ? 'All grain' : 'All cattle'}</span>
            <input type="range" min="-40" max="40" step="0.5" value={move[k]} aria-label={`Move every ${k} price by a percentage`}
              onChange={(e) => { setMove((m) => ({ ...m, [k]: Number(e.target.value) })); setPx((p) => Object.fromEntries(Object.entries(p).filter(([key]) => (lines.find((l) => l.key === key)?.kind === 'grain') !== (k === 'grain')))); }} />
            <b className={`tb-mono ${sgn(move[k] * 100)}`}>{pctS(move[k])}</b>
          </div>
        ))}
        <div className="tb-sim-foot"><span className="tb-muted tb-small">Each commodity has its own slider below; a fixed contract keeps its price, a basis contract moves with the market.</span>
          {touched && <button className="tb-link" onClick={() => { setPx({}); setMove({ grain: 0, cattle: 0 }); }}>Back to today's prices</button>}</div>
      </div>

      {shown.map((l) => (
        <Line key={l.key} l={l} sim={simOf(l)} setSim={(v) => setPx((p) => ({ ...p, [l.key]: v }))} ifs={ifs}
          drop={(i) => setIfs((a) => a.filter((w) => w.id !== i))} />
      ))}
    </section>
  );
}

function exposureWords(lines, ifs) {
  const ex = lines.reduce((t, l) => t + (l.price ? valueLine(l, l.price, ifs).exposure * l.price * 0.1 : 0), 0);
  return `±${plain(ex)}`;
}

function Stat({ k, v, sub, cls = '' }) {
  return <div className="tb-stat"><div className="tb-stat-k">{k}</div><div className={`tb-stat-v tb-mono ${cls}`}>{v}</div>{sub && <div className="tb-stat-s">{sub}</div>}</div>;
}

function Line({ l, sim, setSim, ifs, drop }) {
  const now = l.price;
  if (now == null) return <section className="tb-card"><b>{l.commodity}</b> <span className="tb-muted tb-small">· {qty(l.on_hand)} {l.unit}, no price sent yet, so it can't be simulated</span></section>;
  const sp = sim ?? now;
  const lo = now * 0.6; const hi = now * 1.4;
  const real = valueLine(l, sp);
  const mine = ifs.filter((w) => w.key === l.key);
  const withIfs = valueLine(l, sp, ifs);
  const today = valueLine(l, now).value;
  const movePct = ((sp - now) / now) * 100;
  return (
    <section className="tb-card tb-und">
      <div className="tb-und-head">
        <div>
          <span className="fb-name">{l.commodity}</span> <span className="tb-chip">{KIND_NAME[l.kind]}</span>
          <div className="tb-small tb-muted">{qty(l.on_hand)} {l.unit} on hand · {unitP(l, now)} today · {Math.round(real.priced_pct)}% sold ahead at a fixed price{l.no_inventory ? ' · not in the inventory Money Hub has' : ''}</div>
        </div>
        <div className="tb-und-pnl">
          <div className="tb-small tb-muted">Today <b className="tb-mono">{plain(today)}</b></div>
          <div className="tb-small tb-muted">At {unitP(l, sp)} <b className={`tb-mono ${sgn(real.value - today)}`}>{plain(real.value)}</b> <span className={sgn(real.value - today)}>{signed(real.value - today)}</span></div>
          {mine.length > 0 && <div className="tb-small tb-muted">With made-up <b className={`tb-mono ${sgn(withIfs.value - real.value)}`}>{plain(withIfs.value)}</b> <span className={sgn(withIfs.value - real.value)}>{signed(withIfs.value - real.value)}</span></div>}
        </div>
      </div>
      <div className="tb-slider">
        <input type="range" min={lo} max={hi} step={l.unit === 'head' ? 10 : 0.05} value={sp} onChange={(e) => setSim(Number(e.target.value))} aria-label={`${l.commodity} price`} />
        <div className="tb-slider-r"><b className="tb-mono">{unitP(l, sp)}</b> <span className={`tb-small ${sgn(movePct * 100)}`}>{pctS(movePct)}</span></div>
      </div>
      <ValueChart l={l} ifs={mine} sp={sp} lo={lo} hi={hi} onPick={setSim} />
      <div className="tb-rows">
        <Row name="Open, not sold" sub="worth whatever the market pays" figs={[['Amount', `${qty(real.open)} ${l.unit}`], ['Worth', plain(real.open * sp)]]} />
        {real.contracts.map((c) => (
          <Row key={c.id} name={`${c.counterparty || 'Contract'}${c.basis ? ' · basis' : ''}`}
            sub={c.basis ? 'basis contract: the futures part isn\'t set, so it moves with the market' : `fixed${c.ends ? `, deliver by ${c.ends}` : ''}`}
            figs={[['Amount', `${qty(c.quantity)} ${l.unit}`], ['Price', unitP(l, c.basis ? c.price + (sp - now) : c.price)],
              ['Worth', plain(c.quantity * (c.basis ? c.price + (sp - now) : c.price))],
              ['Vs the market', c.vs_market == null ? 'moves with it' : <span className={sgn(c.vs_market)}>{signed(c.vs_market)}</span>]]} />
        ))}
        {withIfs.sold.map((w) => (
          <Row key={w.id} made name={`Made up: sell ${qty(w.quantity)} ${l.unit} ahead`} onDrop={() => drop(w.id)}
            sub={w.short > 0 ? `only ${qty(w.filled)} ${l.unit} is open to sell; the other ${qty(w.short)} isn't counted` : 'a price locked now, delivered later'}
            figs={[['Price', unitP(l, Number(w.price))], ['Worth', plain(w.filled * Number(w.price))], ['Vs the market', <span className={sgn(w.vs_market)}>{signed(w.vs_market)}</span>]]} />
        ))}
        {withIfs.bought.map((w) => (
          <Row key={w.id} made name={`Made up: buy ${qty(w.quantity)} ${l.unit}`} onDrop={() => drop(w.id)} sub="held at the market, less what it cost"
            figs={[['Cost', unitP(l, Number(w.price))], ['Paid', plain(Number(w.quantity) * Number(w.price))], ['Gain or loss', <span className={sgn(w.pnl)}>{signed(w.pnl)}</span>]]} />
        ))}
      </div>
    </section>
  );
}

function Row({ name, sub, figs, made, onDrop }) {
  return (
    <div className={`tb-row ${made ? 'fb-made' : ''}`}>
      <div className="fb-row-main">
        <div className="tb-row-name"><b>{name}</b><div className="tb-small tb-muted">{sub}</div>
          {onDrop && <button className="tb-link" onClick={onDrop}>Take it off</button>}</div>
        {figs.map(([k, v]) => <div key={k} className="tb-fig"><div className="tb-fig-k">{k}</div><div className="tb-fig-v tb-mono">{v}</div></div>)}
      </div>
    </div>
  );
}

// What the line is worth across prices: as held (white) and with the made-up positions (gold), today's price and his marked.
function ValueChart({ l, ifs, sp, lo, hi, onPick }) {
  const W = 760, H = 170, L = 70, R = 12, T = 10, B = 24, n = 60;
  const xs = Array.from({ length: n + 1 }, (_, i) => lo + ((hi - lo) * i) / n);
  const a = xs.map((p) => valueLine(l, p).value);
  const b = ifs.length ? xs.map((p) => valueLine(l, p, ifs).value) : null;
  const all = [...a, ...(b || [])];
  let ymin = Math.min(...all); let ymax = Math.max(...all);
  if (ymax - ymin < 1) { ymax += 1; ymin -= 1; }
  const X = (p) => L + ((p - lo) / (hi - lo)) * (W - L - R);
  const Y = (v) => T + (1 - (v - ymin) / (ymax - ymin)) * (H - T - B);
  const path = (vals) => vals.map((v, i) => `${i ? 'L' : 'M'}${X(xs[i]).toFixed(1)},${Y(v).toFixed(1)}`).join('');
  const pick = (e) => { const r = e.currentTarget.getBoundingClientRect(); const x = ((e.clientX - r.left) / r.width) * W; onPick(Math.min(hi, Math.max(lo, lo + ((x - L) / (W - L - R)) * (hi - lo)))); };
  const ticks = [ymin, (ymin + ymax) / 2, ymax];
  const atV = (ifs.length ? valueLine(l, sp, ifs) : valueLine(l, sp)).value;
  return (
    <div className="tb-chart">
      <div className="tb-legend"><span><i className="tb-sw fb-sw-held" /> As you hold it</span>{b && <span><i className="tb-sw tb-sw-at" /> With made-up positions</span>}<span className="tb-muted">tap to set the price</span></div>
      <svg viewBox={`0 0 ${W} ${H}`} onClick={pick} role="img" aria-label={`${l.commodity}: value across prices`}>
        {ticks.map((t, i) => <g key={i}><line className="tb-grid" x1={L} x2={W - R} y1={Y(t)} y2={Y(t)} /><text className="tb-ax" x={L - 6} y={Y(t) + 4} textAnchor="end">{plain(t / 1000, 0)}k</text></g>)}
        {[lo, l.price, hi].map((p, i) => <text key={i} className="tb-ax" x={X(p)} y={H - 6} textAnchor={i === 0 ? 'start' : i === 2 ? 'end' : 'middle'}>{plain(p, per(l))}</text>)}
        <line className="tb-now" x1={X(l.price)} x2={X(l.price)} y1={T} y2={H - B} />
        <path d={path(a)} className="fb-held" />
        {b && <path d={path(b)} className="tb-at" />}
        <line className="tb-simline" x1={X(sp)} x2={X(sp)} y1={T} y2={H - B} />
        <circle className="tb-dot" cx={X(sp)} cy={Y(atV)} r="5" />
      </svg>
    </div>
  );
}

function WhatIfForm({ lines, onAdd }) {
  const priced = lines.filter((l) => l.price != null);
  const [key, setKey] = useState(priced[0]?.key || '');
  const l = priced.find((x) => x.key === key);
  const [side, setSide] = useState('sell');
  const [q, setQ] = useState('');
  const [p, setP] = useState('');
  useEffect(() => { if (l) setP(String(l.price)); }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  const ok = l && Number(q) > 0 && Number(p) > 0;
  return (
    <div className="tb-card fb-form">
      <div className="tb-small tb-muted">A position to try out. It stays on this computer and never becomes a contract or an entry.</div>
      <div className="tb-fields">
        <label className="tb-field">What<select value={key} onChange={(e) => setKey(e.target.value)}>{priced.map((x) => <option key={x.key} value={x.key}>{x.commodity} ({x.unit})</option>)}</select></label>
        <label className="tb-field">Do<select value={side} onChange={(e) => setSide(e.target.value)}><option value="sell">Sell ahead (a contract)</option><option value="buy">Buy in</option></select></label>
        <label className="tb-field">How many {l?.unit}<input type="number" min="0" value={q} onChange={(e) => setQ(e.target.value)} /></label>
        <label className="tb-field">At {l ? `$/${l.unit}` : 'price'}<input type="number" min="0" step="0.01" value={p} onChange={(e) => setP(e.target.value)} /></label>
      </div>
      {l && <div className="tb-small tb-muted">Today's price {unitP(l, l.price)}{side === 'sell' ? ` · ${qty(valueLine(l, l.price).open)} ${l.unit} open to sell` : ''}</div>}
      <div><button className="tb-btn tb-btn-gold" disabled={!ok} onClick={() => onAdd({ id: `w${Date.now()}`, key, side, quantity: Number(q), price: Number(p) })}>Add it</button></div>
    </div>
  );
}
