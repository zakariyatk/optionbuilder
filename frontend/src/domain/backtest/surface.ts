import { bsPrice, impliedVol } from '../blackScholes';
import { daysBetween } from './rules';
import type { Day } from './types';

/**
 * Values a contract on a day it has no quote of its own, from the option
 * chain that WAS quoted that day: the day's implied volatilities, read at the
 * contract's moneyness and time to expiry.
 *
 * End-of-day sources such as DoltHub record a rolling grid of strikes and a
 * rolling set of expiries, so a contract held for a month is often quoted on
 * only one or two days of its life. Marking it at that one stale quote for the
 * rest of the trade hides every adverse move: losses, drawdowns and stops
 * never show until expiry. Reading the day's own quotes keeps each mark tied
 * to that day's market.
 *
 * - Each expiry's forward comes from put-call parity at strikes near the money
 *   (median of call − put + strike), so the mark is consistent with the option
 *   quotes even when the recorded underlying close was taken at another time.
 * - Volatilities are solved (undiscounted Black-76) from out-of-the-money
 *   quotes only, interpolated linearly in log-moneyness and held flat past the
 *   quoted strikes.
 * - An expiry not quoted that day is interpolated in total variance between
 *   the quoted expiries either side of it, or takes the nearest one's
 *   volatility when it lies outside them.
 * - The value is never below intrinsic value at the day's underlying close.
 */

export interface ChainQuote {
  type: 'CE' | 'PE';
  strike: number;
  price: number;
}

interface Smile {
  expiry: Day;
  years: number;
  forward: number;
  /** Ascending in k = ln(K / F). */
  points: { k: number; vol: number }[];
}

const YEAR = 365;
/** Shortest time to expiry used, so a same-day expiry still has a defined volatility. */
const MIN_YEARS = 0.5 / YEAR;

function median(v: number[]): number {
  const s = [...v].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function buildSmile(day: Day, expiry: Day, quotes: ChainQuote[], spot: number): Smile | null {
  const years = Math.max(daysBetween(day, expiry) / YEAR, MIN_YEARS);
  const calls = new Map<number, number>();
  const puts = new Map<number, number>();
  for (const q of quotes) (q.type === 'CE' ? calls : puts).set(q.strike, q.price);
  // Forward from parity on the strikes nearest the money.
  const pairs = [...calls.keys()].filter((k) => puts.has(k)).sort((a, b) => Math.abs(a - spot) - Math.abs(b - spot)).slice(0, 4);
  const forward = pairs.length ? median(pairs.map((k) => calls.get(k)! - puts.get(k)! + k)) : spot;
  if (!(forward > 0) || Math.abs(forward / spot - 1) > 0.1) return null;

  const points: { k: number; vol: number }[] = [];
  for (const q of quotes) {
    const otm = q.type === 'PE' ? q.strike < forward : q.strike >= forward;
    if (!otm || !(q.price > 0)) continue;
    const vol = impliedVol(q.type, forward, q.strike, years, q.price, 0, 0);
    if (vol !== null && vol > 0.01 && vol < 4) points.push({ k: Math.log(q.strike / forward), vol });
  }
  if (points.length < 2) return null;
  points.sort((a, b) => a.k - b.k);
  return { expiry, years, forward, points };
}

function volAt(s: Smile, k: number): number {
  const p = s.points;
  if (k <= p[0].k) return p[0].vol;
  if (k >= p[p.length - 1].k) return p[p.length - 1].vol;
  let i = 1;
  while (p[i].k < k) i++;
  const a = p[i - 1];
  const b = p[i];
  return a.vol + ((b.vol - a.vol) * (k - a.k)) / (b.k - a.k);
}

/** A day's quoted chain, ready to value any contract on it. */
export class DaySurface {
  private smiles: Smile[];

  constructor(
    readonly day: Day,
    readonly spot: number,
    chain: Map<Day, ChainQuote[]>,
  ) {
    this.smiles = [...chain.entries()]
      .filter(([e]) => e > day)
      .map(([e, q]) => buildSmile(day, e, q, spot))
      .filter((s): s is Smile => s !== null)
      .sort((a, b) => a.years - b.years);
  }

  get usable(): boolean {
    return this.smiles.length > 0;
  }

  /** Estimated value of a contract that day, or null when the day's chain can't say. */
  value(type: 'CE' | 'PE', strike: number, expiry: Day): number | null {
    if (!this.smiles.length) return null;
    const intrinsic = Math.max(0, type === 'CE' ? this.spot - strike : strike - this.spot);
    if (expiry <= this.day) return intrinsic;
    const years = Math.max(daysBetween(this.day, expiry) / YEAR, MIN_YEARS);
    const s = this.smiles;
    let vol: number;
    let forward: number;
    const exact = s.find((x) => x.expiry === expiry);
    if (exact) {
      forward = exact.forward;
      vol = volAt(exact, Math.log(strike / forward));
    } else {
      const after = s.findIndex((x) => x.years > years);
      const lo = after < 0 ? s[s.length - 1] : after === 0 ? null : s[after - 1];
      const hi = after < 0 ? null : s[after];
      if (lo && hi) {
        const w = (years - lo.years) / (hi.years - lo.years);
        forward = lo.forward + (hi.forward - lo.forward) * w;
        const k = Math.log(strike / forward);
        const v1 = volAt(lo, k);
        const v2 = volAt(hi, k);
        const total = v1 * v1 * lo.years + (v2 * v2 * hi.years - v1 * v1 * lo.years) * w;
        vol = Math.sqrt(Math.max(total, 0) / years);
      } else {
        const near = (lo ?? hi)!;
        forward = near.forward;
        vol = volAt(near, Math.log(strike / forward));
      }
    }
    const price = bsPrice(type, forward, strike, years, vol, 0, 0);
    return Number.isFinite(price) ? Math.max(price, intrinsic) : null;
  }
}
