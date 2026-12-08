import type { Day, Trade } from './types';

export interface BacktestStats {
  totalNet: number;
  totalReturnPct: number;
  wins: number;
  losses: number;
  /** Net P&L exactly zero. */
  flat: number;
  winRatePct: number;
  /** Best single trade. */
  maxProfit: number;
  /** Worst single trade (≤ 0 when any trade lost). */
  maxLoss: number;
  /** Deepest fall of the equity curve from its peak, in money (≤ 0) and % of capital + peak. */
  maxDrawdown: number;
  maxDrawdownPct: number;
  avgWin: number;
  avgLoss: number;
  totalTrades: number;
  avgHoldingDays: number;
  grossTotal: number;
  costsTotal: number;
  profitFactor: number | null;
}

export interface EquityPoint {
  d: Day;
  equity: number;
  drawdown: number;
  drawdownPct: number;
}

/**
 * Daily equity: the sum over trades of each one's mark-to-market net P&L
 * (closed trades hold their final net). Built from per-trade deltas, so it
 * stays linear in the number of marks however many trades overlap.
 */
export function equityCurve(trades: Trade[], capital: number): EquityPoint[] {
  const delta = new Map<Day, number>();
  for (const t of trades) {
    let prev = 0;
    for (const m of t.marks) {
      delta.set(m.d, (delta.get(m.d) ?? 0) + m.v - prev);
      prev = m.v;
    }
  }
  const days = [...delta.keys()].sort();
  let equity = 0;
  let peak = 0;
  return days.map((d) => {
    equity += delta.get(d)!;
    peak = Math.max(peak, equity);
    const drawdown = equity - peak;
    const base = capital + peak;
    return { d, equity, drawdown, drawdownPct: base > 0 ? (drawdown / base) * 100 : 0 };
  });
}

export function backtestStats(trades: Trade[], capital: number): BacktestStats {
  const nets = trades.map((t) => t.net);
  const winners = nets.filter((v) => v > 0);
  const losers = nets.filter((v) => v < 0);
  const totalNet = nets.reduce((a, v) => a + v, 0);
  const curve = equityCurve(trades, capital);
  let maxDrawdown = 0;
  let maxDrawdownPct = 0;
  for (const p of curve) {
    if (p.drawdown < maxDrawdown) maxDrawdown = p.drawdown;
    if (p.drawdownPct < maxDrawdownPct) maxDrawdownPct = p.drawdownPct;
  }
  const sumWin = winners.reduce((a, v) => a + v, 0);
  const sumLoss = losers.reduce((a, v) => a + v, 0);
  return {
    totalNet,
    totalReturnPct: capital > 0 ? (totalNet / capital) * 100 : 0,
    wins: winners.length,
    losses: losers.length,
    flat: nets.length - winners.length - losers.length,
    winRatePct: nets.length ? (winners.length / nets.length) * 100 : 0,
    maxProfit: nets.length ? Math.max(...nets) : 0,
    maxLoss: nets.length ? Math.min(...nets) : 0,
    maxDrawdown,
    maxDrawdownPct,
    avgWin: winners.length ? sumWin / winners.length : 0,
    avgLoss: losers.length ? sumLoss / losers.length : 0,
    totalTrades: nets.length,
    avgHoldingDays: trades.length ? trades.reduce((a, t) => a + t.holdingDays, 0) / trades.length : 0,
    grossTotal: trades.reduce((a, t) => a + t.gross, 0),
    costsTotal: trades.reduce((a, t) => a + t.costs, 0),
    profitFactor: sumLoss < 0 ? sumWin / -sumLoss : null,
  };
}

export interface PeriodRow {
  key: string;
  net: number;
  returnPct: number;
  trades: number;
  wins: number;
}

/** Net P&L by the period a trade closed in: 'year' (YYYY) or 'month' (YYYY-MM). */
export function byPeriod(trades: Trade[], period: 'year' | 'month', capital: number): PeriodRow[] {
  const len = period === 'year' ? 4 : 7;
  const rows = new Map<string, PeriodRow>();
  for (const t of trades) {
    const key = t.exitDay.slice(0, len);
    const r = rows.get(key) ?? { key, net: 0, returnPct: 0, trades: 0, wins: 0 };
    r.net += t.net;
    r.trades += 1;
    if (t.net > 0) r.wins += 1;
    rows.set(key, r);
  }
  const out = [...rows.values()].sort((a, b) => a.key.localeCompare(b.key));
  for (const r of out) r.returnPct = capital > 0 ? (r.net / capital) * 100 : 0;
  // Months with no closed trade still show, as zero, so the axis is continuous.
  if (period === 'month' && out.length > 1) {
    const filled: PeriodRow[] = [];
    let [y, m] = out[0].key.split('-').map(Number);
    const end = out[out.length - 1].key;
    const have = new Map(out.map((r) => [r.key, r]));
    for (;;) {
      const key = `${y}-${String(m).padStart(2, '0')}`;
      filled.push(have.get(key) ?? { key, net: 0, returnPct: 0, trades: 0, wins: 0 });
      if (key >= end) break;
      m += 1;
      if (m > 12) {
        m = 1;
        y += 1;
      }
    }
    return filled;
  }
  return out;
}
