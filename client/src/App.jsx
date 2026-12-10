import { useEffect, useState } from 'react';
import { Routes, Route, Navigate, useLocation } from 'react-router-dom';
import SignIn from './components/SignIn.jsx';
import Sidebar from './components/Sidebar.jsx';
import Dashboard from './pages/Dashboard.jsx';
import Accounts from './pages/Accounts.jsx';
import Bills from './pages/Bills.jsx';
import Invoices from './pages/Invoices.jsx';
import Goals from './pages/Goals.jsx';
import LandRent from './pages/LandRent.jsx';
import Rewards from './pages/Rewards.jsx';
import Contracts from './pages/Contracts.jsx';
import CashFlow from './pages/CashFlow.jsx';
import Assets from './pages/Assets.jsx';
import Ledgers from './pages/Ledgers.jsx';
import Loans from './pages/Loans.jsx';
import Expenses from './pages/Expenses.jsx';
import CreditCards from './pages/CreditCards.jsx';
import Credit from './pages/Credit.jsx';
import AgentSalaries from './pages/AgentSalaries.jsx';
import Review from './pages/Review.jsx';
import Books from './pages/Books.jsx';
import Tax from './pages/Tax.jsx';
import GstReturn from './pages/GstReturn.jsx';
import Receipts from './pages/Receipts.jsx';
import Groceries from './pages/Groceries.jsx';
import Paystubs from './pages/Paystubs.jsx';
import Personal from './pages/Personal.jsx';
import Calendar from './pages/Calendar.jsx';
import Financials from './pages/Financials.jsx';
import Quicken from './pages/Quicken.jsx';
import Advisor from './pages/Advisor.jsx';
import Desk from './desk/Desk.jsx';
import CurrencyToggle, { useCurrency } from './components/CurrencyToggle.jsx';
import { loadFx } from './currency.js';

export default function App() {
  // The owner toggle and the three headline numbers live on the Dashboard
  // only; every other page goes straight to its own content.
  const { pathname } = useLocation();
  // 'checking' until the server says whether a password is set and whether
  // this browser is signed in.
  const [auth, setAuth] = useState('checking');
  const [required, setRequired] = useState(false);
  const check = () => fetch('/api/auth/status').then((r) => r.json())
    .then((s) => { setRequired(!!s.required); setAuth(s.signedIn ? 'in' : 'out'); }).catch(() => setAuth('in'));
  useEffect(() => {
    check();
    const out = () => setAuth('out');
    window.addEventListener('auth-required', out);
    return () => window.removeEventListener('auth-required', out);
  }, []);
  // The USD/CAD toggle (#411): the rate and his saved choice before the pages draw (3 s at most), so figures don't jump.
  const [fxReady, setFxReady] = useState(false);
  useEffect(() => {
    if (auth !== 'in') return undefined;
    const t = setTimeout(() => setFxReady(true), 3000);
    loadFx().catch(() => {}).finally(() => { clearTimeout(t); setFxReady(true); });
    return () => clearTimeout(t);
  }, [auth]);
  // A switch redraws every page in the chosen currency (the pages read it as they draw).
  const ccy = useCurrency();

  if (auth === 'checking') return null;
  if (auth === 'out') return <SignIn onSignedIn={() => setAuth('in')} />;
  if (!fxReady) return null;
  // The desk (Dec 3): all trading, in its own screens, off Money Hub's menu.
  if (pathname === '/desk' || pathname.startsWith('/desk/')) return <Desk key={ccy} />;
  return (
    <div className="app-shell">
      <Sidebar canSignOut={required} />
      <main key={ccy}>
        <div className="ccy-bar"><CurrencyToggle /></div>
        {/* The owner views and earnings now sit inside the dashboard (Oct 30) */}
        <Routes>
          <Route path="/" element={<Dashboard />} />
          <Route path="/advisor" element={<Advisor />} />
          <Route path="/cash-flow" element={<CashFlow />} />
          <Route path="/financials" element={<Financials />} />
          <Route path="/balance-sheet" element={<Navigate to="/financials?tab=balance" replace />} />
          <Route path="/quicken" element={<Quicken />} />
          <Route path="/personal" element={<Personal />} />
          <Route path="/calendar" element={<Calendar />} />
          <Route path="/accounts" element={<Accounts />} />
          <Route path="/bills" element={<Bills />} />
          <Route path="/invoices" element={<Invoices />} />
          <Route path="/goals" element={<Goals />} />
          <Route path="/land-rent" element={<LandRent />} />
          <Route path="/rewards" element={<Rewards />} />
          <Route path="/contracts" element={<Contracts />} />
          <Route path="/ledgers" element={<Ledgers />} />
          <Route path="/loans" element={<Loans />} />
          <Route path="/assets" element={<Assets />} />
          <Route path="/expenses" element={<Expenses />} />
          <Route path="/purchase-evaluator" element={<Navigate to="/cash-flow?whatif=new" replace />} />
          <Route path="/credit-cards" element={<CreditCards />} />
          <Route path="/credit" element={<Credit />} />
          <Route path="/agent-salaries" element={<AgentSalaries />} />
          <Route path="/review" element={<Review />} />
          <Route path="/books" element={<Books />} />
          <Route path="/tax" element={<Tax />} />
          <Route path="/gst" element={<GstReturn />} />
          <Route path="/covered-calls" element={<Navigate to="/desk/calls" replace />} />
          <Route path="/trading-book" element={<Navigate to="/desk/book" replace />} />
          <Route path="/receipts" element={<Receipts />} />
          <Route path="/groceries" element={<Groceries />} />
          <Route path="/paystubs" element={<Paystubs />} />
        </Routes>
      </main>
    </div>
  );
}
