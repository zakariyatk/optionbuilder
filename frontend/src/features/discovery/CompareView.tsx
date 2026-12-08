import { useEffect, useMemo, useState } from 'react';
import { X } from 'lucide-react';
import { errorMessage } from '../../api/client';
import { Button, Card, Notice } from '../../components/ui';
import { equityCurve } from '../../domain/backtest/stats';
import type { Metrics, StrategyResult } from '../../domain/discovery/types';
import { useMarket } from '../builder/market';
import { GroupedBars, MonthHeatmap, MultiLine, Scatter, type Series } from './charts';
import { useDiscovery } from './store';
import { fmtDay, fmtMonth, pct, seriesColor, seriesDash } from './format';

interface Row {
  label: string;
  get: (m: Metrics, r: StrategyResult) => number | null;
  /** Which end is better; null = no best / worst (informational). */
  better: 'high' | 'low' | null;
  fmt: (v: number) => string;
}

/**
 * Side-by-side comparison of 2–10 discovered strategies: a metrics table with
 * the best and worst of each row marked, equity and drawdown curves, annual
 * results, risk against return and a monthly heatmap. The order is the
 * ranking score's, not total profit's.
 */
export function CompareView({ results, onOpen }: { results: StrategyResult[]; onOpen: (id: string) => void }) {
  const mk = useMarket();
  const { ensureFull, toggleCompare, clearCompare } = useDiscovery();
  const [full, setFull] = useState<Record<string, StrategyResult>>({});
  const [error, setError] = useState<string | null>(null);
  const ids = results.map((r) => r.candidate.id).join();

  useEffect(() => {
    let live = true;
    setError(null);
    Promise.all(results.map((r) => ensureFull(r)))
      .then((xs) => live && setFull(Object.fromEntries(xs.map((x) => [x.candidate.id, x]))))
      .catch((e) => live && setError(errorMessage(e)));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- re-fetch only when the selection changes
  }, [ids, ensureFull]);

  // Ranked by score, so the table reads best to worst overall.
  const sorted = useMemo(() => [...results].sort((a, b) => (b.score.total ?? -1) - (a.score.total ?? -1)), [results]);
  const loaded = sorted.every((r) => full[r.candidate.id]?.result);

  const money = mk.signedMoney;
  const rows: Row[] = [
    { label: 'Score', get: (_, r) => r.score.total, better: 'high', fmt: (v) => v.toFixed(1) },
    { label: 'Net P&L', get: (m) => m.netTotal, better: 'high', fmt: money },
    { label: 'Gross P&L', get: (m) => m.grossTotal, better: null, fmt: money },
    { label: 'Costs', get: (m) => m.costsTotal, better: null, fmt: mk.money },
    { label: 'ROI', get: (m) => m.roiPct, better: 'high', fmt: (v) => pct(v) },
    { label: 'Annualised', get: (m) => m.annualisedPct, better: 'high', fmt: (v) => pct(v) },
    { label: 'Trades', get: (m) => m.totalTrades, better: null, fmt: (v) => String(v) },
    { label: 'Win rate', get: (m) => m.winRatePct, better: 'high', fmt: (v) => `${v.toFixed(1)}%` },
    { label: 'Profit factor', get: (m) => m.profitFactor, better: 'high', fmt: (v) => v.toFixed(2) },
    { label: 'Avg trade', get: (m) => m.avgTrade, better: 'high', fmt: money },
    { label: 'Avg profit', get: (m) => m.avgWin, better: 'high', fmt: money },
    { label: 'Avg loss', get: (m) => m.avgLoss, better: 'high', fmt: money },
    { label: 'Max profit', get: (m) => m.maxProfit, better: null, fmt: money },
    { label: 'Max loss', get: (m) => m.maxLoss, better: 'high', fmt: money },
    { label: 'Max drawdown', get: (m) => m.maxDrawdown, better: 'high', fmt: money },
    { label: 'Max losing streak', get: (m) => m.maxConsecutiveLosses, better: 'low', fmt: (v) => String(v) },
    { label: 'Profitable years', get: (m) => m.profitableYearsPct, better: 'high', fmt: (v) => `${v.toFixed(0)}%` },
    { label: 'Capital required', get: (m) => m.capitalRequired, better: 'low', fmt: mk.money },
    { label: 'Avg holding', get: (m) => m.avgHoldingDays, better: null, fmt: (v) => `${v.toFixed(1)} d` },
    { label: 'Data coverage', get: (m) => m.coveragePct, better: 'high', fmt: (v) => `${v.toFixed(0)}%` },
  ];

  const curves = useMemo(() => {
    if (!loaded) return null;
    const per = sorted.map((r) => {
      const res = full[r.candidate.id].result!;
      return new Map(equityCurve(res.trades, res.config.capital).map((p) => [p.d, p]));
    });
    const xs = [...new Set(per.flatMap((m) => [...m.keys()]))].sort();
    const name = (r: StrategyResult) => `${r.candidate.name} · ${r.candidate.params}`;
    // Equity holds its level between trades; drawdown is measured on that carried curve.
    const eq = sorted.map((_, i) => {
      let last: number | null = null;
      return xs.map((d) => (last = per[i].get(d)?.equity ?? last));
    });
    const dd = eq.map((vals) => {
      let peak = 0;
      return vals.map((v) => (v === null ? null : ((peak = Math.max(peak, v)), v - peak)));
    });
    const equity: Series[] = sorted.map((r, i) => ({ id: r.candidate.id, name: name(r), values: eq[i] }));
    const drawdown: Series[] = sorted.map((r, i) => ({ id: r.candidate.id, name: name(r), values: dd[i] }));
    return { xs, equity, drawdown };
  }, [loaded, sorted, full]);

  const years = useMemo(() => [...new Set(sorted.flatMap((r) => r.years.map((y) => y.year)))].sort(), [sorted]);
  const annual: Series[] = sorted.map((r) => ({
    id: r.candidate.id,
    name: `${r.candidate.name} · ${r.candidate.params}`,
    values: years.map((y) => r.years.find((x) => x.year === y)?.net ?? null),
  }));

  const heat = useMemo(() => {
    if (!loaded) return null;
    const rowsH = sorted.map((r, i) => {
      const v: Record<string, number> = {};
      for (const t of full[r.candidate.id].result!.trades) v[t.exitDay.slice(0, 7)] = (v[t.exitDay.slice(0, 7)] ?? 0) + t.net;
      return { id: r.candidate.id, name: `${i + 1}. ${r.candidate.name}`, values: v };
    });
    const months = [...new Set(rowsH.flatMap((r) => Object.keys(r.values)))].sort();
    return { months, rows: rowsH };
  }, [loaded, sorted, full]);

  if (results.length < 2)
    return (
      <Card className="p-4 text-sm text-[var(--text-secondary)]">
        Pick 2 to 10 strategies with their <strong>Compare</strong> box to compare them here. {results.length === 1 && 'One is picked so far.'}
      </Card>
    );

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="flex-1 text-base font-semibold">Comparing {results.length} strategies</h2>
        <Button variant="ghost" onClick={clearCompare}>
          Clear all
        </Button>
      </div>
      {error && <Notice tone="critical">{error}</Notice>}

      <Card className="overflow-x-auto p-0">
        <table className="w-full min-w-[40rem] text-left text-xs tabular">
          <thead>
            <tr className="border-b border-[var(--border)]">
              <th className="sticky left-0 z-[1] bg-[var(--surface-card)] px-3 py-2 font-medium text-[var(--text-muted)]">Metric</th>
              {sorted.map((r, i) => (
                <th key={r.candidate.id} className="min-w-36 px-3 py-2 align-top font-medium">
                  <div className="flex items-start gap-1.5">
                    <svg width="14" height="8" className="mt-1 shrink-0" aria-hidden="true">
                      <line x1="1" x2="13" y1="4" y2="4" stroke={seriesColor(i)} strokeWidth="2.5" strokeDasharray={seriesDash(i)} strokeLinecap="round" />
                    </svg>
                    <button type="button" className="text-left hover:underline" onClick={() => onOpen(r.candidate.id)}>
                      <span className="font-semibold">{i + 1}. </span>
                      {r.candidate.name}
                      <span className="block font-normal text-[var(--text-muted)]">{r.candidate.params}</span>
                    </button>
                    <button type="button" aria-label={`Remove ${r.candidate.name} from the comparison`} className="ml-auto rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]" onClick={() => toggleCompare(r.candidate.id)}>
                      <X size={14} aria-hidden="true" />
                    </button>
                  </div>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const vals = sorted.map((r) => row.get(r.metrics, r));
              const nums = vals.filter((v): v is number => v !== null && Number.isFinite(v));
              const best = row.better && nums.length > 1 ? (row.better === 'high' ? Math.max(...nums) : Math.min(...nums)) : null;
              const worst = row.better && nums.length > 1 ? (row.better === 'high' ? Math.min(...nums) : Math.max(...nums)) : null;
              return (
                <tr key={row.label} className="border-b border-[var(--border)] last:border-0">
                  <th scope="row" className="sticky left-0 z-[1] bg-[var(--surface-card)] px-3 py-1.5 font-medium text-[var(--text-secondary)]">
                    {row.label}
                  </th>
                  {vals.map((v, i) => {
                    const isBest = best !== null && v === best && best !== worst;
                    const isWorst = worst !== null && v === worst && best !== worst;
                    return (
                      <td
                        key={sorted[i].candidate.id}
                        className="px-3 py-1.5"
                        style={isBest ? { background: 'var(--good-fill)', color: 'var(--good-text)' } : isWorst ? { background: 'var(--critical-fill)', color: 'var(--critical)' } : undefined}
                      >
                        {v === null || !Number.isFinite(v) ? (row.label === 'Profit factor' ? 'No losses' : '—') : row.fmt(v)}
                        {isBest && <span className="ml-1 text-[9px] font-semibold uppercase">best</span>}
                        {isWorst && <span className="ml-1 text-[9px] font-semibold uppercase">worst</span>}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </Card>
      <p className="text-[11px] text-[var(--text-muted)]">
        Ordered by ranking score, which weighs return against drawdown, profit factor, ROI, consistency across years, the worst trade and win rate — not total profit alone. Money is net of costs unless marked gross.
      </p>

      {!loaded && !error && <p className="text-xs text-[var(--text-muted)]">Re-running the strategies on the historical data for their daily curves…</p>}
      {curves && (
        <>
          <Card className="flex flex-col gap-2 p-3">
            <h3 className="text-sm font-semibold">Equity curves</h3>
            <MultiLine xs={curves.xs} series={curves.equity} label="Cumulative net P&L" format={money} />
          </Card>
          <Card className="flex flex-col gap-2 p-3">
            <h3 className="text-sm font-semibold">Drawdown</h3>
            <MultiLine xs={curves.xs} series={curves.drawdown} label="Drawdown from peak" format={money} height={200} />
          </Card>
        </>
      )}
      <Card className="flex flex-col gap-2 p-3">
        <h3 className="text-sm font-semibold">Annual performance</h3>
        <GroupedBars xs={years} series={annual} label="Net P&L by year" format={money} />
        <details className="text-xs">
          <summary className="cursor-pointer text-[var(--text-secondary)]">As a table</summary>
          <table className="mt-2 w-full text-left tabular">
            <thead className="text-[var(--text-muted)]">
              <tr>
                <th className="py-0.5 font-medium">Strategy</th>
                {years.map((y) => (
                  <th key={y} className="py-0.5 text-right font-medium">
                    {y}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {annual.map((s, i) => (
                <tr key={s.id} className="border-t border-[var(--border)]">
                  <td className="py-0.5">
                    {i + 1}. {s.name}
                  </td>
                  {s.values.map((v, j) => (
                    <td key={years[j]} className="py-0.5 text-right">
                      {v === null ? '—' : money(v)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      </Card>
      <Card className="flex flex-col gap-2 p-3">
        <h3 className="text-sm font-semibold">Risk vs return</h3>
        <Scatter
          points={sorted.map((r) => ({
            id: r.candidate.id,
            name: `${r.candidate.name} · ${r.candidate.params}`,
            x: r.metrics.capitalRequired > 0 ? (Math.abs(r.metrics.maxDrawdown) / r.metrics.capitalRequired) * 100 : 0,
            y: r.metrics.annualisedPct ?? r.metrics.roiPct,
          }))}
          xLabel="Max drawdown, % of capital required"
          yLabel="Annualised return %"
          fx={(v) => `${v.toFixed(0)}%`}
          fy={(v) => pct(v, 0)}
        />
      </Card>
      {heat && heat.months.length > 0 && (
        <Card className="flex flex-col gap-2 p-3">
          <h3 className="text-sm font-semibold">Monthly P&L</h3>
          <MonthHeatmap months={heat.months} rows={heat.rows} format={money} />
          <p className="text-[11px] text-[var(--text-muted)]">
            By month of exit, {fmtMonth(heat.months[0])} to {fmtMonth(heat.months[heat.months.length - 1])}.
            {curves && curves.xs.length > 0 && ` Curves run ${fmtDay(curves.xs[0])} to ${fmtDay(curves.xs[curves.xs.length - 1])}.`}
          </p>
        </Card>
      )}
    </div>
  );
}
