import type { Leg } from '../types';
import type { BacktestConfig, Day, ExpiryFilter, LegRule } from './types';

/** "2025-01-30T21:00Z" (US) or "2025-01-30" → "2025-01-30". */
export const expiryDay = (e: string): Day => e.slice(0, 10);

const DAY_MS = 86_400_000;
const dayMs = (d: Day) => Date.parse(`${d}T00:00:00Z`);

export function addDays(d: Day, n: number): Day {
  return new Date(dayMs(d) + n * DAY_MS).toISOString().slice(0, 10);
}

export function daysBetween(a: Day, b: Day): number {
  return Math.round((dayMs(b) - dayMs(a)) / DAY_MS);
}

/**
 * The builder's legs as rules that can be rebuilt on any historical expiry.
 * Strikes become a distance from today's spot (in % and in points); expiries
 * become a position in the expiry sequence counted from the nearest leg's.
 * Returns the rules and today's nearest expiry, or an error to show.
 */
export function legRules(
  legs: Leg[],
  spot: number | null,
  listedExpiries: string[],
): { rules: LegRule[]; baseExpiry: Day | null } | { error: string } {
  if (!legs.length) return { error: 'Add legs to the strategy to backtest it.' };
  if (!spot || !(spot > 0)) return { error: 'Waiting for the underlying price, needed to measure each strike’s distance from spot.' };
  const optionLegs = legs.filter((l) => l.type !== 'EQ');
  if (optionLegs.some((l) => !l.expiry)) return { error: 'Every option and futures leg needs an expiry.' };

  const listed = [...new Set(listedExpiries.map(expiryDay))].sort();
  const legDays = [...new Set(optionLegs.map((l) => expiryDay(l.expiry!)))].sort();
  const base = legDays[0] ?? null;
  // Position in the listed sequence; legs on expiries the chain doesn't list fall back to their order among the legs.
  const position = (d: Day) => {
    const i = listed.indexOf(d);
    const b = base ? listed.indexOf(base) : -1;
    return i >= 0 && b >= 0 ? i - b : legDays.indexOf(d);
  };

  const rules = legs.map((l): LegRule => {
    const option = l.type === 'CE' || l.type === 'PE';
    return {
      action: l.action,
      type: l.type,
      lots: l.lots,
      lotSize: l.lotSize,
      offsetPct: option ? (l.strike - spot) / spot : 0,
      offsetPts: option ? l.strike - spot : 0,
      expiryIndex: l.type === 'EQ' || !l.expiry ? 0 : position(expiryDay(l.expiry)),
    };
  });
  return { rules, baseExpiry: base };
}

/** A monthly expiry: the last expiry of its calendar month in the list. */
export function isMonthlyExpiry(d: Day, all: Day[]): boolean {
  const month = d.slice(0, 7);
  return !all.some((e) => e > d && e.slice(0, 7) === month);
}

export function filterExpiries(all: Day[], filter: ExpiryFilter): Day[] {
  if (filter === 'all') return all;
  return all.filter((d) => isMonthlyExpiry(d, all) === (filter === 'monthly'));
}

/** Defaults that copy the strategy as built: its days to expiry, and monthly if it's on a monthly expiry. */
export function defaultsFromStrategy(baseExpiry: Day | null, listedExpiries: string[], today = new Date()): Pick<BacktestConfig, 'entryDaysBefore' | 'expiryFilter'> {
  const listed = [...new Set(listedExpiries.map(expiryDay))].sort();
  if (!baseExpiry) return { entryDaysBefore: 7, expiryFilter: 'all' };
  const dte = daysBetween(today.toISOString().slice(0, 10), baseExpiry);
  return {
    entryDaysBefore: Math.min(90, Math.max(1, dte)),
    expiryFilter: listed.length > 1 && isMonthlyExpiry(baseExpiry, listed) && listed.some((e) => !isMonthlyExpiry(e, listed)) ? 'monthly' : 'all',
  };
}

/** Rule as a short label: "SELL 2× CE ATM+1.5% · next expiry". */
export function ruleLabel(r: LegRule, mode: 'pct' | 'points', price: (v: number) => string): string {
  const head = `${r.action} ${r.lots}× ${r.type}`;
  if (r.type === 'EQ') return `${head} (underlying)`;
  const exp = r.expiryIndex === 0 ? '' : ` · expiry +${r.expiryIndex}`;
  if (r.type === 'FUT') return `${head}${exp}`;
  const off =
    mode === 'pct'
      ? Math.abs(r.offsetPct) < 0.0005
        ? 'ATM'
        : `ATM${r.offsetPct > 0 ? '+' : '−'}${Math.abs(r.offsetPct * 100).toFixed(2)}%`
      : Math.abs(r.offsetPts) < 1e-9
        ? 'ATM'
        : `ATM${r.offsetPts > 0 ? '+' : '−'}${price(Math.abs(r.offsetPts))}`;
  return `${head} ${off}${exp}`;
}
