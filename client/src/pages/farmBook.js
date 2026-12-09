// Grain and cattle on the Trading book (Jake, Dec 9: "I want my trading view to show a hypothetical position on holdings and
// contracts of grain and cattle"). What he holds (the inventory Quarter Section and the cattle manager send) and what's sold ahead
// (open sale contracts), each line priced at a price he slides to, plus positions he makes up here (sell some ahead, buy some in)
// that are never saved as real contracts. Pure functions: the page (FarmBook.jsx) and a server test use them. Money in CAD.

export const KINDS = { crop: 'grain', market_livestock: 'cattle', breeding_livestock: 'breeding', forage: 'forage' };
const keyOf = (commodity, unit) => `${String(commodity || '').trim().toLowerCase()}|${String(unit || '').trim().toLowerCase()}`;
const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
// A basis contract sets the basis only: the futures part is still open, so its price moves with the market.
export const isBasis = (c) => /\bbasis\b/i.test(`${c.notes || ''} ${c.contract_type || ''}`) && !/\bfixed\b/i.test(c.contract_type || '');

/** One line per commodity and unit: what's on hand, the open contracts against it, today's price. */
export function farmLines(groups = [], contracts = []) {
  const lines = new Map();
  for (const g of groups) {
    const kind = KINDS[g.item_class];
    if (!kind) continue;
    const k = keyOf(g.commodity, g.unit);
    const price = num(g.avg_price);
    lines.set(k, { key: k, commodity: g.commodity, unit: g.unit, kind, on_hand: Number(g.on_hand) || 0, price, contracts: [] });
  }
  for (const c of contracts) {
    if (c.status !== 'open') continue; // delivered ones are out of the bin and priced: nothing left to move
    const qty = num(c.quantity);
    const cp = num(c.price_per_unit) ?? (qty ? num(c.total_value) / qty : null);
    if (!qty || cp == null) continue;
    const k = keyOf(c.commodity, c.unit);
    if (!lines.has(k)) lines.set(k, { key: k, commodity: c.commodity, unit: c.unit, kind: c.segment === 'livestock' ? 'cattle' : 'grain', on_hand: 0, price: cp, contracts: [], no_inventory: true });
    lines.get(k).contracts.push({ id: c.id, counterparty: c.counterparty || '', quantity: qty, price: cp, basis: isBasis(c), ends: c.contract_period_end || c.delivery_date || null });
  }
  return [...lines.values()].sort((a, b) => order(a.kind) - order(b.kind) || b.on_hand * (b.price || 0) - a.on_hand * (a.price || 0));
}
const order = (k) => ({ grain: 0, cattle: 1, forage: 2, breeding: 3 })[k] ?? 9;

/**
 * A line valued at price `sim` (today's is line.price), with made-up positions `ifs` ([{ key, side: 'sell'|'buy', quantity,
 * price }]) laid on it. Sold ahead (a real fixed contract or a made-up sale) is worth its own price whatever the market does; a
 * basis contract moves dollar for dollar with it; the rest (open) is worth the market price; a made-up buy is held at the market
 * less what it cost.
 */
export function valueLine(line, sim, ifs = []) {
  const now = line.price ?? 0;
  const s = sim ?? now;
  const fixed = line.contracts.filter((c) => !c.basis);
  const basis = line.contracts.filter((c) => c.basis);
  const fixedQty = fixed.reduce((t, c) => t + c.quantity, 0);
  const basisQty = basis.reduce((t, c) => t + c.quantity, 0);
  const mine = ifs.filter((w) => w.key === line.key && Number(w.quantity) > 0);
  const bought = mine.filter((w) => w.side === 'buy');
  const boughtQty = bought.reduce((t, w) => t + Number(w.quantity), 0);
  let open = Math.max(0, line.on_hand - fixedQty - basisQty) + boughtQty;
  // made-up sales come out of what's open; a sale of more than is open is cut to what is (said on the page)
  const sold = [];
  for (const w of mine.filter((x) => x.side === 'sell')) {
    const q = Math.min(Number(w.quantity), open);
    open -= q;
    sold.push({ ...w, filled: q, short: Number(w.quantity) - q });
  }
  const fixedValue = fixed.reduce((t, c) => t + c.quantity * c.price, 0);
  const basisValue = basis.reduce((t, c) => t + c.quantity * (c.price + (s - now)), 0);
  const soldValue = sold.reduce((t, w) => t + w.filled * Number(w.price), 0);
  const cost = bought.reduce((t, w) => t + Number(w.quantity) * Number(w.price), 0);
  const value = fixedValue + basisValue + soldValue + open * s - cost;
  const saleable = line.on_hand + boughtQty;
  const priced = fixedQty + sold.reduce((t, w) => t + w.filled, 0);
  return {
    value,
    open,
    priced,
    priced_pct: saleable > 0 ? (priced / saleable) * 100 : 0,
    // what each fixed contract (real or made up) gains or gives up against selling at the market price `s`
    contracts: line.contracts.map((c) => ({ ...c, vs_market: c.basis ? null : c.quantity * (c.price - s) })),
    sold: sold.map((w) => ({ ...w, vs_market: w.filled * (Number(w.price) - s) })),
    bought: bought.map((w) => ({ ...w, pnl: Number(w.quantity) * (s - Number(w.price)) })),
    // dollars it moves for each $1 a unit the market moves
    exposure: open + basisQty,
  };
}

/** Totals over lines at the prices in `sims` (key -> price), with and without the made-up positions. */
export function farmTotals(lines, sims = {}, ifs = [], include = () => true) {
  let today = 0; let real = 0; let withIfs = 0;
  for (const l of lines) {
    if (!include(l)) continue;
    const s = sims[l.key] ?? l.price;
    today += valueLine(l, l.price).value;
    real += valueLine(l, s).value;
    withIfs += valueLine(l, s, ifs).value;
  }
  return { today, real, with_ifs: withIfs, change: real - today, ifs_change: withIfs - real };
}
