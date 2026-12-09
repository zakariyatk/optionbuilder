import type { BacktestConfig, BacktestResult, CostSettings, Day, LegRule } from '../backtest/types';
import type { PremiumRow, UnderlyingYear } from './premium';

/**
 * New Discovery: a grid of option-selling strategies, each backtested on
 * historical premiums with the backtest engine (domain/backtest), then
 * measured and ranked. Nothing here prices an option with a model: every
 * result comes from the provider's historical prices, and a strategy with too
 * little data is reported as such rather than filled in.
 */

/** Which expiry cycle a strategy trades. */
export type Category = 'yearly' | 'monthly' | 'weekly';

export type StructureId = 'strangle' | 'straddle' | 'call' | 'put' | 'condor' | 'putSpread' | 'callSpread';

/** How positions are closed besides expiry. */
export interface ExitVariant {
  id: string;
  /** Book profit at this % of the entry credit. */
  targetPct: number | null;
  /** Close everything when the position's premium reaches this multiple of the credit. */
  stopMultiple: number | null;
  /** Close a leg alone when its premium reaches this multiple of its own entry premium. */
  legStopMultiple: number | null;
  /** Close everything after holding this many calendar days. */
  maxHoldDays: number | null;
}

/** The search space for one category. */
export interface CategorySpace {
  on: boolean;
  /** Distances out of the money, % of spot, for short strikes. */
  otmPcts: number[];
  /** Calendar days before expiry to enter. */
  entryDays: number[];
  /** Yearly: which months' monthly expiries count as annual cycles (12 = December). */
  months?: number[];
}

export interface DiscoverySettings {
  market: 'IN' | 'US';
  symbol: string;
  /** Period of base expiries tested. */
  period: { kind: '1y' | '3y' | '5y' | '10y' | 'custom'; from: Day; to: Day };
  categories: Record<Category, CategorySpace>;
  structures: StructureId[];
  /** Protective wing for iron condors and credit spreads, % of spot beyond the short strike. */
  wingPct: number;
  /** Also test strangles with different call and put distances. */
  asymmetric: boolean;
  targetPcts: number[];
  stopMultiples: number[];
  legStopMultiples: number[];
  maxHoldDays: number[];
  /** Below this many trades a strategy isn't ranked: too little history to judge it. */
  minTrades: number;
  lots: number;
  /** Units per lot when the data has no lot size (US: 100). */
  lotSize: number;
  costs: CostSettings;
}

/** One strategy to test: its legs as rules, and the backtest settings that encode its entry and exits. */
export interface Candidate {
  id: string;
  category: Category;
  structure: StructureId;
  name: string;
  /** Short label of the parameters: "10% OTM · enter 30d · TP 50% · SL 2×". */
  params: string;
  rules: LegRule[];
  config: BacktestConfig;
  exit: ExitVariant;
  otm: { call: number | null; put: number | null; wing: number | null };
}

export interface Metrics {
  totalTrades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  grossTotal: number;
  costsTotal: number;
  netTotal: number;
  avgWin: number;
  avgLoss: number;
  avgTrade: number;
  maxProfit: number;
  maxLoss: number;
  maxDrawdown: number;
  maxDrawdownPct: number;
  profitFactor: number | null;
  /** Peak margin a single trade needed (estimated, see margin.ts): the capital the strategy requires. */
  capitalRequired: number;
  /** Average margin per trade. */
  avgMargin: number;
  /** Net P&L over the capital required. */
  roiPct: number;
  /** ROI per year of the tested span; null under ~3 months, where annualising misleads. */
  annualisedPct: number | null;
  avgHoldingDays: number;
  maxConsecutiveLosses: number;
  /** Share of calendar years with any trade that ended in profit. */
  profitableYearsPct: number;
  /** Worst mark-to-market point inside a trade, averaged and worst (≤ 0). */
  avgAdverse: number;
  worstAdverse: number;
  /** Best mark-to-market point inside a trade, averaged. */
  avgFavourable: number;
  /** Trades whose marks used a stale (last traded) price. */
  staleTrades: number;
  /** Trades marked on some day from the day's quoted chain because their contract had no quote (absent on older saved runs). */
  estimatedTrades?: number;
  /** Expiries the strategy could have traded, and how many it did. */
  eligible: number;
  coveragePct: number;
  firstDay: Day | null;
  lastDay: Day | null;
}

export interface ScoreParts {
  /** 0–100 overall; null when not ranked (too few trades). */
  total: number | null;
  /** Percentile (0–1) of each part among the ranked strategies. */
  parts: { label: string; value: number; weight: number }[];
}

export interface StrategyResult {
  candidate: Candidate;
  /**
   * The full backtest (every trade, marked daily), kept for the top strategies; the rest keep only
   * their metrics and are re-run from the data on demand (`hydrate`), so a large run stays small.
   */
  result?: BacktestResult;
  metrics: Metrics;
  score: ScoreParts;
  /** Margin estimate per trade, in trade order (with `result`). */
  margins?: number[];
  /** Net P&L per calendar year, for cards and comparisons without the full result. */
  years: { year: string; net: number }[];
  /**
   * Other exit settings that produced exactly the same trades (their rules never triggered on this
   * data), merged into this, the simplest of them. Their parameter labels.
   */
  equivalent?: string[];
  /** Why expiries were skipped, most frequent first. */
  skipReasons: { reason: string; count: number }[];
}

export interface DiscoveryRun {
  id: string;
  createdAt: number;
  settings: DiscoverySettings;
  source: string;
  sourceId: BacktestResult['sourceId'];
  priceNote?: string;
  /** Expiries with data in the period, per category, for the coverage panel. */
  coverage: { category: Category; expiries: number; from: Day | null; to: Day | null }[];
  tested: number;
  /** Strategies with enough trades to rank, best first, then the rest. */
  results: StrategyResult[];
  /** Premium behaviour from the single-leg hold-to-expiry runs. */
  premium: PremiumRow[];
  /** The underlying's 20-day realised volatility by day, and its yearly summary, for market-condition views. */
  rv: Record<Day, number>;
  underlyingYears: UnderlyingYear[];
  /** Candidates that produced no trade at all, grouped by their main reason. */
  noData: { category: Category; reason: string; count: number }[];
  durationMs: number;
}
