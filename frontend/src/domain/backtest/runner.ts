import { selectContract, simulateTrade, tradingDayOnOrBefore, type PlannedLeg } from './engine';
import { addDays, filterExpiries } from './rules';
import type { BacktestConfig, BacktestResult, Bar, Day, HistContract, HistoricalProvider, LegRule, SkippedExpiry, Trade } from './types';

export interface RunProgress {
  done: number;
  total: number;
  current: Day | null;
}

export class BacktestCancelled extends Error {
  constructor() {
    super('Backtest cancelled');
    this.name = 'BacktestCancelled';
  }
}

/** Problems with the settings that would make every trade meaningless; empty when they're fine. */
export function validateConfig(c: BacktestConfig): string[] {
  const out: string[] = [];
  if (c.endYear < c.startYear) out.push('End year is before the start year.');
  if (!(c.entryDaysBefore >= 1)) out.push('Enter at least 1 day before expiry.');
  if (c.exits.time.on && c.exits.time.daysBefore >= c.entryDaysBefore) out.push('The time exit must come after entry: exit days before expiry must be fewer than entry days.');
  if (c.exits.target.on && !(c.exits.target.amount > 0)) out.push('Set a target profit above zero, or turn it off.');
  if (c.exits.stop.on && !(c.exits.stop.amount > 0)) out.push('Set a stop loss above zero, or turn it off.');
  if (c.exits.premium.on && !c.exits.premium.legStopOn && !c.exits.premium.legTargetOn) out.push('Premium exit is on but neither its stop nor its target is.');
  if (!(c.capital > 0)) out.push('Capital per trade must be above zero (it is the base for return %).');
  return out;
}

/** Base expiries in the chosen years, after the monthly / weekly filter and the user's unticks. */
export function baseExpiries(all: Day[], c: Pick<BacktestConfig, 'startYear' | 'endYear' | 'expiryFilter' | 'excluded'>): Day[] {
  const from = `${c.startYear}-01-01`;
  const to = `${c.endYear}-12-31`;
  const excluded = new Set(c.excluded);
  return filterExpiries(all, c.expiryFilter).filter((d) => d >= from && d <= to && !excluded.has(d));
}

/**
 * Runs the strategy on every chosen historical expiry, oldest first. Data is
 * fetched expiry by expiry (only the contracts each trade needs), so a run
 * over years of weekly expiries stays within the broker's rate limits.
 */
export async function runBacktest(opts: {
  provider: HistoricalProvider;
  rules: LegRule[];
  config: BacktestConfig;
  symbol: string;
  strategyName: string;
  signal?: AbortSignal;
  onProgress?: (p: RunProgress) => void;
  today?: Day;
}): Promise<BacktestResult> {
  const { provider, rules, config, signal, onProgress } = opts;
  const check = () => {
    if (signal?.aborted) throw new BacktestCancelled();
  };
  const today = opts.today ?? new Date().toISOString().slice(0, 10);
  const lastDay = addDays(today, -1);
  const from = `${config.startYear}-01-01`;
  const to = `${config.endYear}-12-31` < lastDay ? `${config.endYear}-12-31` : lastDay;
  const maxIndex = Math.max(0, ...rules.map((r) => r.expiryIndex));

  // Later-expiry legs need expiries past the range's end.
  const all = (await provider.expiries(from, addDays(to, 120))).filter((d) => d <= lastDay);
  check();
  const bases = baseExpiries(all, config).filter((d) => d <= to);
  const skipped: SkippedExpiry[] = [];
  const trades: Trade[] = [];
  if (!bases.length) {
    return { config, source: provider.label, sourceId: provider.id, priceNote: provider.priceNote, symbol: opts.symbol, strategyName: opts.strategyName, trades, skipped, ranAt: Date.now() };
  }

  const underlying: Bar[] = await provider.underlying(addDays(bases[0], -(config.entryDaysBefore + 10)), bases[bases.length - 1], config.interval);
  check();
  const days = [...new Set(underlying.map((b) => b.d))];
  const lastBarOf = new Map<Day, Bar>();
  for (const b of underlying) lastBarOf.set(b.d, b);
  const contractsCache = new Map<Day, HistContract[]>();
  const contractsFor = async (d: Day) => {
    let c = contractsCache.get(d);
    if (!c) {
      c = await provider.contracts(d);
      contractsCache.set(d, c);
    }
    return c;
  };

  let lastExit: Day | null = null;
  for (let n = 0; n < bases.length; n++) {
    check();
    const E = bases[n];
    onProgress?.({ done: n, total: bases.length, current: E });
    const skip = (reason: string) => skipped.push({ expiry: E, reason });

    const entryDay = tradingDayOnOrBefore(days, addDays(E, -config.entryDaysBefore), addDays(E, -(config.entryDaysBefore + 10)));
    if (!entryDay || entryDay >= E) {
      skip('No underlying data around the entry date');
      continue;
    }
    if (config.oneAtATime && lastExit && entryDay < lastExit) {
      skip(`Previous trade still open on ${entryDay}`);
      continue;
    }
    const spot = lastBarOf.get(entryDay)!.c;
    const at = all.indexOf(E);
    if (at + maxIndex >= all.length) {
      skip(`No expiry ${maxIndex} after this one in the data`);
      continue;
    }

    const planned: PlannedLeg[] = [];
    let problem: string | null = null;
    for (const r of rules) {
      if (r.type === 'EQ') {
        planned.push({ rule: r, contract: null, qty: r.lots * r.lotSize, bars: [] });
        continue;
      }
      const expiry = all[at + r.expiryIndex];
      let listed = await contractsFor(expiry);
      // Where the source can say which contracts had a price on the entry day, pick among those.
      if (provider.quotedOn) {
        const quoted = await provider.quotedOn(expiry, entryDay);
        listed = listed.filter((c) => quoted.has(c.key));
      }
      const contract = selectContract(listed, r, spot, config.strikeMode);
      if (!contract) {
        problem = `No ${r.type === 'FUT' ? 'futures contract' : `${r.type} strikes`} ${provider.quotedOn ? `priced on ${entryDay}` : 'listed'} for ${expiry}`;
        break;
      }
      planned.push({ rule: r, contract, qty: r.lots * (contract.lotSize ?? r.lotSize), bars: [] });
    }
    check();
    if (problem) {
      skip(problem);
      continue;
    }
    const keys = [...new Set(planned.flatMap((p) => (p.contract ? [p.contract.key] : [])))];
    const bars = keys.length ? await provider.bars(keys, entryDay, E, config.interval) : {};
    check();
    for (const p of planned) p.bars = p.contract ? (bars[p.contract.key] ?? []) : [];

    const timeExitDay = config.exits.time.on ? tradingDayOnOrBefore(days, addDays(E, -config.exits.time.daysBefore)) : null;
    const outcome = simulateTrade({
      baseExpiry: E,
      entryDay,
      timeExitDay: timeExitDay && timeExitDay > entryDay ? timeExitDay : null,
      legs: planned,
      underlying,
      interval: config.interval,
      config,
    });
    if ('skip' in outcome) {
      skip(outcome.skip);
      continue;
    }
    trades.push(outcome.trade);
    lastExit = outcome.trade.exitDay;
  }
  onProgress?.({ done: bases.length, total: bases.length, current: null });

  return { config, source: provider.label, sourceId: provider.id, priceNote: provider.priceNote, symbol: opts.symbol, strategyName: opts.strategyName, trades, skipped, ranAt: Date.now() };
}
