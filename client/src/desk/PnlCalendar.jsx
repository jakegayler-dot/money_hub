// The P&L calendar (Dec 3): each trading day's realized P&L and the change in unrealized at its close, a week to a row, and
// the day itself below: what filled, what closed and why, what was held at the close, and Moretti's judgement.
import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { get, pnl, money, tone, longDate, time, instrument, held, price, nyToday } from './fmt.js';

const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'];
const addMonth = (m, k) => { const [y, mo] = m.split('-').map(Number); const d = new Date(Date.UTC(y, mo - 1 + k, 1)); return d.toISOString().slice(0, 7); };
const monthName = (m) => new Date(`${m}-15T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });

/** The month's weekdays as weeks of five: each cell an ISO date or null. */
function weeksOf(m) {
  const [y, mo] = m.split('-').map(Number);
  const last = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  const weeks = [];
  let row = null;
  for (let d = 1; d <= last; d += 1) {
    const dt = new Date(Date.UTC(y, mo - 1, d));
    const wd = dt.getUTCDay(); // 0 Sun … 6 Sat
    if (wd === 0 || wd === 6) continue;
    if (!row || wd === 1) { row = [null, null, null, null, null]; weeks.push(row); }
    row[wd - 1] = dt.toISOString().slice(0, 10);
  }
  return weeks;
}

export default function PnlCalendar() {
  const [params, setParams] = useSearchParams();
  const today = nyToday();
  const month = /^\d{4}-\d{2}$/.test(params.get('month') || '') ? params.get('month') : today.slice(0, 7);
  const [cal, setCal] = useState(null);
  const [err, setErr] = useState(null);
  const [picked, setPicked] = useState(params.get('day'));
  const [day, setDay] = useState(null);

  useEffect(() => { setCal(null); get(`/api/trading/calendar?month=${month}`).then((d) => { setCal(d); setErr(null); }).catch((e) => setErr(e.message)); }, [month]);
  const byDate = useMemo(() => Object.fromEntries((cal?.days || []).map((d) => [d.date, d])), [cal]);
  // The day shown: the one picked, else the latest in the month with anything in it.
  const shown = picked && picked.startsWith(month) ? picked : (cal?.days || []).filter((d) => d.date <= today).at(-1)?.date || null;
  useEffect(() => { if (!shown) { setDay(null); return; } setDay(null); get(`/api/trading/day/${shown}`).then(setDay).catch(() => setDay(null)); }, [shown]);

  const go = (k) => { setPicked(null); setParams({ month: addMonth(month, k) }); };
  const pick = (d) => { setPicked(d); setParams({ month, day: d }); };
  const scale = Math.max(1, ...(cal?.days || []).map((d) => Math.abs(d.pnl)));
  const weeks = weeksOf(month);

  return (
    <div className="dk-page">
      <div className="dk-head">
        <div className="dk-monthnav">
          <button type="button" className="dk-arrow" aria-label="Month before" onClick={() => go(-1)}>‹</button>
          <h1 className="dk-h1">{monthName(month)}</h1>
          <button type="button" className="dk-arrow" aria-label="Month after" onClick={() => go(1)} disabled={month >= today.slice(0, 7)}>›</button>
        </div>
        {cal && (
          <dl className="dk-sum">
            <div><dt>Month</dt><dd className={`dk-num ${tone(cal.totals.pnl)}`}>{pnl(cal.totals.pnl)}</dd></div>
            <div><dt>Realized</dt><dd className={`dk-num ${tone(cal.totals.realized)}`}>{pnl(cal.totals.realized)}</dd></div>
            <div><dt>Days up / down</dt><dd className="dk-num">{cal.totals.green} / {cal.totals.red}</dd></div>
          </dl>
        )}
      </div>
      {err && <div className="dk-panel dk-err">Couldn't load the calendar: {err}</div>}

      <div className="dk-cal" role="grid" aria-label={`P&L, ${monthName(month)}`}>
        <div className="dk-cal-row dk-cal-dow" role="row">
          {WEEKDAYS.map((w) => <div key={w} role="columnheader">{w}</div>)}
          <div role="columnheader">Week</div>
        </div>
        {weeks.map((w, i) => {
          const wk = w.reduce((a, d) => a + (d && byDate[d] ? byDate[d].pnl : 0), 0);
          const any = w.some((d) => d && byDate[d]);
          return (
            <div key={i} className="dk-cal-row" role="row">
              {w.map((d, j) => {
                if (!d) return <div key={j} className="dk-cell dk-cell-off" role="gridcell" />;
                const x = byDate[d];
                const a = x ? Math.min(1, Math.abs(x.pnl) / scale) : 0;
                const cls = `dk-cell${x ? ` ${tone(x.pnl)}` : ''}${d === shown ? ' sel' : ''}${d === today ? ' today' : ''}${d > today ? ' future' : ''}`;
                return (
                  <button key={j} type="button" role="gridcell" className={cls} style={{ '--a': (0.1 + a * 0.38).toFixed(2) }}
                    onClick={() => pick(d)} disabled={d > today} aria-label={`${longDate(d)}${x ? `: ${pnl(x.pnl)}` : ''}`}>
                    <span className="dk-cell-top"><span className="dk-cell-d">{Number(d.slice(8))}</span>{x?.grade && <span className="dk-grade">{x.grade}</span>}</span>
                    {x && (
                      <>
                        <span className={`dk-cell-pnl ${tone(x.pnl)}`}>{pnl(x.pnl)}</span>
                        <span className="dk-cell-parts">
                          <span>Realized <b className={tone(x.realized)}>{pnl(x.realized)}</b></span>
                          <span>Unrealized <b className={tone(x.unrealized_change)}>{x.unrealized_change == null ? '—' : pnl(x.unrealized_change)}</b></span>
                        </span>
                      </>
                    )}
                  </button>
                );
              })}
              <div className={`dk-cell dk-week ${any ? tone(wk) : ''}`} role="gridcell">{any ? pnl(wk) : ''}</div>
            </div>
          );
        })}
      </div>

      {cal && !cal.days.length && <div className="dk-panel dk-quiet">Nothing traded in {monthName(month)}.</div>}
      {day && <DayPanel d={day} />}
    </div>
  );
}

function DayPanel({ d }) {
  return (
    <section className="dk-day" aria-label={longDate(d.date)}>
      <div className="dk-day-head">
        <h2 className="dk-h2">{longDate(d.date)}</h2>
        <dl className="dk-sum">
          <div><dt>Day</dt><dd className={`dk-num ${tone(d.pnl)}`}>{pnl(d.pnl)}</dd></div>
          <div><dt>Realized</dt><dd className={`dk-num ${tone(d.realized)}`}>{pnl(d.realized)}</dd></div>
          <div><dt>Unrealized change</dt><dd className={`dk-num ${tone(d.unrealized_change)}`}>{d.unrealized_change == null ? '—' : pnl(d.unrealized_change)}</dd></div>
          <div><dt>Open P&amp;L at the close</dt><dd className={`dk-num ${tone(d.unrealized)}`}>{d.unrealized == null ? '—' : pnl(d.unrealized)}</dd></div>
        </dl>
      </div>

      {d.judgement && (
        <div className="dk-judge">
          {d.judgement.grade && <span className="dk-judge-grade">{d.judgement.grade}</span>}
          <div>
            <p>{d.judgement.text}</p>
            {d.judgement.by && <div className="dk-faint">{d.judgement.by}</div>}
          </div>
        </div>
      )}

      {d.closed.length > 0 && (
        <div className="dk-panel">
          <h3 className="dk-h3">Closed</h3>
          <TradeTable trades={d.closed} />
        </div>
      )}
      {d.opened.length > 0 && (
        <div className="dk-panel">
          <h3 className="dk-h3">Opened</h3>
          <TradeTable trades={d.opened} open />
        </div>
      )}
      {d.fills.length > 0 && (
        <div className="dk-panel">
          <h3 className="dk-h3">Fills</h3>
          <div className="dk-scroll"><table className="dk-table">
            <thead><tr><th>Time</th><th>Instrument</th><th>Side</th><th className="r">Qty</th><th className="r">Price</th><th className="r">Fees</th></tr></thead>
            <tbody>{d.fills.map((f) => (
              <tr key={f.id}><td className="dk-mono">{time(f.filled_at)}</td><td>{instrument(f)}</td><td className={f.side === 'sell' ? 'dk-sell' : 'dk-buy'}>{f.side === 'sell' ? 'Sell' : 'Buy'}</td>
                <td className="r dk-mono">{f.quantity}</td><td className="r dk-mono">{price(f.price)}</td><td className="r dk-mono">{money(f.fees, 2)}</td></tr>
            ))}</tbody>
          </table></div>
        </div>
      )}
      {d.positions.length > 0 && (
        <div className="dk-panel">
          <h3 className="dk-h3">Held at the close</h3>
          <div className="dk-scroll"><table className="dk-table">
            <thead><tr><th>Instrument</th><th className="r">Qty</th><th className="r">Avg cost</th><th className="r">Mark</th><th className="r">Open P&amp;L</th></tr></thead>
            <tbody>{d.positions.map((p, i) => (
              <tr key={i}><td>{instrument(p)}</td><td className="r dk-mono">{p.quantity}</td><td className="r dk-mono">{price(p.avg_cost)}</td><td className="r dk-mono">{price(p.mark)}</td>
                <td className={`r dk-mono ${tone(p.unrealized)}`}>{pnl(p.unrealized)}</td></tr>
            ))}</tbody>
          </table></div>
          {d.positions.some((p) => p.mark == null) && <div className="dk-faint">From the journal's fills. A line with no mark has no price for that close (the bot didn't send one), so no P&amp;L is shown for it.</div>}
        </div>
      )}
    </section>
  );
}

export function TradeTable({ trades, open = false }) {
  return (
    <div className="dk-scroll"><table className="dk-table dk-trades">
      <thead><tr><th>Instrument</th><th>Position</th><th className="r">Entry</th><th className="r">{open ? 'Qty' : 'Exit'}</th>{!open && <th className="r">Held</th>}{!open && <th className="r">P&amp;L</th>}<th>Why</th></tr></thead>
      <tbody>{trades.map((t) => (
        <tr key={`${t.key}-${t.opened_at}`}>
          <td className="dk-nowrap">{instrument(t)}</td>
          <td className="dk-nowrap">{t.structure}{t.expired ? ', expired' : ''}</td>
          <td className="r dk-mono">{price(t.entry)}</td>
          <td className="r dk-mono">{open ? t.quantity : price(t.exit)}</td>
          {!open && <td className="r dk-nowrap">{held(t.hold_days)}</td>}
          {!open && <td className={`r dk-mono ${tone(t.pnl)}`}>{pnl(t.pnl)}</td>}
          <td className="dk-why">{t.why ? <>{t.setup && <span className="dk-setup">{t.setup}</span>}{t.why}</> : <span className="dk-faint">No note yet</span>}</td>
        </tr>
      ))}</tbody>
    </table></div>
  );
}
