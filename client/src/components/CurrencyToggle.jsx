// The USD/CAD switch in Money Hub's header and the desk's (#411). Shows the rate in use: "USD/CAD 1.4312 · Dec 10".
import { useSyncExternalStore } from 'react';
import { subscribe, shown, fxInfo, setShown, rateDay } from '../currency.js';

/** Re-renders on a switch or when the rate comes in; the key a page remounts on. */
export function useCurrency() {
  return useSyncExternalStore(subscribe, () => `${shown()}|${fxInfo()?.rate || ''}`);
}

export const HISTORY_NOTE = 'US$ trading figures are converted at today’s rate, including realized history (not each trade’s own-day rate). Share and option prices, strikes and limit prices stay US$, as the market quotes them.';

export default function CurrencyToggle({ className = '' }) {
  useCurrency();
  const cur = shown();
  const fx = fxInfo();
  return (
    <div className={`ccy ${className}`} title={HISTORY_NOTE}>
      <div className="ccy-seg" role="group" aria-label="Show amounts in">
        {['CAD', 'USD'].map((c) => (
          <button key={c} type="button" className={`ccy-btn${cur === c ? ' on' : ''}`} aria-pressed={cur === c} onClick={() => setShown(c)}>{c}</button>
        ))}
      </div>
      <span className="ccy-rate">
        {fx ? <>USD/CAD {fx.rate.toFixed(4)}, {rateDay(fx.date)}{fx.fallback ? ' (last good rate)' : ''}</> : 'no exchange rate yet'}
      </span>
    </div>
  );
}
