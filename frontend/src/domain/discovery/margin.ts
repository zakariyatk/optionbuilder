import type { Trade } from '../backtest/types';

/**
 * Estimated margin a trade needed on its entry day: the capital base for ROI,
 * annualised return and capital utilisation. Brokers don't publish historical
 * SPAN files through these APIs, so this is a stated rule of thumb, not the
 * exact blocked amount, and the app labels it as an estimate.
 *
 * - Defined risk (every short option covered by a long of the same type further
 *   out): the widest spread's width × quantity — the most it can lose at expiry
 *   on one side, before the credit.
 * - India, naked: about 12% of notional (spot × quantity) per short option,
 *   close to SPAN + exposure for index options; a strangle / straddle is charged
 *   its larger side, as SPAN offsets the two.
 * - US, naked (Reg T): the greater of 20% of the underlying less the
 *   out-of-the-money amount, or 10% of the strike (put) / underlying (call),
 *   plus the premium; a strangle / straddle is charged its larger side plus the
 *   other side's premium.
 */
export const MARGIN_NOTE: Record<'IN' | 'US', string> = {
  IN: 'Margin is estimated: about 12% of notional per naked short option (the larger side for strangles and straddles), or the spread width for hedged positions.',
  US: 'Margin is estimated with Reg T rules: the greater of 20% of the underlying less the OTM amount or 10% of the strike / underlying, plus premium (larger side for strangles), or the spread width for hedged positions.',
};

export function tradeMargin(t: Trade, market: 'IN' | 'US'): number {
  const spot = t.spotAtEntry;
  const options = t.legs.filter((l) => l.type === 'CE' || l.type === 'PE');
  const shorts = options.filter((l) => l.action === 'SELL');
  if (!shorts.length) {
    // Long-only: the premium paid is the capital.
    return options.reduce((a, l) => a + l.entryPrice * l.qty, 0);
  }

  // Hedged: each short has a long of its type further out of the money.
  let widest = 0;
  let covered = true;
  for (const s of shorts) {
    const hedge = options.find(
      (l) => l.action === 'BUY' && l.type === s.type && l.qty >= s.qty && (s.type === 'CE' ? l.strike > s.strike : l.strike < s.strike),
    );
    if (!hedge) {
      covered = false;
      break;
    }
    widest = Math.max(widest, Math.abs(hedge.strike - s.strike) * s.qty);
  }
  if (covered) return widest;

  const side = (type: 'CE' | 'PE') => {
    const legs = shorts.filter((l) => l.type === type);
    let margin = 0;
    let premium = 0;
    for (const l of legs) {
      const value = l.entryPrice * l.qty;
      premium += value;
      if (market === 'IN') margin += 0.12 * spot * l.qty;
      else {
        const otm = Math.max(0, type === 'CE' ? l.strike - spot : spot - l.strike);
        const perUnit = Math.max(0.2 * spot - otm, 0.1 * (type === 'CE' ? spot : l.strike));
        margin += perUnit * l.qty + value;
      }
    }
    return { margin, premium };
  };
  const c = side('CE');
  const p = side('PE');
  if (market === 'IN') return Math.max(c.margin, p.margin);
  return c.margin >= p.margin ? c.margin + p.premium : p.margin + c.premium;
}
