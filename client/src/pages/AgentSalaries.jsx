import { Fragment, useEffect, useState } from 'react';

// Agent salaries (Dec 10, Jake: "these need to be tracked by mike in moneyhubs agent salaries"): Mike's books for the agents in
// Andrew. Each agent's monthly allowance, what it has to spend, what it has saved in the three accounts (cash, Treasury ETF,
// Vince's spread fund), what it owes Grant, the assets in its charge and this month's compute bill so far. Andrew sends it; it's
// read-only here (the money itself is held in the account Mike's budget names).

const cad = (n) => (n == null ? '—' : new Intl.NumberFormat('en-CA', { style: 'currency', currency: 'CAD' }).format(n));
const faint = { fontSize: 11, color: 'var(--text-faint)' };

export default function AgentSalaries() {
  const [data, setData] = useState(null);
  const [err, setErr] = useState(null);
  const [open, setOpen] = useState(null);
  useEffect(() => {
    fetch('/api/credit/agent-salaries').then(async (r) => { const d = await r.json().catch(() => ({})); if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`); setData(d); })
      .catch((e) => setErr(e.message));
  }, []);
  if (err) return <div className="page"><h1>Agent salaries</h1><div className="panel">Couldn't load: {err}</div></div>;
  if (!data) return <div className="page"><h1>Agent salaries</h1><div className="panel">Loading…</div></div>;
  const agents = data.agents || [];
  const t = data.totals || {};
  const rates = data.rates || {};
  const label = data.accounts || { cash: 'Cash savings', treasury: 'Treasury ETF', spread: "Vince's spread fund" };
  return (
    <div className="page">
      <h1>Agent salaries</h1>
      <p style={faint}>Mike Burry's books for Andrew's agents{data.at ? `, as Andrew sent them ${new Date(data.at).toLocaleString('en-CA', { timeZone: 'America/Regina' })}` : ''}. Allowances go in on the 1st; compute bills and loan payments come out then too; savings earn interest monthly, and the spread fund earns (or loses) what Vince's trading account actually made. Loans follow Jake's own credit: his card until his file is sorted.</p>
      {!agents.length ? <div className="panel">Nothing sent from Andrew yet.</div> : <>
        <div className="kpis" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 12, marginBottom: 16 }}>
          {[['Allowances a month', t.monthly], ['To spend', t.spending], [`${label.cash} (${rates.cash ?? 1}%)`, t.cash], [`${label.treasury} (${rates.treasury ?? 2.5}%)`, t.treasury],
            [`${label.spread} (Vince's actual return${rates.spread != null ? `, ${rates.spread}%/yr lately` : ''})`, t.spread], ['Lent out by Grant', t.lent]].map(([k, v]) => (
            <div key={k} className="panel" style={{ padding: 12 }}><div style={faint}>{k}</div><div style={{ fontSize: 22, fontWeight: 600 }}>{cad(v)}</div></div>
          ))}
        </div>
        <div className="panel">
          <table>
            <thead><tr><th>Agent</th><th className="num">Allowance</th><th className="num">To spend</th><th className="num">Saved</th><th className="num">Owes Grant</th><th className="num">Compute so far</th><th className="num">Net worth</th></tr></thead>
            <tbody>
              {agents.map((a) => (
                <Fragment key={a.id}>
                  <tr onClick={() => setOpen(open === a.id ? null : a.id)} style={{ cursor: 'pointer' }}>
                    <td><b>{a.name}</b> <span style={faint}>{a.title}</span></td>
                    <td className="num">{cad(a.monthly)}</td>
                    <td className="num" style={{ color: a.spending < 0 ? 'var(--negative, #c33)' : undefined }}>{cad(a.spending)}</td>
                    <td className="num">{cad(a.savings?.total)}</td>
                    <td className="num">{a.owed ? cad(a.owed) : '—'}</td>
                    <td className="num">{cad(a.compute_month_cad)}</td>
                    <td className="num">{cad(a.net_worth)}</td>
                  </tr>
                  {open === a.id && (
                    <tr><td colSpan={7} style={{ background: 'var(--surface-2, rgba(0,0,0,.03))' }}>
                      <div style={{ display: 'flex', gap: 24, flexWrap: 'wrap', fontSize: 13 }}>
                        <div><div style={faint}>Savings</div>{['cash', 'treasury', 'spread'].map((k) => <div key={k}>{label[k]}: {cad(a.savings?.[k])}</div>)}</div>
                        <div><div style={faint}>Loans</div>{(a.loans || []).length ? a.loans.map((l) => (
                          <div key={l.id}>{l.product} ({l.lender}): {l.status === 'applied' ? 'applied' : `${cad(l.balance)} left of ${cad(l.principal)}, ${cad(l.payment)} a month at ${l.rate_pct}%`}{l.late_count ? `, late ${l.late_count}×` : ''}{l.for ? ` · for ${l.for}` : ''}</div>
                        )) : 'None'}</div>
                        {(a.ventures || []).length > 0 && <div><div style={faint}>Ventures</div>{a.ventures.map((v, i) => <div key={i}>{v.title}: {v.status === 'needs_funds' ? `waiting on ${cad(v.cost)}` : `${cad(v.put_in)} in, ${cad(v.back)} back`}{['closed', 'failed'].includes(v.status) ? ` (${v.status})` : ''}</div>)}</div>}
                        <div><div style={faint}>In their charge</div>{(a.assets || []).length ? a.assets.map((x, i) => <div key={i}>{x.name}{x.value != null ? ` (${cad(x.value)})` : ''}</div>) : 'Nothing yet'}</div>
                      </div>
                    </td></tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      </>}
    </div>
  );
}
