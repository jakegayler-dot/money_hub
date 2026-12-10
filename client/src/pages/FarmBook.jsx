// Grain and cattle as a trader's positions list (Jake, Dec 9: "I was hoping something a bit more like a trading app viewer, where it
// lists my positions : long canola April futures this amount etc, and how the markets have shifted since then"; it replaced the
// sliders of that morning). Andrew works the positions out (GET /api/options/farm -> Andrew /v1/farm-positions, farmPositions.js):
// the bins long at the local bid, each fixed sale contract short at its own price, a basis contract with its futures still open,
// market cattle long and moved by their auction line. Made-up positions sit in the same list (kept on this computer only). C$.
import { useEffect, useMemo, useState } from 'react';
// The farm book's money is CAD; it follows the header's USD/CAD toggle like every other amount (#411).
import { send, cadAmt as plain, pctS, day } from './ccFormat.js';

const STORE = 'mh.farmbook.paper';
const loadPaper = () => { try { return JSON.parse(localStorage.getItem(STORE) || '[]').filter((p) => p && p.commodity); } catch { return []; } };
const sgn = (n) => (n > 0.5 ? 'tb-pos' : n < -0.5 ? 'tb-neg' : '');
const signed = (n) => (n == null || !Number.isFinite(n) ? '—' : `${n > 0.5 ? '+' : ''}${plain(n)}`);
const qty = (n) => Number(n || 0).toLocaleString('en-CA', { maximumFractionDigits: 0 });
const px = (n, unit) => (n == null ? '—' : plain(n, unit === 'head' ? 0 : 2));
const GROUPS = [['grain', 'Grain'], ['cattle', 'Cattle'], ['breeding', 'Breeding stock']];

export default function FarmBook() {
  const [d, setD] = useState(null);
  const [err, setErr] = useState(null);
  const [paper, setPaper] = useState(loadPaper);
  const [adding, setAdding] = useState(false);
  const [showBreeding, setShowBreeding] = useState(false);
  useEffect(() => {
    const load = () => send('GET', '/api/options/farm').then((x) => { setD(x); setErr(null); }).catch((e) => setErr(e.message));
    load(); const t = setInterval(load, 5 * 60000); return () => clearInterval(t);
  }, []);
  useEffect(() => { localStorage.setItem(STORE, JSON.stringify(paper)); }, [paper]);

  // the last price of each commodity, for the made-up positions
  const lastOf = useMemo(() => {
    const m = new Map();
    for (const r of d?.rows || []) if (r.side === 'long' && r.last != null && !m.has(r.commodity)) m.set(r.commodity, { last: r.last, unit: r.unit, group: r.group });
    return m;
  }, [d]);

  if (err && !d) return <section className="fb"><h2 className="fb-h2">Grain and cattle</h2><div className="tb-card tb-err">Couldn't load the positions: {err}</div></section>;
  if (!d) return <section className="fb"><h2 className="fb-h2">Grain and cattle</h2><div className="tb-card tb-muted">Loading positions…</div></section>;

  const paperRows = paper.map((p) => {
    const l = lastOf.get(p.commodity);
    const s = p.side === 'short' ? -1 : 1;
    return { id: p.id, paper: true, group: l?.group || 'grain', commodity: p.commodity, side: p.side, what: 'Made up', qty: p.qty, unit: l?.unit || 'bu',
      entry: { price: p.price, how: 'your price' }, last: l?.last ?? null, value: l ? p.qty * (p.side === 'short' ? p.price : l.last) : null,
      pnl: l ? s * p.qty * (l.last - p.price) : null, move: {}, trail: [] };
  });
  const paperPnl = paperRows.reduce((t, r) => t + (r.pnl || 0), 0);
  const t = d.totals || {};

  return (
    <section className="fb">
      <div className="tb-top">
        <div>
          <h2 className="fb-h2">Grain and cattle</h2>
          <div className="tb-muted tb-small">Every elevator contract is a short in the futures month it's priced off; the unpriced grain in the bins rides the nearby month, valued at the local bid; the herd is long. Futures: ICE canola settles, CBOT oats (in C$); barley has no futures market, so it and wheat move with the local cash bids{d.history?.bids_from ? ` (kept since ${day(d.history.bids_from)})` : ''} and the weekly auctions{d.history?.auctions_from ? ` (since ${day(d.history.auctions_from)})` : ''}. C$.</div>
        </div>
        <div className="tb-top-r">
          <button className="tb-btn" onClick={() => setAdding((v) => !v)}>{adding ? 'Close' : '+ Made-up position'}</button>
        </div>
      </div>

      <div className="tb-stats">
        <Stat k="Book value" v={plain(t.value)} sub="bins and herd at market, plus what the contracts are ahead" />
        <Stat k="P&L since entry" v={signed(t.pnl)} cls={sgn(t.pnl)} sub="from the first price kept for each" />
        <Stat k="This week" v={signed(t.w)} cls={sgn(t.w)} sub={`this month ${signed(t.m)}`} />
        <Stat k="Made up" v={paperRows.length ? signed(paperPnl) : '—'} cls={paperRows.length ? sgn(paperPnl) : ''} sub={paperRows.length ? `${paperRows.length} position${paperRows.length > 1 ? 's' : ''} at today's prices` : 'none: try one'} />
      </div>

      {adding && <PaperForm lastOf={lastOf} onAdd={(p) => { setPaper((a) => [...a, p]); setAdding(false); }} />}

      <div className="tb-card fb-table">
        <div className="fb-tr fb-th">
          <span>Position</span><span className="fb-r">Qty</span><span className="fb-r">Entry</span><span className="fb-r">Last</span>
          <span className="fb-r fb-hide">1W</span><span className="fb-r fb-hide">1M</span><span className="fb-r fb-hide">Since entry</span><span className="fb-r fb-hide">Value</span><span className="fb-r">P&amp;L</span><span className="fb-hide" />
        </div>
        {GROUPS.map(([g, label]) => {
          // a made-up position sits with its own commodity, above that commodity's net line
          const rows = d.rows.filter((r) => r.group === g);
          for (const pr of paperRows.filter((r) => r.group === g)) {
            const at = rows.findIndex((r) => r.side === 'net' && r.commodity === pr.commodity);
            const last = at >= 0 ? at : rows.map((r) => r.commodity).lastIndexOf(pr.commodity) + 1 || rows.length;
            rows.splice(last, 0, pr);
          }
          if (!rows.length) return null;
          if (g === 'breeding' && !showBreeding) {
            const v = rows.reduce((a, r) => a + (r.value || 0), 0);
            return <button key={g} className="fb-group fb-fold" onClick={() => setShowBreeding(true)}>{label} · {qty(rows.reduce((a, r) => a + r.qty, 0))} head · {plain(v)} at your own figures, not marked to market ›</button>;
          }
          return (
            <div key={g}>
              <div className="fb-group">{label}</div>
              {rows.map((r) => (r.side === 'net' ? <NetRow key={r.id} r={r} /> : <Row key={r.id} r={r} onDrop={r.paper ? () => setPaper((a) => a.filter((p) => p.id !== r.id)) : null} />))}
            </div>
          );
        })}
      </div>
      {d.futures_missing?.length > 0 && <div className="tb-small tb-muted">No futures yet for: {d.futures_missing.join('; ')}</div>}
      {d.missing?.length > 0 && <div className="tb-small tb-muted">Not read this time: {d.missing.join('; ')}</div>}
    </section>
  );
}

function Stat({ k, v, sub, cls = '' }) {
  return <div className="tb-stat"><div className="tb-stat-k">{k}</div><div className={`tb-stat-v tb-mono ${cls}`}>{v}</div>{sub && <div className="tb-stat-s">{sub}</div>}</div>;
}

// A market move, coloured by what it does to this position (a rise hurts a short).
function Move({ m, side }) {
  if (!m) return <span className="fb-r tb-muted fb-hide">—</span>;
  const eff = side === 'short' ? -m.pct : m.pct;
  return <span className={`fb-r tb-mono fb-hide ${side === 'basis' ? '' : sgn(eff * 100)}`}>{pctS(m.pct)}</span>;
}

function Row({ r, onDrop }) {
  const badge = r.paper ? 'fb-b-paper' : r.side === 'short' ? 'fb-b-short' : r.side === 'basis' ? 'fb-b-basis' : 'fb-b-long';
  return (
    <div className={`fb-tr ${r.paper ? 'fb-paper' : ''}`}>
      <span className="fb-pos">
        <span className={`fb-badge ${badge}`}>{r.side === 'basis' ? 'BASIS' : r.side.toUpperCase()}</span>
        <span><b>{r.commodity}{r.contract ? <span className="fb-month" title={r.month_how || ''}> {r.contract}</span> : null}</b><span className="fb-what">{r.what}{r.ends ? ` · by ${day(r.ends)}` : ''}{r.note ? ` · ${r.note}` : ''}
          {onDrop && <> · <button className="tb-link" onClick={onDrop}>remove</button></>}</span></span>
      </span>
      <span className="fb-r tb-mono">{qty(r.qty)} <span className="tb-muted">{r.unit}</span></span>
      <span className="fb-r tb-mono" title={r.entry ? `${r.entry.how}${r.entry.date ? `, ${r.entry.date}` : ''}` : ''}>{r.entry ? px(r.entry.price, r.unit) : '—'}{r.entry?.date && <span className="fb-sub">{day(r.entry.date)}</span>}</span>
      <span className="fb-r tb-mono" title={r.last_how || ''}>{px(r.last, r.unit)}</span>
      <Move m={r.move?.w} side={r.side} />
      <Move m={r.move?.m} side={r.side} />
      <Move m={r.paper ? null : r.move?.since} side={r.side} />
      <span className="fb-r tb-mono fb-hide">{r.value != null ? plain(r.value) : '—'}</span>
      <span className={`fb-r tb-mono fb-pnl ${sgn(r.pnl)}`}>{r.pnl != null ? signed(r.pnl) : '—'}</span>
      <span className="fb-hide"><Spark pts={r.trail} side={r.side} /></span>
    </div>
  );
}

function NetRow({ r }) {
  return (
    <div className="fb-net">
      Net {r.net_side} {qty(Math.abs(r.qty))} {r.unit}{r.hedged_pct != null ? ` · ${r.hedged_pct}% sold ahead at a fixed price` : ''}{r.exposure ? ` · moves ${plain(Math.abs(r.qty))} for each $1/${r.unit}` : ''}
    </div>
  );
}

function Spark({ pts = [], side }) {
  if (pts.length < 2) return null;
  const W = 84, H = 24; const lo = Math.min(...pts); const hi = Math.max(...pts); const span = hi - lo || 1;
  const path = pts.map((p, i) => `${i ? 'L' : 'M'}${((i / (pts.length - 1)) * W).toFixed(1)},${(H - 2 - ((p - lo) / span) * (H - 4)).toFixed(1)}`).join('');
  const up = pts.at(-1) >= pts[0];
  const good = side === 'short' ? !up : up;
  return <svg className="fb-spark" viewBox={`0 0 ${W} ${H}`} aria-hidden="true"><path d={path} className={good ? 'fb-spark-up' : 'fb-spark-dn'} /></svg>;
}

function PaperForm({ lastOf, onAdd }) {
  const names = [...lastOf.keys()];
  const [commodity, setC] = useState(names[0] || '');
  const [side, setSide] = useState('short');
  const [q, setQ] = useState('');
  const l = lastOf.get(commodity);
  const [p, setP] = useState(l ? String(l.last) : '');
  useEffect(() => { const x = lastOf.get(commodity); if (x) setP(String(x.last)); }, [commodity]); // eslint-disable-line react-hooks/exhaustive-deps
  const ok = commodity && Number(q) > 0 && Number(p) > 0;
  return (
    <div className="tb-card fb-form">
      <div className="tb-small tb-muted">A position to try: sell some ahead (short) or buy some in (long) at a price. It sits in the list against today's price, stays on this computer, and never becomes a contract.</div>
      <div className="tb-fields">
        <label className="tb-field">What<select value={commodity} onChange={(e) => setC(e.target.value)}>{names.map((n) => <option key={n} value={n}>{n}</option>)}</select></label>
        <label className="tb-field">Side<select value={side} onChange={(e) => setSide(e.target.value)}><option value="short">Short: sell ahead</option><option value="long">Long: buy in</option></select></label>
        <label className="tb-field">Quantity ({l?.unit || ''})<input type="number" min="0" value={q} onChange={(e) => setQ(e.target.value)} /></label>
        <label className="tb-field">Price ($/{l?.unit || 'unit'})<input type="number" min="0" step="0.01" value={p} onChange={(e) => setP(e.target.value)} /></label>
        <button className="tb-btn tb-btn-gold fb-add" disabled={!ok} onClick={() => onAdd({ id: `p${Date.now()}`, commodity, side, qty: Number(q), price: Number(p) })}>Add</button>
      </div>
    </div>
  );
}
