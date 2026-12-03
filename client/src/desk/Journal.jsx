// The trading journal (Dec 3): the numbers on every closed trade, what worked and what didn't (by setup, position, stock and
// how long it was held), Moretti's judgement of each day, and every trade with why it was taken.
import { useEffect, useState } from 'react';
import { get, pnl, tone, pct, longDate, nyToday } from './fmt.js';
import { TradeTable } from './PnlCalendar.jsx';

const RANGES = [
  { id: 'all', label: 'All time' },
  { id: 'year', label: 'This year' },
  { id: 'month', label: 'This month' },
  { id: '30', label: 'Last 30 days' },
];
const GROUPS = [
  { id: 'by_setup', label: 'Setup' },
  { id: 'by_structure', label: 'Position' },
  { id: 'by_symbol', label: 'Stock' },
  { id: 'by_hold', label: 'Held' },
];
function rangeQuery(id) {
  const t = nyToday();
  if (id === 'year') return `?from=${t.slice(0, 4)}-01-01`;
  if (id === 'month') return `?from=${t.slice(0, 7)}-01`;
  if (id === '30') return `?from=${new Date(Date.parse(`${t}T12:00:00Z`) - 30 * 864e5).toISOString().slice(0, 10)}`;
  return '';
}

export default function Journal() {
  const [range, setRange] = useState('all');
  const [group, setGroup] = useState('by_setup');
  const [j, setJ] = useState(null);
  const [err, setErr] = useState(null);
  useEffect(() => { get(`/api/trading/journal${rangeQuery(range)}`).then((d) => { setJ(d); setErr(null); }).catch((e) => setErr(e.message)); }, [range]);

  const s = j?.stats;
  const rows = j ? j[group] : [];
  const max = Math.max(1, ...rows.map((r) => Math.abs(r.net)));
  return (
    <div className="dk-page">
      <div className="dk-head">
        <h1 className="dk-h1">Journal</h1>
        <div className="dk-seg" role="group" aria-label="Period">
          {RANGES.map((r) => <button key={r.id} type="button" className={range === r.id ? 'on' : ''} aria-pressed={range === r.id} onClick={() => setRange(r.id)}>{r.label}</button>)}
        </div>
      </div>
      {err && <div className="dk-panel dk-err">Couldn't load the journal: {err}</div>}
      {s && (
        <>
          <div className="dk-tiles">
            <Tile k="Net realized" v={pnl(s.net)} c={tone(s.net)} sub={`${s.trades} closed trade${s.trades === 1 ? '' : 's'}`} />
            <Tile k="Win rate" v={pct(s.win_rate)} sub={`${s.wins} won, ${s.losses} lost`} />
            <Tile k="Profit factor" v={s.profit_factor == null ? '—' : s.profit_factor.toFixed(2)} sub="Won ÷ lost" />
            <Tile k="Per trade" v={pnl(s.expectancy)} c={tone(s.expectancy)} sub="Average result" />
            <Tile k="Average win / loss" c="dk-small" v={<><span className="up">{pnl(s.avg_win)}</span> <span className="dk-faint">/</span> <span className="dn">{pnl(s.avg_loss)}</span></>} />
            <Tile k="Average hold" v={s.avg_hold == null ? '—' : `${s.avg_hold} days`} />
          </div>

          <section className="dk-panel">
            <div className="dk-panel-head">
              <h2 className="dk-h2">What worked</h2>
              <div className="dk-seg" role="group" aria-label="Group by">
                {GROUPS.map((g) => <button key={g.id} type="button" className={group === g.id ? 'on' : ''} aria-pressed={group === g.id} onClick={() => setGroup(g.id)}>{g.label}</button>)}
              </div>
            </div>
            {rows.length ? (
              <div className="dk-bars">
                {rows.map((r) => (
                  <div key={r.label} className="dk-bar-row">
                    <div className="dk-bar-label">{r.label}</div>
                    <div className="dk-bar-track" aria-hidden="true">
                      <div className="dk-bar-mid" />
                      <div className={`dk-bar ${r.net >= 0 ? 'up' : 'dn'}`} style={r.net >= 0 ? { left: '50%', width: `${(r.net / max) * 50}%` } : { right: '50%', width: `${(-r.net / max) * 50}%` }} />
                    </div>
                    <div className={`dk-bar-v dk-num ${tone(r.net)}`}>{pnl(r.net)}</div>
                    <div className="dk-bar-meta">{r.trades} · {pct(r.win_rate)} won</div>
                  </div>
                ))}
              </div>
            ) : <div className="dk-quiet">No closed trades in this period.</div>}
          </section>

          {j.judgements.length > 0 && (
            <section className="dk-panel">
              <h2 className="dk-h2">Moretti's judgements</h2>
              <ul className="dk-judgements">
                {j.judgements.map((x) => (
                  <li key={x.date}>
                    <span className="dk-judge-grade">{x.grade || '·'}</span>
                    <div><div className="dk-judge-date">{longDate(x.date)}</div><p>{x.text}</p></div>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {j.open.length > 0 && (
            <section className="dk-panel">
              <h2 className="dk-h2">Open</h2>
              <TradeTable trades={j.open} open />
            </section>
          )}
          <section className="dk-panel">
            <h2 className="dk-h2">Closed trades</h2>
            {j.closed.length ? <TradeTable trades={j.closed} /> : <div className="dk-quiet">None yet.</div>}
          </section>
        </>
      )}
    </div>
  );
}

function Tile({ k, v, c = '', sub }) {
  return (
    <div className="dk-tile">
      <div className="dk-tile-k">{k}</div>
      <div className={`dk-tile-v dk-num ${c}`}>{v}</div>
      {sub && <div className="dk-tile-s">{sub}</div>}
    </div>
  );
}
