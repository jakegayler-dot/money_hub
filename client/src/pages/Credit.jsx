import { Fragment, useEffect, useState } from 'react';
import { money, localToday } from '../format.js';

// Credit & lending (Jake, Dec 6, #359, asked in Grant Ashby's chat): what a lender sees when he asks for money. Lender
// readiness first (each check with the figure behind it), then his scores by bureau, his cards (utilization flagged at 30%),
// his loans and when each term matures, and late payments. Every figure is one he entered or one Money Hub already holds;
// what nobody has entered is said to be missing.

const send = (method, url, body) => fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
  .then(async (r) => { const d = r.status === 204 ? {} : await r.json().catch(() => ({})); if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`); return d; });
const BADGE = { good: ['pass', 'GOOD'], watch: ['warn', 'WATCH'], problem: ['fail', 'PROBLEM'], unknown: ['', 'NOT ENTERED'] };
const VERDICT = { good: 'A lender would see a clean file', watch: 'Some things a lender would ask about', problem: 'A lender would see problems', unknown: 'Not enough entered yet to judge' };
const ORDER = { problem: 0, watch: 1, unknown: 2, good: 3 };
const faint = { fontSize: 11, color: 'var(--text-faint)' };
const cents = (n) => (n == null ? '—' : new Intl.NumberFormat('en-CA', { style: 'currency', currency: 'CAD' }).format(n));
const signed = (n) => (n == null ? '' : `${n > 0 ? '+' : n < 0 ? '−' : '±'}${Math.abs(n)}`);

function Badge({ status }) {
  const [cls, label] = BADGE[status] || BADGE.unknown;
  return <span className={`badge ${cls}`}>{label}</span>;
}

function Readiness({ data }) {
  const checks = [...data.checks].sort((a, b) => ORDER[a.status] - ORDER[b.status]);
  return (
    <div className="panel">
      <div className="panel-header" style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
        <span>Lender readiness</span><span><Badge status={data.verdict} /> {VERDICT[data.verdict]}</span>
      </div>
      <table>
        <thead><tr><th>Check</th><th>Now</th><th /><th>Behind it</th></tr></thead>
        <tbody>
          {checks.map((c) => (
            <tr key={c.key}>
              <td><b>{c.label}</b></td>
              <td>{c.value ?? '—'}</td>
              <td><Badge status={c.status} /></td>
              <td style={{ fontSize: 13 }}>{c.detail}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ScoreForm({ onSaved }) {
  const [f, setF] = useState({ bureau: 'equifax', score: '', read_on: localToday(), source: '' });
  const [err, setErr] = useState(null);
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  return (
    <form className="form-panel" onSubmit={(e) => { e.preventDefault(); setErr(null); send('POST', '/api/credit/scores', { ...f, score: Number(f.score) }).then(() => { setF({ ...f, score: '', source: '' }); onSaved(); }).catch((x) => setErr(x.message)); }}>
      <div className="field"><label>Bureau</label>
        <select value={f.bureau} onChange={set('bureau')}><option value="transunion">TransUnion</option><option value="equifax">Equifax</option></select></div>
      <div className="field"><label>Score (300-900)</label><input type="number" min="300" max="900" required value={f.score} onChange={set('score')} /></div>
      <div className="field"><label>Read on</label><input type="date" required value={f.read_on} onChange={set('read_on')} /></div>
      <div className="field"><label>Where (optional)</label><input value={f.source} onChange={set('source')} placeholder="Credit Karma, Borrowell, the bank's app…" /></div>
      <button type="submit">Add score</button>
      {err && <p className="review-error">{err}</p>}
    </form>
  );
}

function Scores({ scores, reload }) {
  return (
    <div className="panel">
      <div className="panel-header">Credit scores</div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 16, marginBottom: 12 }}>
        {scores.map((s) => (
          <div key={s.bureau}>
            <div style={faint}>{s.name}</div>
            {s.latest ? (
              <>
                <div style={{ fontSize: 30, fontWeight: 600 }}>{s.latest.score} <span style={{ fontSize: 14, fontWeight: 400 }}>{s.band}</span></div>
                <div style={faint}>
                  read {s.latest.read_on}{s.latest.source ? ` · ${s.latest.source}` : ''}
                  {s.change != null && <> · <span style={{ color: s.change < 0 ? 'var(--negative)' : s.change > 0 ? 'var(--positive)' : undefined }}>{signed(s.change)}</span> since {s.since}</>}
                </div>
                {s.latest.notes && <div style={faint}>{s.latest.notes}</div>}
              </>
            ) : <div className="empty-state" style={{ padding: '8px 0' }}>Not read yet.</div>}
          </div>
        ))}
      </div>
      {scores.some((s) => s.history.length > 1) && (
        <table>
          <thead><tr><th>Read on</th><th>Bureau</th><th className="num">Score</th><th className="num">Change</th><th>Where</th><th /></tr></thead>
          <tbody>
            {scores.flatMap((s) => s.history.map((h, i) => ({ ...h, name: s.name, change: s.history[i + 1] ? h.score - s.history[i + 1].score : null })))
              .sort((a, b) => b.read_on.localeCompare(a.read_on))
              .map((h) => (
                <tr key={h.id}>
                  <td>{h.read_on}</td><td>{h.name}</td><td className="num">{h.score}</td><td className="num">{signed(h.change)}</td><td>{h.source || '—'}</td>
                  <td><button type="button" className="small-link" onClick={() => { if (window.confirm(`Delete the ${h.name} ${h.score} reading of ${h.read_on}?`)) send('DELETE', `/api/credit/scores/${h.id}`).then(reload); }}>Delete</button></td>
                </tr>
              ))}
          </tbody>
        </table>
      )}
      <ScoreForm onSaved={reload} />
    </div>
  );
}

function ReadingForm({ cards, onSaved }) {
  const blank = { credit_card_id: cards[0]?.id || '', read_on: localToday(), balance: '', credit_limit: '', minimum_payment: '', due_date: '', due_confirmed: false };
  const [f, setF] = useState(blank);
  const [err, setErr] = useState(null);
  const set = (k) => (e) => setF({ ...f, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });
  if (!cards.length) return <div className="empty-state">Add your cards on the Credit cards page first; then their readings go here.</div>;
  const blankToNull = (v) => (v === '' ? null : v);
  return (
    <form className="form-panel" onSubmit={(e) => {
      e.preventDefault(); setErr(null);
      send('POST', '/api/credit/readings', { ...f, credit_card_id: Number(f.credit_card_id), credit_limit: blankToNull(f.credit_limit), minimum_payment: blankToNull(f.minimum_payment), due_date: blankToNull(f.due_date) })
        .then(() => { setF({ ...blank, credit_card_id: f.credit_card_id }); onSaved(); }).catch((x) => setErr(x.message));
    }}>
      <div className="field"><label>Card</label>
        <select value={f.credit_card_id} onChange={set('credit_card_id')}>{cards.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></div>
      <div className="field"><label>Read on</label><input type="date" required value={f.read_on} onChange={set('read_on')} /></div>
      <div className="field"><label>Balance</label><input type="number" step="0.01" required value={f.balance} onChange={set('balance')} /></div>
      <div className="field"><label>Limit (blank: the card's)</label><input type="number" step="0.01" value={f.credit_limit} onChange={set('credit_limit')} /></div>
      <div className="field"><label>Minimum payment</label><input type="number" step="0.01" value={f.minimum_payment} onChange={set('minimum_payment')} /></div>
      <div className="field"><label>Due date</label><input type="date" value={f.due_date} onChange={set('due_date')} /></div>
      <div className="field"><label><input type="checkbox" checked={f.due_confirmed} onChange={set('due_confirmed')} /> Due date read off a statement</label></div>
      <button type="submit">Add reading</button>
      {err && <p className="review-error">{err}</p>}
    </form>
  );
}

function Cards({ cards, reload }) {
  const [open, setOpen] = useState(null);
  const active = cards.filter((c) => c.status === 'active');
  return (
    <div className="panel">
      <div className="panel-header">Cards</div>
      {cards.length === 0 ? <div className="empty-state">No cards on file.</div> : (
        <table>
          <thead><tr><th>Card</th><th className="num">Balance</th><th className="num">Limit</th><th>Utilization</th><th>Next due</th><th /></tr></thead>
          <tbody>
            {cards.map((c) => (
              <Fragment key={c.id}>
                <tr>
                  <td>{c.name}<div style={faint}>{c.issuer || ''}{c.apr != null ? `${c.issuer ? ' · ' : ''}${c.apr}%` : ''}{c.status === 'closed' ? ' · closed' : ''}</div></td>
                  <td className="num">{cents(c.balance)}
                    <div style={faint}>{c.balance_from === 'reading' ? `you read it ${c.read_on}` : c.balance_from === 'money_hub' ? 'Money Hub' : 'not entered'}
                      {c.balance_from === 'reading' && c.money_hub_balance != null && Math.abs(c.money_hub_balance - c.balance) >= 1 ? ` · Money Hub has ${cents(c.money_hub_balance)}` : ''}</div></td>
                  <td className="num">{c.credit_limit != null ? money(c.credit_limit) : '—'}</td>
                  <td>
                    {c.utilization_pct == null ? '—' : (
                      <>
                        <b style={{ color: c.flagged ? 'var(--negative)' : undefined }}>{c.utilization_pct.toFixed(1)}%</b>{c.flagged && <> <span className="badge fail">OVER 30%</span></>}
                        <span className="bf-progress" aria-hidden="true" style={{ maxWidth: 160, margin: '4px 0 0' }}>
                          <span style={{ width: `${Math.min(100, c.utilization_pct)}%`, background: c.flagged ? 'var(--negative)' : 'var(--positive)' }} />
                        </span>
                        {c.flagged && <div style={faint}>Pay {cents(c.to_reach_flag)} to get under 30%</div>}
                      </>
                    )}
                  </td>
                  <td>
                    {c.due ? (
                      <>
                        {c.due.date}{c.due.minimum != null && <> · min {cents(c.due.minimum)}</>}
                        <div style={{ ...faint, color: c.due.days < 0 ? 'var(--negative)' : faint.color }}>
                          {c.due.days < 0 ? `${-c.due.days} days ago` : c.due.days === 0 ? 'today' : `in ${c.due.days} days`}
                          {c.due.confirmed ? ' · from a statement' : ' · not yet confirmed from a statement'}
                        </div>
                      </>
                    ) : '—'}
                  </td>
                  <td>{c.history.length > 0 && <button type="button" className="small-link" onClick={() => setOpen(open === c.id ? null : c.id)}>{c.history.length} reading{c.history.length === 1 ? '' : 's'}</button>}</td>
                </tr>
                {open === c.id && (
                  <tr><td colSpan={6}>
                    <table>
                      <thead><tr><th>Read on</th><th className="num">Balance</th><th className="num">Limit</th><th className="num">Used</th><th className="num">Minimum</th><th>Due</th><th>Where</th><th /></tr></thead>
                      <tbody>
                        {c.history.map((h) => (
                          <tr key={h.id}>
                            <td>{h.read_on}</td><td className="num">{cents(h.balance)}</td><td className="num">{h.credit_limit != null ? money(h.credit_limit) : '—'}</td>
                            <td className="num">{h.utilization_pct != null ? `${h.utilization_pct.toFixed(1)}%` : '—'}</td><td className="num">{cents(h.minimum_payment)}</td>
                            <td>{h.due_date || '—'}{h.due_date && !h.due_confirmed ? ' (unconfirmed)' : ''}</td><td>{h.source || '—'}</td>
                            <td><button type="button" className="small-link" onClick={() => { if (window.confirm(`Delete the ${h.read_on} reading?`)) send('DELETE', `/api/credit/readings/${h.id}`).then(reload); }}>Delete</button></td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </td></tr>
                )}
              </Fragment>
            ))}
          </tbody>
        </table>
      )}
      <ReadingForm cards={active} onSaved={reload} />
    </div>
  );
}

function Loans({ loans, reload }) {
  const [err, setErr] = useState(null);
  return (
    <div className="panel">
      <div className="panel-header">Loans</div>
      {loans.length === 0 ? <div className="empty-state">No loans owing. Add them on the Loans page.</div> : (
        <table>
          <thead><tr><th>Loan</th><th className="num">Rate</th><th className="num">Owing</th><th>Term matures</th><th>Schedule ends</th></tr></thead>
          <tbody>
            {loans.map((l) => (
              <tr key={l.id}>
                <td>{l.name}<div style={faint}>{l.lender}{l.purpose ? ` · ${l.purpose.replace('_', ' ')}` : ''}</div></td>
                <td className="num">{l.rate_pct != null ? `${l.rate_pct}%` : '—'}<div style={faint}>{l.rate_type || ''}</div></td>
                <td className="num">{cents(l.outstanding)}</td>
                <td>
                  <input type="date" aria-label={`${l.name} term matures`} defaultValue={l.matures_on || ''}
                    onBlur={(e) => { if ((e.target.value || null) !== l.matures_on) send('PUT', `/api/credit/loans/${l.id}/matures`, { matures_on: e.target.value || null }).then(reload).catch((x) => setErr(x.message)); }} />
                  {l.months_to_maturity != null && <div style={faint}>{l.months_to_maturity <= 0 ? 'matured' : `in ${l.months_to_maturity} months`}</div>}
                </td>
                <td>{l.schedule_ends || '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {err && <p className="review-error">{err}</p>}
    </div>
  );
}

function MarkForm({ onSaved }) {
  const [f, setF] = useState({ kind: 'late_payment', bureau: '', creditor: '', on_date: localToday(), days_late: '', notes: '' });
  const [err, setErr] = useState(null);
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  return (
    <form className="form-panel" onSubmit={(e) => { e.preventDefault(); setErr(null); send('POST', '/api/credit/marks', { ...f, bureau: f.bureau || null, days_late: f.days_late === '' ? null : Number(f.days_late) }).then(() => { setF({ ...f, creditor: '', days_late: '', notes: '' }); onSaved(); }).catch((x) => setErr(x.message)); }}>
      <div className="field"><label>What</label>
        <select value={f.kind} onChange={set('kind')}><option value="late_payment">Late payment</option><option value="collection">Collection</option><option value="inquiry">Hard inquiry</option><option value="other">Other</option></select></div>
      <div className="field"><label>Bureau</label>
        <select value={f.bureau} onChange={set('bureau')}><option value="">—</option><option value="transunion">TransUnion</option><option value="equifax">Equifax</option></select></div>
      <div className="field"><label>Creditor</label><input value={f.creditor} onChange={set('creditor')} /></div>
      <div className="field"><label>Date</label><input type="date" required value={f.on_date} onChange={set('on_date')} /></div>
      {f.kind === 'late_payment' && <div className="field"><label>Days late</label><input type="number" min="0" value={f.days_late} onChange={set('days_late')} /></div>}
      <div className="field"><label>Notes</label><input value={f.notes} onChange={set('notes')} /></div>
      <button type="submit">Add to the report</button>
      {err && <p className="review-error">{err}</p>}
    </form>
  );
}

function Lates({ lates, reload }) {
  return (
    <div className="panel">
      <div className="panel-header">Late payments and your credit report</div>
      <div style={faint}>On your credit report, as you entered it from TransUnion or Equifax:</div>
      {lates.reported.length === 0 ? <div className="empty-state">Nothing entered from your credit report.</div> : (
        <table>
          <thead><tr><th>Date</th><th>What</th><th>Creditor</th><th>Bureau</th><th className="num">Days late</th><th /></tr></thead>
          <tbody>
            {lates.reported.map((m) => (
              <tr key={m.id}>
                <td>{m.on_date}</td><td>{m.label}{m.notes && <div style={faint}>{m.notes}</div>}</td><td>{m.creditor || '—'}</td>
                <td>{m.bureau === 'transunion' ? 'TransUnion' : m.bureau === 'equifax' ? 'Equifax' : '—'}</td><td className="num">{m.days_late ?? '—'}</td>
                <td><button type="button" className="small-link" onClick={() => { if (window.confirm('Delete this entry?')) send('DELETE', `/api/credit/marks/${m.id}`).then(reload); }}>Delete</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <MarkForm onSaved={reload} />
      <div style={{ ...faint, marginTop: 16 }}>From Money Hub's own records since {lates.since} (a card minimum not paid by its due date; a loan payment paid after its date):</div>
      {lates.records.length === 0 ? <div className="empty-state">None.</div> : (
        <table>
          <thead><tr><th>Due</th><th>Account</th><th>Paid</th><th className="num">Days late</th><th /></tr></thead>
          <tbody>
            {lates.records.map((r, i) => (
              <tr key={i}>
                <td>{r.due_date}</td><td>{r.name}</td><td>{r.paid_on || 'not yet'}</td><td className="num">{r.days_late}</td>
                <td>{r.reportable ? <span className="badge fail">30+ DAYS</span> : <span className="badge warn">UNDER 30</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {lates.loan_payments_not_recorded.length > 0 && (
        <div style={{ ...faint, marginTop: 8 }}>
          Not recorded as paid (not counted as late; record them on the Loans page if they were paid):{' '}
          {lates.loan_payments_not_recorded.map((p) => `${p.name} ${p.due_date}`).join(', ')}
        </div>
      )}
    </div>
  );
}

// ---- Lender products (#368, #370): each lender's loans with their terms as the lender words them, and where he stands ----------
const TERM_LABELS = {
  purpose: 'For', who_qualifies: 'Who qualifies', max_amount: 'Most', down_payment: 'Down payment', term: 'Term',
  repayment: 'Repayment', rate: 'Rate', fees: 'Fees', prepayment: 'Prepayment', notes: 'Notes',
};
const FIT = { meets: ['pass', 'MEETS STATED CONDITIONS'], no: ['fail', "DOESN'T QUALIFY"], not_assessed: ['', 'NOT ASSESSED'], not_for_farmers: ['', 'NOT FOR FARMERS'] };
const CATS = { operating: 'Operating and revolving credit', livestock: 'Livestock', equipment: 'Equipment', beginning: 'Beginning farmers and transfers', land: 'Land and buildings', flexible: 'Flexible repayment', rate: 'Rate options', other: 'Other' };
const readOn = (d) => (d ? new Date(`${d}T12:00:00`).toLocaleDateString('en-CA', { day: 'numeric', month: 'short', year: 'numeric' }) : null);

function ProductForm({ product, onDone }) {
  const blank = { lender: 'FCC', name: '', category: 'other', ...Object.fromEntries(Object.keys(TERM_LABELS).map((k) => [k, ''])), source_url: '', checked_on: localToday(), confirmed: false, for_farmers: true, requires: [] };
  const [f, setF] = useState(product ? { ...blank, lender: product.lender, name: product.name, category: product.category, ...Object.fromEntries(Object.entries(product.terms).map(([k, v]) => [k, v ?? ''])), source_url: product.source_url || '', checked_on: product.checked_on || '', confirmed: product.confirmed, for_farmers: product.for_farmers, requires: product.requires } : blank);
  const [err, setErr] = useState(null);
  const set = (k) => (e) => setF({ ...f, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });
  return (
    <form className="form-panel" onSubmit={(e) => {
      e.preventDefault(); setErr(null);
      (product ? send('PATCH', `/api/credit/products/${product.id}`, f) : send('POST', '/api/credit/products', f)).then(onDone).catch((x) => setErr(x.message));
    }}>
      <div className="field"><label>Lender</label><input required value={f.lender} onChange={set('lender')} /></div>
      <div className="field"><label>Product</label><input required value={f.name} onChange={set('name')} /></div>
      <div className="field"><label>Kind</label><select value={f.category} onChange={set('category')}>{Object.entries(CATS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></div>
      {Object.entries(TERM_LABELS).map(([k, label]) => <div className="field" key={k}><label>{label}</label><input value={f[k]} onChange={set(k)} placeholder="blank = not stated" /></div>)}
      <div className="field"><label>Source (https)</label><input value={f.source_url} onChange={set('source_url')} /></div>
      <div className="field"><label>Read on</label><input type="date" value={f.checked_on} onChange={set('checked_on')} /></div>
      <div className="field"><label><input type="checkbox" checked={f.confirmed} onChange={set('confirmed')} /> Confirmed on the lender's own page</label></div>
      <div className="field"><label><input type="checkbox" checked={f.for_farmers} onChange={set('for_farmers')} /> For farmers</label></div>
      <button type="submit">{product ? 'Save' : 'Add product'}</button>
      <button type="button" className="small-link" onClick={() => onDone(false)}>Cancel</button>
      {err && <p className="review-error">{err}</p>}
    </form>
  );
}

function Product({ p, reload }) {
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [cls, label] = FIT[p.fit.status] || FIT.not_assessed;
  const brief = ['max_amount', 'down_payment', 'term', 'rate'].filter((k) => p.terms[k]).map((k) => `${TERM_LABELS[k]}: ${p.terms[k]}`).join(' · ');
  return (
    <div style={{ borderTop: '1px solid var(--border, rgba(127,127,127,.25))', padding: '10px 0' }}>
      <button type="button" onClick={() => setOpen(!open)} aria-expanded={open}
        style={{ all: 'unset', cursor: 'pointer', display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'baseline', width: '100%', minHeight: 32 }}>
        <b>{p.name}</b><span style={faint}>{p.lender}</span><span className={`badge ${cls}`}>{label}</span>
        {!p.confirmed && <span className="badge warn">UNCONFIRMED</span>}
        {brief && <span style={{ ...faint, flexBasis: '100%' }}>{brief}</span>}
      </button>
      {open && !editing && (
        <div style={{ marginTop: 8 }}>
          <table>
            <tbody>
              {Object.entries(TERM_LABELS).map(([k, l]) => (
                <tr key={k}><td style={{ width: 140 }}>{l}</td><td>{p.terms[k] ?? <span style={faint}>Not stated</span>}</td></tr>
              ))}
              <tr><td>Where you stand</td><td><b>{p.fit.label}</b>{p.fit.reasons.length > 0 && <div style={faint}>{p.fit.reasons.join('; ')}</div>}</td></tr>
              <tr><td>Source</td><td>
                {p.source_url ? <a href={p.source_url} target="_blank" rel="noopener noreferrer">{p.source_url.replace(/^https:\/\/(www\.)?/, '')}</a> : 'none'}
                <div style={faint}>{p.checked_on ? `read ${readOn(p.checked_on)}` : 'date not recorded'} · {p.confirmed ? "confirmed on the lender's page" : 'unconfirmed'}</div>
              </td></tr>
            </tbody>
          </table>
          <button type="button" className="small-link" onClick={() => setEditing(true)}>Edit</button>{' '}
          <button type="button" className="small-link" onClick={() => { if (window.confirm(`Remove ${p.lender} ${p.name}?`)) send('DELETE', `/api/credit/products/${p.id}`).then(reload); }}>Remove</button>
        </div>
      )}
      {editing && <ProductForm product={p} onDone={(ok) => { setEditing(false); if (ok !== false) reload(); }} />}
    </div>
  );
}

function Lender({ lender, reload }) {
  const [adding, setAdding] = useState(false);
  const [err, setErr] = useState(null);
  if (!lender) return null;
  const answer = (k, v) => send('PUT', '/api/credit/eligibility', { [k]: v === '' ? null : v === 'yes' }).then(reload).catch((x) => setErr(x.message));
  const asWord = (v) => (v === true ? 'yes' : v === false ? 'no' : '');
  return (
    <div className="panel">
      <div className="panel-header">Lender products <span style={faint}>{lender.count} on file</span></div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 16, marginBottom: 12 }}>
        <div>
          <div style={faint}>What a lender judges, from Money Hub</div>
          {lender.standing.judged.map((j) => (
            <div key={j.label} style={{ display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap', marginTop: 4 }}>
              <Badge status={j.status} /><span>{j.label}{j.value ? `: ${j.value}` : ''}</span>
            </div>
          ))}
          <div style={{ ...faint, marginTop: 4 }}>{lender.standing.note}</div>
        </div>
        <div>
          <div style={faint}>Your answers (not guessed; blank is not answered)</div>
          {Object.entries(lender.questions).map(([k, q]) => (
            <div className="field" key={k} style={{ marginTop: 4 }}>
              <label>{q.label}</label>
              <select value={asWord(lender.eligibility[k])} onChange={(e) => answer(k, e.target.value)}>
                <option value="">Not answered</option><option value="yes">Yes</option><option value="no">No</option>
              </select>
            </div>
          ))}
          {err && <p className="review-error">{err}</p>}
        </div>
      </div>
      {lender.groups.length === 0 && <div className="empty-state">No lender products on file.</div>}
      {lender.groups.map((g) => (
        <div key={g.key} style={{ marginTop: 12 }}>
          <div style={{ fontWeight: 600 }}>{g.label}</div>
          {g.products.map((p) => <Product key={p.id} p={p} reload={reload} />)}
        </div>
      ))}
      {adding ? <ProductForm onDone={(ok) => { setAdding(false); if (ok !== false) reload(); }} />
        : <button type="button" className="small-link" style={{ marginTop: 12 }} onClick={() => setAdding(true)}>Add a lender product</button>}
    </div>
  );
}

// Each card's next statement close (#372): the day the balance is reported, from the statements on file. Grant warns him a few
// days ahead when the balance would report at or over 30%.
function Closes({ closes }) {
  const list = (closes || []).filter((c) => c.closes_on || c.balance);
  if (!list.length) return null;
  return (
    <div className="panel">
      <div className="panel-header">Next statement closes (what the bureaus will see)</div>
      <table>
        <thead><tr><th>Card</th><th>Closes</th><th>Balance</th><th>30% line</th><th>To get under it</th></tr></thead>
        <tbody>
          {list.map((c) => (
            <tr key={c.id}>
              <td><b>{c.name}</b></td>
              <td>{c.closes_on ? `${c.closes_on} (${c.days === 0 ? 'today' : `in ${c.days} day${c.days === 1 ? '' : 's'}`})` : 'No statement date on file'}
                {c.from_statement && <div style={faint}>from the statement of {c.from_statement}</div>}</td>
              <td>{cents(c.balance)}</td>
              <td>{c.line != null ? cents(c.line) : '—'}</td>
              <td>{c.line == null ? '—' : c.to_get_under > 0 ? <span className="badge warn">pay {cents(c.to_get_under)}</span> : 'Under it'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// Grant's monthly scorecards (#372), kept here: made on the 2nd of each month from January 2027.
function Scorecards() {
  const [list, setList] = useState(null);
  const [open, setOpen] = useState(null);
  const [err, setErr] = useState(null);
  const load = () => fetch('/api/credit/scorecards').then((r) => r.json()).then((d) => setList(Array.isArray(d) ? d : [])).catch((e) => setErr(e.message));
  useEffect(() => { load(); }, []);
  if (!list) return null;
  return (
    <div className="panel">
      <div className="panel-header" style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
        <span>Monthly scorecards</span>
        <button type="button" className="small-link" onClick={() => send('POST', '/api/credit/scorecards/make').then(load).catch((x) => setErr(x.message))}>Make this month's now</button>
      </div>
      {err && <p className="review-error">{err}</p>}
      {!list.length && <div className="empty-state">Grant makes the first on January 2, 2027, then on the 2nd of every month.</div>}
      {list.map((s) => (
        <div key={s.month} style={{ marginTop: 8 }}>
          <button type="button" className="small-link" onClick={() => setOpen(open === s.month ? null : s.month)}>
            {s.month} (for {s.covers}){s.scores?.filter((x) => x.score != null).map((x) => ` · ${x.name} ${x.score}`).join('')}
          </button>
          {open === s.month && <pre style={{ whiteSpace: 'pre-wrap', fontFamily: 'inherit', fontSize: 13, margin: '6px 0 0' }}>{String(s.text || '').replace(/\*\*/g, '')}</pre>}
        </div>
      ))}
    </div>
  );
}

export default function Credit() {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const load = () => fetch('/api/credit').then(async (r) => { const d = await r.json(); if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`); setData(d); setError(null); }).catch((e) => setError(e.message));
  useEffect(() => { load(); }, []);
  return (
    <>
      <div className="page-header">
        <h1 className="page-title">Credit &amp; lending</h1>
        {data && <span className="page-meta">As of {data.as_of} · Grant Ashby reads this page</span>}
      </div>
      {error && (
        <div className="panel" style={{ borderColor: 'var(--red, #c0392b)' }}>
          <div className="panel-header">Something went wrong</div>
          <p style={{ margin: '8px 0 0', color: 'var(--red, #c0392b)' }}>{error}</p>
        </div>
      )}
      {data && (
        <>
          <Readiness data={data} />
          <Scores scores={data.scores} reload={load} />
          <Cards cards={data.cards} reload={load} />
          <Closes closes={data.closes} />
          <Loans loans={data.loans} reload={load} />
          <Lates lates={data.lates} reload={load} />
          <Scorecards />
          <Lender lender={data.lender} reload={load} />
        </>
      )}
    </>
  );
}
