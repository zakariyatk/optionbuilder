import { impliedVol } from '../blackScholes';
import { daysBetween } from '../backtest/rules';
import type { Bar, Day, Trade } from '../backtest/types';
import type { Category } from './types';

/**
 * Historical premium behaviour, measured on the plain single-leg, hold-to-
 * expiry short call / short put runs of a discovery (one row per category,
 * type, distance and entry day): what the premium was at entry, how it decayed,
 * how far it ran against the seller and how often it expired worthless.
 * Implied volatility is solved from those actual premiums with Black-Scholes;
 * it is derived from real prices, not used to make any.
 */
export interface PremiumRow {
  category: Category;
  type: 'CE' | 'PE';
  otmPct: number;
  entryDays: number;
  trades: number;
  /** Median entry premium as % of spot. */
  premiumPctSpot: number;
  /** Median implied volatility at entry (decimal); null when it couldn't be solved. */
  iv: number | null;
  /** Median and worst of the highest premium reached, as a multiple of entry (adverse move for a seller). */
  adverseMedian: number;
  adverseWorst: number;
  /** Median lowest premium reached, as a multiple of entry (best decay). */
  favourableMedian: number;
  /** Share of trades that expired worthless. */
  worthlessPct: number;
  /** Median premium (multiple of entry) at 0%, 10% … 100% of the holding period. */
  decay: (number | null)[];
}

const median = (xs: number[]) => {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

export const RATE: Record<'IN' | 'US', number> = { IN: 0.07, US: 0.04 };

export function premiumRow(
  trades: Trade[],
  meta: { category: Category; type: 'CE' | 'PE'; otmPct: number; entryDays: number },
  market: 'IN' | 'US',
): PremiumRow | null {
  const usable = trades.filter((t) => t.legs.length === 1 && t.legs[0].entryPrice > 0);
  if (!usable.length) return null;
  const prem: number[] = [];
  const ivs: number[] = [];
  const adverse: number[] = [];
  const fav: number[] = [];
  const buckets: number[][] = Array.from({ length: 11 }, () => []);
  let worthless = 0;
  for (const t of usable) {
    const leg = t.legs[0];
    const e = leg.entryPrice;
    prem.push((e / t.spotAtEntry) * 100);
    const years = leg.expiry ? daysBetween(t.entryDay, leg.expiry) / 365 : 0;
    const iv = impliedVol(meta.type, t.spotAtEntry, leg.strike, years, e, RATE[market]);
    if (iv !== null) ivs.push(iv);
    let hi = 1;
    let lo = 1;
    const span = Math.max(1, daysBetween(t.entryDay, t.exitDay));
    buckets[0].push(1);
    for (const m of t.marks) {
      const p = m.p?.[0];
      if (p === undefined) continue;
      const r = p / e;
      hi = Math.max(hi, r);
      lo = Math.min(lo, r);
      buckets[Math.min(10, Math.round((daysBetween(t.entryDay, m.d) / span) * 10))].push(r);
    }
    adverse.push(hi);
    fav.push(lo);
    if (leg.settled && leg.exitPrice === 0) worthless++;
  }
  return {
    ...meta,
    trades: usable.length,
    premiumPctSpot: median(prem),
    iv: ivs.length ? median(ivs) : null,
    adverseMedian: median(adverse),
    adverseWorst: Math.max(...adverse),
    favourableMedian: median(fav),
    worthlessPct: (worthless / usable.length) * 100,
    decay: buckets.map((b) => (b.length ? median(b) : null)),
  };
}

/** Annualised realised volatility over the previous `window` closes, by trading day. */
export function realisedVol(bars: Bar[], window = 20): Record<Day, number> {
  const out: Record<Day, number> = {};
  const rets: number[] = [];
  for (let i = 1; i < bars.length; i++) {
    if (bars[i - 1].c > 0 && bars[i].c > 0) rets.push(Math.log(bars[i].c / bars[i - 1].c));
    else rets.push(0);
    if (rets.length >= window) {
      const w = rets.slice(-window);
      const mean = w.reduce((a, v) => a + v, 0) / window;
      const v = w.reduce((a, x) => a + (x - mean) ** 2, 0) / (window - 1);
      out[bars[i].d] = Math.sqrt(v * 252);
    }
  }
  return out;
}

export interface UnderlyingYear {
  year: string;
  /** Close-to-close change over the year's bars, %. */
  changePct: number;
  /** Realised volatility over the year, annualised. */
  vol: number;
  /** Largest peak-to-trough fall within the year, %. */
  maxFallPct: number;
}

export function underlyingYears(bars: Bar[]): UnderlyingYear[] {
  const by = new Map<string, Bar[]>();
  for (const b of bars) {
    const y = b.d.slice(0, 4);
    const list = by.get(y) ?? [];
    list.push(b);
    by.set(y, list);
  }
  return [...by.entries()].map(([year, bs]) => {
    let peak = bs[0].c;
    let fall = 0;
    const rets: number[] = [];
    for (let i = 0; i < bs.length; i++) {
      peak = Math.max(peak, bs[i].c);
      fall = Math.min(fall, (bs[i].c - peak) / peak);
      if (i > 0 && bs[i - 1].c > 0) rets.push(Math.log(bs[i].c / bs[i - 1].c));
    }
    const mean = rets.reduce((a, v) => a + v, 0) / Math.max(1, rets.length);
    const v = rets.reduce((a, x) => a + (x - mean) ** 2, 0) / Math.max(1, rets.length - 1);
    return {
      year,
      changePct: ((bs[bs.length - 1].c - bs[0].c) / bs[0].c) * 100,
      vol: Math.sqrt(v * 252),
      maxFallPct: fall * 100,
    };
  });
}

/** Volatility regime of each trade's entry: thirds of the realised volatility seen across the period. */
export function regimeOf(rv: Record<Day, number>): (d: Day) => 'Low vol' | 'Normal vol' | 'High vol' | null {
  const vals = Object.values(rv).sort((a, b) => a - b);
  const lo = vals[Math.floor(vals.length / 3)];
  const hi = vals[Math.floor((vals.length * 2) / 3)];
  return (d) => {
    const v = rv[d];
    if (v === undefined || lo === undefined) return null;
    return v <= lo ? 'Low vol' : v >= hi ? 'High vol' : 'Normal vol';
  };
}
