import type { BacktestConfig, ExitSettings, LegRule } from '../backtest/types';
import type { Candidate, Category, CategorySpace, DiscoverySettings, ExitVariant, StructureId } from './types';

export const CATEGORIES: { id: Category; label: string; note: string }[] = [
  { id: 'yearly', label: 'Yearly', note: 'Annual cycles: the monthly expiry of the chosen month (December by default), entered months ahead.' },
  { id: 'monthly', label: 'Monthly', note: 'Each month-end expiry, entered weeks ahead.' },
  { id: 'weekly', label: 'Weekly', note: 'Every expiry (weekly and month-end), entered days ahead.' },
];

export const STRUCTURES: { id: StructureId; label: string; short: string }[] = [
  { id: 'strangle', label: 'Short Strangle', short: 'Strangle' },
  { id: 'straddle', label: 'Short Straddle', short: 'Straddle' },
  { id: 'call', label: 'OTM Call Selling', short: 'Short call' },
  { id: 'put', label: 'OTM Put Selling', short: 'Short put' },
  { id: 'condor', label: 'Iron Condor', short: 'Iron condor' },
  { id: 'putSpread', label: 'Bull Put Spread', short: 'Put spread' },
  { id: 'callSpread', label: 'Bear Call Spread', short: 'Call spread' },
];

export const structureLabel = (id: StructureId) => STRUCTURES.find((s) => s.id === id)?.label ?? id;
export const categoryLabel = (id: Category) => CATEGORIES.find((c) => c.id === id)?.label ?? id;

export function defaultSpace(category: Category): CategorySpace {
  switch (category) {
    case 'yearly':
      return { on: true, otmPcts: [5, 10, 15, 20], entryDays: [365, 270, 180], months: [12] };
    case 'monthly':
      return { on: true, otmPcts: [3, 5, 7.5, 10], entryDays: [35, 28, 21, 14] };
    case 'weekly':
      return { on: true, otmPcts: [1, 2, 3], entryDays: [7, 5, 3] };
  }
}

/**
 * Exit variants tested for every leg set: hold to expiry, each profit target,
 * each combined stop, each target with each stop, per-leg stops (alone and with
 * each target) and each maximum holding period.
 */
export function exitVariants(s: Pick<DiscoverySettings, 'targetPcts' | 'stopMultiples' | 'legStopMultiples' | 'maxHoldDays'>, legStops: boolean): ExitVariant[] {
  const v = (targetPct: number | null, stopMultiple: number | null, legStopMultiple: number | null, maxHoldDays: number | null): ExitVariant => ({
    id: `t${targetPct ?? '-'}s${stopMultiple ?? '-'}l${legStopMultiple ?? '-'}h${maxHoldDays ?? '-'}`,
    targetPct,
    stopMultiple,
    legStopMultiple,
    maxHoldDays,
  });
  const out: ExitVariant[] = [v(null, null, null, null)];
  for (const t of s.targetPcts) out.push(v(t, null, null, null));
  for (const m of s.stopMultiples) out.push(v(null, m, null, null));
  for (const t of s.targetPcts) for (const m of s.stopMultiples) out.push(v(t, m, null, null));
  if (legStops) {
    for (const l of s.legStopMultiples) {
      out.push(v(null, null, l, null));
      for (const t of s.targetPcts) out.push(v(t, null, l, null));
    }
  }
  for (const h of s.maxHoldDays) out.push(v(null, null, null, h));
  return out;
}

function exitSettings(e: ExitVariant, entryDays: number): ExitSettings {
  return {
    target: { on: e.targetPct !== null, amount: e.targetPct ?? 50, mode: 'creditPct' },
    stop: { on: e.stopMultiple !== null, amount: e.stopMultiple ?? 2, mode: 'creditMultiple' },
    time: { on: e.maxHoldDays !== null, daysBefore: e.maxHoldDays !== null ? Math.max(0, entryDays - e.maxHoldDays) : 1 },
    premium: {
      on: e.legStopMultiple !== null,
      legStopOn: e.legStopMultiple !== null,
      legStopPct: e.legStopMultiple !== null ? (e.legStopMultiple - 1) * 100 : 100,
      legTargetOn: false,
      legTargetPct: 50,
      scope: 'leg',
    },
  };
}

const rule = (action: 'BUY' | 'SELL', type: 'CE' | 'PE', offsetPct: number, s: DiscoverySettings): LegRule => ({
  action,
  type,
  lots: s.lots,
  lotSize: s.lotSize,
  offsetPct,
  offsetPts: 0,
  expiryIndex: 0,
});

interface LegSet {
  structure: StructureId;
  rules: LegRule[];
  call: number | null;
  put: number | null;
  wing: number | null;
}

/** Every leg set to test in a category: each structure at each distance (and call / put distance pair). */
export function legSets(space: CategorySpace, s: DiscoverySettings): LegSet[] {
  const out: LegSet[] = [];
  const pcts = [...new Set(space.otmPcts)].filter((p) => p > 0).sort((a, b) => a - b);
  const w = s.wingPct;
  for (const st of s.structures) {
    if (st === 'straddle') {
      out.push({ structure: st, rules: [rule('SELL', 'CE', 0, s), rule('SELL', 'PE', 0, s)], call: 0, put: 0, wing: null });
      continue;
    }
    for (const p of pcts) {
      const d = p / 100;
      const wd = (p + w) / 100;
      switch (st) {
        case 'strangle':
          out.push({ structure: st, rules: [rule('SELL', 'CE', d, s), rule('SELL', 'PE', -d, s)], call: p, put: p, wing: null });
          if (s.asymmetric) {
            // Neighbouring distances only: a skewed strangle leaning one way, without a full cross product.
            for (const q of pcts) {
              if (q === p || Math.abs(pcts.indexOf(q) - pcts.indexOf(p)) !== 1) continue;
              out.push({ structure: st, rules: [rule('SELL', 'CE', d, s), rule('SELL', 'PE', -q / 100, s)], call: p, put: q, wing: null });
            }
          }
          break;
        case 'call':
          out.push({ structure: st, rules: [rule('SELL', 'CE', d, s)], call: p, put: null, wing: null });
          break;
        case 'put':
          out.push({ structure: st, rules: [rule('SELL', 'PE', -d, s)], call: null, put: p, wing: null });
          break;
        case 'condor':
          out.push({
            structure: st,
            rules: [rule('SELL', 'CE', d, s), rule('BUY', 'CE', wd, s), rule('SELL', 'PE', -d, s), rule('BUY', 'PE', -wd, s)],
            call: p,
            put: p,
            wing: w,
          });
          break;
        case 'putSpread':
          out.push({ structure: st, rules: [rule('SELL', 'PE', -d, s), rule('BUY', 'PE', -wd, s)], call: null, put: p, wing: w });
          break;
        case 'callSpread':
          out.push({ structure: st, rules: [rule('SELL', 'CE', d, s), rule('BUY', 'CE', wd, s)], call: p, put: null, wing: w });
          break;
      }
    }
  }
  return out;
}

const pct = (v: number) => `${Number(v.toFixed(2))}%`;

function paramLabel(ls: LegSet, entryDays: number, e: ExitVariant): string {
  const parts: string[] = [];
  if (ls.structure === 'straddle') parts.push('ATM');
  else if (ls.call !== null && ls.put !== null && ls.call !== ls.put) parts.push(`CE ${pct(ls.call)} / PE ${pct(ls.put)} OTM`);
  else parts.push(`${pct((ls.call ?? ls.put)!)} OTM`);
  if (ls.wing !== null) parts.push(`wing ${pct(ls.wing)}`);
  parts.push(`enter ${entryDays}d`);
  if (e.targetPct !== null) parts.push(`TP ${e.targetPct}%`);
  if (e.stopMultiple !== null) parts.push(`SL ${e.stopMultiple}×`);
  if (e.legStopMultiple !== null) parts.push(`leg SL ${e.legStopMultiple}×`);
  if (e.maxHoldDays !== null) parts.push(`max ${e.maxHoldDays}d`);
  if (e.targetPct === null && e.stopMultiple === null && e.legStopMultiple === null && e.maxHoldDays === null) parts.push('hold to expiry');
  return parts.join(' · ');
}

function years(from: string, to: string) {
  return { startYear: Number(from.slice(0, 4)), endYear: Number(to.slice(0, 4)) };
}

/** The full grid of strategies for the chosen categories. */
export function buildCandidates(s: DiscoverySettings): Candidate[] {
  const out: Candidate[] = [];
  for (const { id: category } of CATEGORIES) {
    const space = s.categories[category];
    if (!space.on) continue;
    for (const ls of legSets(space, s)) {
      const twoShorts = ls.structure === 'strangle' || ls.structure === 'straddle';
      for (const entryDays of [...new Set(space.entryDays)].filter((d) => d >= 1).sort((a, b) => b - a)) {
        for (const e of exitVariants(s, twoShorts)) {
          // A holding cap as long as the trade itself changes nothing.
          if (e.maxHoldDays !== null && e.maxHoldDays >= entryDays) continue;
          const config: BacktestConfig = {
            ...years(s.period.from, s.period.to),
            fromDay: s.period.from,
            toDay: s.period.to,
            interval: 'day',
            expiryFilter: category === 'weekly' ? 'all' : 'monthly',
            expiryMonths: category === 'yearly' ? (space.months?.length ? space.months : [12]) : undefined,
            excluded: [],
            entryDaysBefore: entryDays,
            strikeMode: 'pct',
            // The strike traded must really be at the tested distance: within 0.25% of spot, or a fifth of the distance.
            strikeTolerance: { abs: 0.0025, rel: 0.2 },
            oneAtATime: true,
            // Replaced by the strategy's estimated margin once its trades are known (metrics.ts).
            capital: 1,
            exits: exitSettings(e, entryDays),
            costs: s.costs,
          };
          const name = `${CATEGORIES.find((c) => c.id === category)!.label} ${structureLabel(ls.structure)}`;
          out.push({
            id: [category, ls.structure, ls.call ?? '-', ls.put ?? '-', ls.wing ?? '-', entryDays, e.id].join('|'),
            category,
            structure: ls.structure,
            name,
            params: paramLabel(ls, entryDays, e),
            rules: ls.rules,
            config,
            exit: e,
            otm: { call: ls.call, put: ls.put, wing: ls.wing },
          });
        }
      }
    }
  }
  return out;
}
