// The trading book (Jake, Nov 24, with his options income brief): structures, their money, his rules and caps. Pure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { structures, ruleChecks, capCheck, DEFAULTS, sectorOf, structureGreeks } from '../lib/options/book.js';

const NOW = new Date('2026-11-24T16:00:00Z'); // Tuesday, 11 am New York
const L = (side, type, strike, expiry, premium, contracts = 1) => ({ side, type, strike, expiry, premium, contracts });

test('legs become structures: put credit spreads, an iron condor, debit spreads, a naked sold call', () => {
  // the brief's book (1.13): SLV 38/32 Nov 27 for $40, 37.50/30 Dec 4 for $64, IBIT 28.50/33/37/41.50 x2 for 0.90
  const slv = structures([L('short', 'put', 38, '2026-11-27', 0.42), L('long', 'put', 32, '2026-11-27', 0.02), L('short', 'put', 37.5, '2026-12-04', 0.70), L('long', 'put', 30, '2026-12-04', 0.06)]);
  assert.deepEqual(slv.map((s) => [s.kind, s.expiry, s.credit, s.max_loss]), [['put_credit_spread', '2026-11-27', 40, 560], ['put_credit_spread', '2026-12-04', 64, 686]]);
  assert.deepEqual(slv[0].breakevens, [37.6]);
  const ibit = structures([L('long', 'put', 28.5, '2026-12-04', 0.10, 2), L('short', 'put', 33, '2026-12-04', 0.55, 2), L('short', 'call', 37, '2026-12-04', 0.55, 2), L('long', 'call', 41.5, '2026-12-04', 0.10, 2)]);
  assert.equal(ibit.length, 1);
  assert.equal(ibit[0].kind, 'iron_condor');
  assert.equal(ibit[0].credit, 180);           // 0.90 x 2 x 100
  assert.equal(ibit[0].max_loss, 720);          // the wider side, 4.50 x 200 = 900, less the 180 credit
  assert.deepEqual(ibit[0].breakevens, [32.1, 37.9]);
  // today's NVDA: bought the 165 call, sold the 167.5; bought the 152.5 put, sold the 150, all Nov 25 (a long iron condor)
  const nvda = structures([L('long', 'call', 165, '2026-11-25', 1.23), L('short', 'call', 167.5, '2026-11-25', 0.68), L('long', 'put', 152.5, '2026-11-25', 1.10), L('short', 'put', 150, '2026-11-25', 0.55)]);
  assert.equal(nvda[0].kind, 'long_iron_condor');
  assert.equal(nvda[0].debit, 110);
  assert.equal(nvda[0].max_loss, 110); assert.equal(nvda[0].max_gain, 140);
  const naked = structures([L('short', 'call', 50, '2026-12-04', 1)]);
  assert.equal(naked[0].kind, 'short_call'); assert.equal(naked[0].max_loss, null);
  assert.equal(structures([L('short', 'put', 38, '2026-11-27', 0.4), L('long', 'put', 33, '2026-11-27', 0)])[0].missing_premium, true);
  assert.equal(structures([{ ...L('short', 'put', 38, '2026-11-27', 0.4), net_priced: true }, { ...L('long', 'put', 33, '2026-11-27', 0), net_priced: true }])[0].missing_premium, false, 'one net price for the spread');
  assert.equal(sectorOf('SLV'), 'Silver'); assert.equal(sectorOf('XYZ', { sectors: { XYZ: 'Gold' } }), 'Gold');
});

// Dec 3 (Vince's risk strip on Andrew's markets card: "what pays is theta ... and delta: how wrong he is if it rips").
test('a structure\'s delta and theta: a put credit spread is long delta and earns time; no price, no greeks', () => {
  const [pcs] = structures([L('short', 'put', 38, '2026-12-04', 0.42), L('long', 'put', 32, '2026-12-04', 0.02)]);
  const g = structureGreeks(pcs, 40, NOW);
  assert.ok(g.delta > 0, `delta ${g.delta}`);
  assert.ok(g.theta > 0, `theta ${g.theta}: time pays the seller`);
  const [lp] = structures([L('long', 'put', 38, '2026-12-04', 0.42)]);
  assert.ok(structureGreeks(lp, 40, NOW).theta < 0, 'a bought put pays time');
  assert.deepEqual(structureGreeks(pcs, null, NOW), { delta: null, theta: null });
});

test('his management rules: through a sold strike, the half-day, profit target and stop', () => {
  const [st] = structures([L('short', 'put', 38, '2026-11-27', 0.42), L('long', 'put', 32, '2026-11-27', 0.02)]);
  const below = ruleChecks(st, 37.1, { now: NOW, settings: DEFAULTS });
  const rules = below.checks.map((c) => c.rule);
  assert.ok(rules.includes('through'));
  assert.ok(rules.includes('half_day'));
  assert.match(below.checks.find((c) => c.rule === 'stop').text, /over 2× the US\$40 credit/);
  assert.match(below.checks.find((c) => c.rule === 'half_day').text, /2026-11-27 half-day \(the market closes 13:00 New York, 12:00 Regina\)/);
  assert.ok(below.checks.find((c) => c.rule === 'stop')); // costs well over 2x the $40 to close with price under the strike
  const far = ruleChecks(st, 45, { now: new Date('2026-11-26T20:00:00Z'), settings: DEFAULTS });
  assert.ok(far.checks.find((c) => c.rule === 'profit'));
  assert.ok(!far.checks.find((c) => c.rule === 'through'));
});

test('the book against his caps, open and with what is staged', () => {
  const g = [{ symbol: 'SLV', sector: 'Silver', structures: [{ label: 'Put credit spread', expiry: '2026-11-27', max_loss: 560 }, { label: 'Put credit spread', expiry: '2026-12-04', max_loss: 686 }] },
    { symbol: 'IBIT', sector: 'Crypto', structures: [{ label: 'Iron condor', expiry: '2026-12-04', max_loss: 720, staged: true }] }];
  const open = capCheck(g, DEFAULTS);
  assert.deepEqual(open.caps, { total: 5310, position: 885, underlying: 1770, sector: 2655 });
  assert.equal(open.total, 1246); assert.deepEqual(open.breaches, []);
  assert.equal(capCheck(g, DEFAULTS, { withStaged: true }).total, 1966);
  const small = capCheck(g, { ...DEFAULTS, account_usd: 10000 }, { withStaged: true });
  assert.deepEqual(small.breaches.map((b) => b.cap).sort(), ['position', 'position', 'position', 'underlying']);
});
