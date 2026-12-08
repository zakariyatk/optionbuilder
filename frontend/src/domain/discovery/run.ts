import { addDays } from '../backtest/rules';
import { BacktestCancelled, baseExpiries, runBacktest } from '../backtest/runner';
import type { Day, HistoricalProvider } from '../backtest/types';
import { cachedProvider } from './cachedProvider';
import { buildCandidates } from './candidates';
import { groupReasons, scoreAll, strategyMetrics, withMargins } from './metrics';
import { premiumRow, realisedVol, underlyingYears, type PremiumRow } from './premium';
import type { Candidate, Category, DiscoveryRun, DiscoverySettings, StrategyResult } from './types';

export interface DiscoveryProgress {
  done: number;
  total: number;
  current: string | null;
  /** Strategies with trades so far. */
  found: number;
}

/** How many of the best strategies keep their full backtest (per category); the rest are re-run on demand. */
export const KEEP_FULL = 25;

/** Gives the browser a frame between strategies so the page stays responsive during a long run. */
const breathe = () => new Promise<void>((r) => setTimeout(r, 0));

const yearsOf = (trades: { exitDay: Day; net: number }[]) => {
  const m = new Map<string, number>();
  for (const t of trades) m.set(t.exitDay.slice(0, 4), (m.get(t.exitDay.slice(0, 4)) ?? 0) + t.net);
  return [...m.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([year, net]) => ({ year, net }));
};

/** Fewest trades for a strategy to be ranked: yearly cycles give one trade a year, so they need at most 3. */
export const minTradesFor = (cat: Category, minTrades: number) => (cat === 'yearly' ? Math.min(minTrades, 3) : minTrades);

/** Backtests one candidate and measures it. */
export async function testCandidate(
  provider: HistoricalProvider,
  c: Candidate,
  settings: Pick<DiscoverySettings, 'market' | 'symbol'>,
  opts: { signal?: AbortSignal; today?: Day } = {},
): Promise<Omit<StrategyResult, 'score'>> {
  const raw = await runBacktest({ provider, rules: c.rules, config: c.config, symbol: settings.symbol, strategyName: `${c.name} (${c.params})`, signal: opts.signal, today: opts.today });
  const { result, margins } = withMargins(raw, settings.market);
  return {
    candidate: c,
    result,
    margins,
    metrics: strategyMetrics(result, margins),
    years: yearsOf(result.trades),
    skipReasons: groupReasons(result.skipped.map((s) => s.reason)),
  };
}

/**
 * Runs a discovery: builds the candidate grid, backtests every candidate on
 * the provider's historical prices (each fetched once, see cachedProvider),
 * measures and ranks them, and keeps the full backtest of the best ones.
 */
export async function runDiscovery(opts: {
  provider: HistoricalProvider;
  settings: DiscoverySettings;
  signal?: AbortSignal;
  onProgress?: (p: DiscoveryProgress) => void;
  today?: Day;
}): Promise<DiscoveryRun> {
  const { settings, signal, onProgress } = opts;
  const started = Date.now();
  const candidates = buildCandidates(settings);
  const maxEntry = Math.max(1, ...candidates.map((c) => c.config.entryDaysBefore));
  const provider = cachedProvider(opts.provider, maxEntry + 15);
  const check = () => {
    if (signal?.aborted) throw new BacktestCancelled();
  };

  // Data coverage per category, and the underlying for the market-condition views.
  const allExpiries = await provider.expiries(settings.period.from, addDays(settings.period.to, 400));
  check();
  const coverage: DiscoveryRun['coverage'] = [];
  for (const cat of ['yearly', 'monthly', 'weekly'] as Category[]) {
    const c = candidates.find((x) => x.category === cat);
    if (!c) continue;
    const bases = baseExpiries(allExpiries, c.config);
    coverage.push({ category: cat, expiries: bases.length, from: bases[0] ?? null, to: bases[bases.length - 1] ?? null });
  }
  let rv: Record<Day, number> = {};
  let years: DiscoveryRun['underlyingYears'] = [];
  try {
    const bars = await provider.underlying(addDays(settings.period.from, -(maxEntry + 40)), settings.period.to, 'day');
    rv = realisedVol(bars);
    years = underlyingYears(bars.filter((b) => b.d >= settings.period.from));
  } catch {
    // The views that need the underlying say so; the strategies don't depend on this.
  }

  const results: Omit<StrategyResult, 'score'>[] = [];
  const seen = new Map<string, Omit<StrategyResult, 'score'>>();
  const premium: PremiumRow[] = [];
  const noData = new Map<string, { category: Category; reason: string; count: number }>();
  let lastBreath = Date.now();
  for (let i = 0; i < candidates.length; i++) {
    check();
    const c = candidates[i];
    onProgress?.({ done: i, total: candidates.length, current: `${c.name} · ${c.params}`, found: results.length });
    let r: Omit<StrategyResult, 'score'> | null = null;
    let failure: string | null = null;
    try {
      r = await testCandidate(provider, c, settings, { signal, today: opts.today });
    } catch (e) {
      if (e instanceof BacktestCancelled) throw e;
      failure = e instanceof Error ? e.message : String(e);
    }
    if (r && r.metrics.totalTrades > 0) {
      // Single-leg, hold-to-expiry runs feed the premium analysis before their marks are dropped.
      const plain = c.exit.targetPct === null && c.exit.stopMultiple === null && c.exit.legStopMultiple === null && c.exit.maxHoldDays === null;
      if (plain && (c.structure === 'call' || c.structure === 'put')) {
        const row = premiumRow(
          r.result!.trades,
          { category: c.category, type: c.structure === 'call' ? 'CE' : 'PE', otmPct: (c.otm.call ?? c.otm.put)!, entryDays: c.config.entryDaysBefore },
          settings.market,
        );
        if (row) premium.push(row);
      }
      // Same leg set and entry with exactly the same trades as a simpler exit variant: its extra
      // rules never fired on this data, so it is folded into that one instead of listed again.
      const sig = `${c.category}|${c.structure}|${c.otm.call}|${c.otm.put}|${c.otm.wing}|${c.config.entryDaysBefore}|${r.result!.trades.map((t) => `${t.entryDay}${t.exitDay}${t.net.toFixed(2)}`).join(',')}`;
      const twin = seen.get(sig);
      if (twin) (twin.equivalent ??= []).push(c.params);
      else {
        // Only metrics stay in memory during the run; the best strategies are re-run in full at the end.
        delete r.result;
        delete r.margins;
        seen.set(sig, r);
        results.push(r);
      }
    } else {
      const reason = failure ?? r?.skipReasons[0]?.reason ?? 'No expiries in the period';
      const k = `${c.category}|${reason}`;
      const g = noData.get(k) ?? { category: c.category, reason, count: 0 };
      g.count++;
      noData.set(k, g);
    }
    if (Date.now() - lastBreath > 40) {
      await breathe();
      lastBreath = Date.now();
    }
  }
  onProgress?.({ done: candidates.length, total: candidates.length, current: null, found: results.length });

  // Rank, then re-run the best of each category in full (served from the cache, so quick).
  // Each cycle is ranked among its own kind: a yearly strategy has a few trades where a weekly one has
  // hundreds, so mixing them would rank on frequency. Yearly cycles need fewer trades to be ranked.
  const ranked = (['yearly', 'monthly', 'weekly'] as Category[])
    .flatMap((cat) => scoreAll(results.filter((r) => r.candidate.category === cat), minTradesFor(cat, settings.minTrades)))
    .sort((a, b) => (b.score.total ?? -1) - (a.score.total ?? -1) || b.metrics.netTotal - a.metrics.netTotal);
  const kept = new Map<Category, number>();
  for (let i = 0; i < ranked.length; i++) {
    const r = ranked[i];
    const n = kept.get(r.candidate.category) ?? 0;
    if (r.score.total === null || n >= KEEP_FULL) continue;
    kept.set(r.candidate.category, n + 1);
    check();
    ranked[i] = await hydrate(provider, { settings }, r, signal, opts.today);
    if (Date.now() - lastBreath > 40) {
      await breathe();
      lastBreath = Date.now();
    }
  }

  return {
    id: crypto.randomUUID(),
    createdAt: Date.now(),
    settings,
    source: provider.label,
    sourceId: provider.id,
    priceNote: provider.priceNote,
    coverage,
    tested: candidates.length,
    results: ranked,
    premium,
    rv,
    underlyingYears: years,
    noData: [...noData.values()].sort((a, b) => b.count - a.count),
    durationMs: Date.now() - started,
  };
}

/** Re-runs one strategy of a saved run to get its full backtest again. */
export async function hydrate(
  provider: HistoricalProvider,
  run: Pick<DiscoveryRun, 'settings'>,
  r: StrategyResult,
  signal?: AbortSignal,
  today?: Day,
): Promise<StrategyResult> {
  if (r.result) return r;
  const full = await testCandidate(provider, r.candidate, run.settings, { signal, today });
  return { ...r, result: full.result, margins: full.margins };
}
