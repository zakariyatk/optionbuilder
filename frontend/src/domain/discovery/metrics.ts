import { backtestStats } from '../backtest/stats';
import { ESTIMATED_NOTE } from '../backtest/engine';
import { daysBetween } from '../backtest/rules';
import type { BacktestResult, Trade } from '../backtest/types';
import { tradeMargin } from './margin';
import type { Metrics, ScoreParts, StrategyResult } from './types';

/** Longest run of losing trades, in trade order. */
export function maxConsecutiveLosses(trades: Trade[]): number {
  let run = 0;
  let best = 0;
  for (const t of trades) {
    run = t.net < 0 ? run + 1 : 0;
    best = Math.max(best, run);
  }
  return best;
}

const STALE = /last traded price/i;

/**
 * Everything the dashboards show for one strategy, from its trades and the
 * margin each needed. Money figures are net of costs unless named gross.
 */
export function strategyMetrics(result: BacktestResult, margins: number[]): Metrics {
  const trades = result.trades;
  const capitalRequired = margins.length ? Math.max(...margins) : 0;
  const s = backtestStats(trades, capitalRequired);
  const first = trades[0]?.entryDay ?? null;
  const last = trades.length ? trades[trades.length - 1].exitDay : null;
  const spanYears = first && last ? daysBetween(first, last) / 365 : 0;
  const roiPct = capitalRequired > 0 ? (s.totalNet / capitalRequired) * 100 : 0;

  const years = new Map<string, number>();
  for (const t of trades) years.set(t.exitDay.slice(0, 4), (years.get(t.exitDay.slice(0, 4)) ?? 0) + t.net);
  const yearVals = [...years.values()];

  let adverseSum = 0;
  let worstAdverse = 0;
  let favourableSum = 0;
  for (const t of trades) {
    let lo = 0;
    let hi = 0;
    for (const m of t.marks) {
      lo = Math.min(lo, m.v);
      hi = Math.max(hi, m.v);
    }
    adverseSum += lo;
    favourableSum += hi;
    worstAdverse = Math.min(worstAdverse, lo);
  }
  const n = trades.length;
  const eligible = trades.length + result.skipped.length;

  return {
    totalTrades: n,
    wins: s.wins,
    losses: s.losses,
    winRatePct: s.winRatePct,
    grossTotal: s.grossTotal,
    costsTotal: s.costsTotal,
    netTotal: s.totalNet,
    avgWin: s.avgWin,
    avgLoss: s.avgLoss,
    avgTrade: n ? s.totalNet / n : 0,
    maxProfit: s.maxProfit,
    maxLoss: s.maxLoss,
    maxDrawdown: s.maxDrawdown,
    maxDrawdownPct: s.maxDrawdownPct,
    profitFactor: s.profitFactor,
    capitalRequired,
    avgMargin: margins.length ? margins.reduce((a, v) => a + v, 0) / margins.length : 0,
    roiPct,
    annualisedPct: spanYears >= 0.25 ? roiPct / spanYears : null,
    avgHoldingDays: s.avgHoldingDays,
    maxConsecutiveLosses: maxConsecutiveLosses(trades),
    profitableYearsPct: yearVals.length ? (yearVals.filter((v) => v > 0).length / yearVals.length) * 100 : 0,
    avgAdverse: n ? adverseSum / n : 0,
    worstAdverse,
    avgFavourable: n ? favourableSum / n : 0,
    staleTrades: trades.filter((t) => t.notes.some((x) => STALE.test(x))).length,
    estimatedTrades: trades.filter((t) => t.notes.includes(ESTIMATED_NOTE)).length,
    eligible,
    coveragePct: eligible ? (n / eligible) * 100 : 0,
    firstDay: first,
    lastDay: last,
  };
}

/**
 * The result as the backtest views expect it: capital set to the strategy's
 * required margin and each trade's return measured on its own margin.
 */
export function withMargins(result: BacktestResult, market: 'IN' | 'US'): { result: BacktestResult; margins: number[] } {
  const margins = result.trades.map((t) => tradeMargin(t, market));
  const capital = margins.length ? Math.max(...margins) : 1;
  return {
    margins,
    result: {
      ...result,
      config: { ...result.config, capital },
      trades: result.trades.map((t, i) => ({ ...t, returnPct: margins[i] > 0 ? (t.net / margins[i]) * 100 : 0 })),
    },
  };
}

/** Skip reasons with dates taken out, so the same cause groups together. */
export function groupReasons(reasons: string[]): { reason: string; count: number }[] {
  // Grouped on the text with dates and numbers taken out; shown as the first example, prefixed "e.g." when several.
  const m = new Map<string, { example: string; count: number }>();
  for (const r of reasons) {
    const k = r.replace(/\d{4}-\d{2}-\d{2}/g, '…').replace(/\b\d[\d,.]*\b/g, '#');
    const g = m.get(k) ?? { example: r, count: 0 };
    g.count++;
    m.set(k, g);
  }
  return [...m.values()].map(({ example, count }) => ({ reason: count > 1 ? `e.g. ${example}` : example, count })).sort((a, b) => b.count - a.count);
}

const WEIGHTS = [
  { label: 'Return / drawdown', weight: 0.25 },
  { label: 'Profit factor', weight: 0.2 },
  { label: 'ROI', weight: 0.15 },
  { label: 'Consistency (profitable years)', weight: 0.15 },
  { label: 'Worst trade vs capital', weight: 0.1 },
  { label: 'Win rate', weight: 0.1 },
  { label: 'Sample size', weight: 0.05 },
];

function features(m: Metrics): number[] {
  const dd = Math.abs(m.maxDrawdown);
  const scale = Math.max(m.capitalRequired, 1);
  return [
    // Net over drawdown; a strategy that never drew down is measured against 1% of its capital.
    m.netTotal / Math.max(dd, scale * 0.01),
    m.profitFactor === null ? (m.netTotal > 0 ? 10 : 0) : Math.min(m.profitFactor, 10),
    m.roiPct,
    m.profitableYearsPct,
    m.maxLoss / scale,
    m.winRatePct,
    Math.log(1 + m.totalTrades),
  ];
}

/**
 * Ranks strategies on a blend of profitability, consistency and risk, not on
 * total profit alone: each measure becomes a percentile among the ranked
 * strategies, and the score is their weighted sum (0–100). A short record
 * is discounted (up to 30%) until it reaches `fullSample` trades — 8 for yearly
 * cycles, 30 otherwise — so a few lucky trades can't top the list. A strategy
 * that lost money overall is capped at 40, whatever its other parts.
 */
export function scoreAll(results: Omit<StrategyResult, 'score'>[], minTrades: number): StrategyResult[] {
  const ranked = results.filter((r) => r.metrics.totalTrades >= minTrades);
  const feats = ranked.map((r) => features(r.metrics));
  const cols = WEIGHTS.map((_, j) => feats.map((f) => f[j]).sort((a, b) => a - b));
  const pctile = (j: number, v: number) => {
    const col = cols[j];
    if (col.length <= 1) return 0.5;
    let lo = 0;
    let hi = col.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (col[mid] < v) lo = mid + 1;
      else hi = mid;
    }
    let eq = lo;
    while (eq < col.length && col[eq] === v) eq++;
    // Mid-rank for ties.
    return ((lo + eq - 1) / 2) / (col.length - 1);
  };
  const scored = new Map<Omit<StrategyResult, 'score'>, ScoreParts>();
  ranked.forEach((r, i) => {
    const parts = WEIGHTS.map((w, j) => ({ label: w.label, weight: w.weight, value: pctile(j, feats[i][j]) }));
    const fullSample = r.candidate.category === 'yearly' ? 8 : 30;
    let total = parts.reduce((a, p) => a + p.value * p.weight, 0) * 100 * (0.7 + 0.3 * Math.min(1, r.metrics.totalTrades / fullSample));
    if (r.metrics.netTotal <= 0) total = Math.min(total, 40);
    scored.set(r, { total: Math.round(total * 10) / 10, parts });
  });
  return results
    .map((r) => ({ ...r, score: scored.get(r) ?? { total: null, parts: [] } }))
    .sort((a, b) => (b.score.total ?? -1) - (a.score.total ?? -1) || b.metrics.netTotal - a.metrics.netTotal);
}
