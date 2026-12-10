// The app's one exchange rate and the header's currency toggle (#411, Jake Dec 10: "Make sure all of the Money Hub final amounts
// are switchable from USD/CAD with a toggle using today's FX rate").
//   GET /api/fx            { rate, date, source, fallback, currency }   rate = CAD per US$ (Bank of Canada FXUSDCAD)
//   PUT /api/fx/currency   { currency: 'CAD' | 'USD' }                  his choice, kept for next time
import { Router } from 'express';
import { ah } from '../lib/asyncHandler.js';
import { usdCad, displayCurrency, setDisplayCurrency } from '../lib/options/fx.js';

const router = Router();

router.get('/', ah(async (req, res) => {
  const [fx, currency] = await Promise.all([usdCad(), displayCurrency()]);
  res.json({ rate: fx?.rate ?? null, date: fx?.date ?? null, source: fx?.source ?? null, fallback: !!fx?.fallback, currency });
}));

router.put('/currency', ah(async (req, res) => {
  try {
    res.json({ currency: await setDisplayCurrency(req.body?.currency) });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
}));

export default router;
