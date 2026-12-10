import { shown, fxRate, convert } from './currency.js';

// Money Hub's own amounts are CAD. With the header's toggle on USD (#411) they're shown in US$ at today's rate, so the whole
// screen is in one currency; on CAD they read exactly as before.
const inUsd = () => shown() === 'USD' && fxRate();

export function money(n) {
  if (n === null || n === undefined || Number.isNaN(n)) return '—';
  const usd = inUsd();
  return new Intl.NumberFormat('en-CA', {
    style: 'currency',
    currency: usd ? 'USD' : 'CAD',
    maximumFractionDigits: 0,
  }).format(usd ? convert(n, 'CAD', 'USD', fxRate()) : n);
}

/** Per-unit prices keep their cents — $5.40/bu must not read as $5. */
export function unitPrice(n) {
  if (n === null || n === undefined || Number.isNaN(n)) return '—';
  const usd = inUsd();
  return new Intl.NumberFormat('en-CA', {
    style: 'currency',
    currency: usd ? 'USD' : 'CAD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(usd ? convert(n, 'CAD', 'USD', fxRate()) : n);
}

export function ratio(n) {
  if (n === null || n === undefined) return '—';
  return `${n.toFixed(2)}x`;
}

export function pct(n) {
  if (n === null || n === undefined) return '—';
  return `${(n * 100).toFixed(0)}%`;
}

/** Today on this device's calendar (not UTC — after 6 pm in Saskatchewan UTC is already tomorrow). */
export function localToday(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
