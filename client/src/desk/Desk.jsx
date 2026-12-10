// The desk (Jake, Dec 3): all his trading, apart from Money Hub's screens and off its menu. Reached from the square before
// "Money Hub" in the sidebar. The P&L calendar and the journal are new; the trading book and the covered-call desk moved here.
import { NavLink, Navigate, Route, Routes, Link } from 'react-router-dom';
import PnlCalendar from './PnlCalendar.jsx';
import Journal from './Journal.jsx';
import TradingBook from '../pages/TradingBook.jsx';
import CoveredCalls from '../pages/CoveredCalls.jsx';
import CurrencyToggle, { HISTORY_NOTE } from '../components/CurrencyToggle.jsx';
import { shown, fxRate } from '../currency.js';
import './desk.css';

const TABS = [
  { to: '/desk/pnl', label: 'P&L' },
  { to: '/desk/journal', label: 'Journal' },
  { to: '/desk/book', label: 'Book' },
  { to: '/desk/calls', label: 'Covered calls' },
];

export default function Desk() {
  return (
    <div className="desk">
      <header className="dk-top">
        <div className="dk-mark">Desk</div>
        <nav className="dk-tabs" aria-label="Desk">
          {TABS.map((t) => <NavLink key={t.to} to={t.to} className={({ isActive }) => `dk-tab${isActive ? ' on' : ''}`}>{t.label}</NavLink>)}
        </nav>
        <CurrencyToggle className="ccy-desk" />
        <Link to="/" className="dk-exit">Money Hub</Link>
      </header>
      {/* #411: the account is in US$; with CAD on, every money figure is today's rate, history included. */}
      {shown() === 'CAD' && fxRate() && <div className="dk-ccy-note">{HISTORY_NOTE}</div>}
      <main className="dk-main">
        <Routes>
          <Route path="/desk" element={<Navigate to="/desk/pnl" replace />} />
          <Route path="/desk/pnl" element={<PnlCalendar />} />
          <Route path="/desk/journal" element={<Journal />} />
          <Route path="/desk/book" element={<TradingBook />} />
          <Route path="/desk/calls" element={<CoveredCalls />} />
          <Route path="*" element={<Navigate to="/desk/pnl" replace />} />
        </Routes>
      </main>
    </div>
  );
}
