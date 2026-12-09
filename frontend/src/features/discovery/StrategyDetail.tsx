import { useEffect, useMemo, useState } from 'react';
import { ArrowLeft, Bookmark, Download, FileSpreadsheet, FlaskConical, GitCompare, Wand2 } from 'lucide-react';
import { errorMessage } from '../../api/client';
import { Button, Card, Notice, Stat } from '../../components/ui';
import { EXPORT_COLUMNS, exportRows, toCsv, toXlsx } from '../../domain/backtest/export';
import { byPeriod, equityCurve } from '../../domain/backtest/stats';
import { categoryNote, strategyConditions } from '../../domain/discovery/explain';
import { MARGIN_NOTE } from '../../domain/discovery/margin';
import { regimeOf } from '../../domain/discovery/premium';
import type { DiscoveryRun, StrategyResult } from '../../domain/discovery/types';
import { BacktestResults } from '../backtest/BacktestResults';
import { useMarket } from '../builder/market';
import { ColumnBars, LineArea } from '../pnl/charts';
import { Histogram, MarginColumns } from './charts';
import { confirmDialog } from '../../lib/dialog';
import { useStrategy, useUsStrategy } from '../../store/strategy';
import { useDiscovery } from './store';
import { download, fmtDay, fmtMonth, pct, pnlColor } from './format';
import { ScoreBadge } from './ui';

type ChartId = 'equity' | 'yearly' | 'monthly' | 'winloss' | 'drawdown' | 'distribution' | 'capital';
const CHARTS: { id: ChartId; label: string }[] = [
  { id: 'equity', label: 'Equity curve' },
  { id: 'yearly', label: 'Yearly' },
  { id: 'monthly', label: 'Monthly' },
  { id: 'winloss', label: 'Win vs loss' },
  { id: 'drawdown', label: 'Drawdown' },
  { id: 'distribution', label: 'Profit distribution' },
  { id: 'capital', label: 'Capital utilisation' },
];

/**
 * One discovered strategy's dashboard: its numbers, charts, the conditions it
 * was tested with, how complete the data was, and the actions (full backtest,
 * compare, save, export, open in the Strategy Builder).
 */
export function StrategyDetail({ r, run, rank, onBack, savedView }: { r: StrategyResult; run: Pick<DiscoveryRun, 'id' | 'settings' | 'source' | 'sourceId' | 'priceNote' | 'rv'> | null; rank: number | null; onBack: () => void; savedView?: boolean }) {
  const mk = useMarket();
  const { ensureFull, saveStrategy, toggleCompare, compare, requestImport, savedIndex } = useDiscovery();
  const [full, setFull] = useState<StrategyResult | null>(r.result ? r : null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [chart, setChart] = useState<ChartId>('equity');
  const [showBacktest, setShowBacktest] = useState(false);
  const [saving, setSaving] = useState<'idle' | 'saving' | 'saved' | string>('idle');
  const c = r.candidate;
  const m = r.metrics;
  const savedId = run ? `${run.id}|${c.id}` : null;
  const isSaved = savedView || savedIndex.some((s) => s.id === savedId);

  useEffect(() => {
    if (r.result) {
      setFull(r);
      return;
    }
    let live = true;
    setFull(null);
    setLoadError(null);
    ensureFull(r)
      .then((f) => live && setFull(f))
      .catch((e) => live && setLoadError(errorMessage(e)));
    return () => {
      live = false;
    };
  }, [r, ensureFull]);

  const result = full?.result ?? null;
  const trades = useMemo(() => result?.trades ?? [], [result]);
  const curve = useMemo(() => (result ? equityCurve(trades, result.config.capital) : []), [result, trades]);
  const conditions = useMemo(() => strategyConditions(c, mk.currencySymbol), [c, mk.currencySymbol]);
  const regimes = useMemo(() => {
    if (!run || !trades.length || !Object.keys(run.rv).length) return [];
    const of = regimeOf(run.rv);
    const g = new Map<string, { n: number; wins: number; net: number }>();
    for (const t of trades) {
      const k = of(t.entryDay) ?? 'Unknown';
      const v = g.get(k) ?? { n: 0, wins: 0, net: 0 };
      v.n++;
      if (t.net > 0) v.wins++;
      v.net += t.net;
      g.set(k, v);
    }
    return ['Low vol', 'Normal vol', 'High vol', 'Unknown'].filter((k) => g.has(k)).map((k) => ({ k, ...g.get(k)! }));
  }, [run, trades]);

  const money = mk.signedMoney;
  const name = `${c.name} (${c.params})`;
  const fileBase = `${mk.display(run?.settings.symbol ?? '')}-${c.name}-${c.params}`.replace(/[^\w.-]+/g, '_').slice(0, 80);

  const save = async () => {
    setSaving('saving');
    try {
      await saveStrategy(full ?? r);
      setSaving('saved');
    } catch (e) {
      setSaving(errorMessage(e));
    }
  };

  const openInBuilder = async () => {
    if (!run) return;
    const have = (mk.id === 'US' ? useUsStrategy : useStrategy).getState().legs.length;
    if (
      have > 0 &&
      !(await confirmDialog({
        title: 'Replace the strategy in the builder?',
        message: `The ${have} leg${have > 1 ? 's' : ''} there now will be replaced by ${c.name} (${c.params}).`,
        confirmLabel: 'Yes, Replace',
      }))
    )
      return;
    requestImport({ market: mk.id, symbol: run.settings.symbol, candidate: c });
  };

  const chartBody = () => {
    if (!result) return null;
    if (chart === 'equity' || chart === 'drawdown') {
      const loss = chart === 'drawdown';
      return (
        <LineArea
          label={loss ? 'Drawdown from the equity peak' : 'Cumulative net P&L'}
          tone={loss ? 'loss' : 'accent'}
          money={money}
          height={220}
          points={curve.map((p) => ({ key: p.d, label: fmtDay(p.d), value: loss ? p.drawdown : p.equity }))}
        />
      );
    }
    if (chart === 'yearly' || chart === 'monthly') {
      const rows = byPeriod(trades, chart === 'yearly' ? 'year' : 'month', result.config.capital);
      return (
        <ColumnBars
          label={chart === 'yearly' ? 'Net P&L by year' : 'Net P&L by month'}
          money={money}
          height={200}
          rows={rows.map((x) => ({
            key: x.key,
            label: chart === 'yearly' ? x.key : fmtMonth(x.key),
            value: x.net,
            detail: `${x.trades} trade${x.trades === 1 ? '' : 's'} · ${x.wins} won`,
          }))}
        />
      );
    }
    if (chart === 'winloss') {
      const wins = trades.filter((t) => t.net > 0);
      const losses = trades.filter((t) => t.net < 0);
      const sum = (xs: typeof trades) => xs.reduce((a, t) => a + t.net, 0);
      return (
        <div className="grid gap-4 sm:grid-cols-2">
          <SplitBar label="Trades" parts={[{ label: 'Won', value: wins.length, tone: 'good' }, { label: 'Lost', value: losses.length, tone: 'critical' }, { label: 'Flat', value: trades.length - wins.length - losses.length, tone: 'neutral' }]} format={(v) => String(v)} />
          <SplitBar label="Money" parts={[{ label: 'Won', value: sum(wins), tone: 'good' }, { label: 'Lost', value: -sum(losses), tone: 'critical' }]} format={mk.money} />
        </div>
      );
    }
    if (chart === 'distribution') return <Histogram values={trades.map((t) => t.net)} format={money} />;
    return (
      <MarginColumns
        format={mk.money}
        rows={trades.map((t, i) => ({ key: t.id, label: fmtDay(t.entryDay), value: full?.margins?.[i] ?? 0 }))}
      />
    );
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="ghost" onClick={onBack}>
          <ArrowLeft size={16} aria-hidden="true" />
          Back
        </Button>
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-base font-semibold">
            {rank !== null && <span className="mr-1.5 text-[var(--text-muted)] tabular">#{rank}</span>}
            {c.name}
          </h2>
          <p className="truncate text-xs text-[var(--text-secondary)]">
            {mk.display(run?.settings.symbol ?? '')} · {c.params}
          </p>
        </div>
        <ScoreBadge score={r.score.total} />
      </div>

      <div className="flex flex-wrap gap-2">
        <Button variant="primary" onClick={() => void openInBuilder()} disabled={!run}>
          <Wand2 size={16} aria-hidden="true" />
          Open in Strategy Builder
        </Button>
        <Button onClick={() => setShowBacktest((v) => !v)} disabled={!result} aria-expanded={showBacktest}>
          <FlaskConical size={16} aria-hidden="true" />
          {showBacktest ? 'Hide backtest' : 'View backtest'}
        </Button>
        {!savedView && (
          <Button onClick={() => toggleCompare(c.id)} aria-pressed={compare.includes(c.id)} disabled={!compare.includes(c.id) && compare.length >= 10}>
            <GitCompare size={16} aria-hidden="true" />
            {compare.includes(c.id) ? 'In comparison' : 'Compare'}
          </Button>
        )}
        {!savedView && (
          <Button onClick={() => void save()} disabled={saving === 'saving' || !run}>
            <Bookmark size={16} aria-hidden="true" />
            {isSaved || saving === 'saved' ? 'Saved' : saving === 'saving' ? 'Saving…' : 'Save'}
          </Button>
        )}
        <Button onClick={() => result && download(`${fileBase}.csv`, toCsv(EXPORT_COLUMNS, exportRows(result)), 'text/csv')} disabled={!result}>
          <Download size={16} aria-hidden="true" />
          CSV
        </Button>
        <Button
          onClick={() => result && download(`${fileBase}.xlsx`, toXlsx('Trades', EXPORT_COLUMNS, exportRows(result)) as BlobPart, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')}
          disabled={!result}
        >
          <FileSpreadsheet size={16} aria-hidden="true" />
          Excel
        </Button>
      </div>
      {saving !== 'idle' && saving !== 'saving' && saving !== 'saved' && <Notice tone="critical">Could not save: {saving}</Notice>}
      {loadError && <Notice tone="critical">{loadError}</Notice>}

      <Card className="p-3">
        <div className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-4 lg:grid-cols-6">
          <Stat label="Net P&L" value={<span style={{ color: pnlColor(m.netTotal) }}>{money(m.netTotal)}</span>} hint={`gross ${money(m.grossTotal)} · costs ${mk.money(m.costsTotal)}`} />
          <Stat label="Trades" value={m.totalTrades} hint={`${m.wins} won · ${m.losses} lost`} />
          <Stat label="Win rate" value={`${m.winRatePct.toFixed(1)}%`} />
          <Stat label="Profit factor" value={m.profitFactor === null ? (m.netTotal > 0 ? 'No losses' : '—') : m.profitFactor.toFixed(2)} />
          <Stat label="ROI" value={pct(m.roiPct)} hint="net on capital required" />
          <Stat label="Annualised" value={m.annualisedPct === null ? '—' : pct(m.annualisedPct)} hint={m.annualisedPct === null ? 'under 3 months of trades' : 'simple, per year'} />
          <Stat label="Avg trade" value={money(m.avgTrade)} />
          <Stat label="Avg profit" value={money(m.avgWin)} />
          <Stat label="Avg loss" value={money(m.avgLoss)} />
          <Stat label="Max profit" value={money(m.maxProfit)} />
          <Stat label="Max loss" value={money(m.maxLoss)} />
          <Stat label="Max drawdown" value={money(m.maxDrawdown)} hint={`${m.maxDrawdownPct.toFixed(1)}%`} />
          <Stat label="Capital required" value={mk.money(m.capitalRequired)} hint={`avg margin ${mk.money(m.avgMargin)}`} />
          <Stat label="Avg holding" value={`${m.avgHoldingDays.toFixed(1)} d`} />
          <Stat label="Max losing streak" value={m.maxConsecutiveLosses} />
          <Stat label="Profitable years" value={`${m.profitableYearsPct.toFixed(0)}%`} hint={r.years.map((y) => y.year).join(', ')} />
          <Stat label="Worst open loss" value={money(m.worstAdverse)} hint={`avg ${money(m.avgAdverse)}`} />
          <Stat label="Data coverage" value={`${m.coveragePct.toFixed(0)}%`} hint={`${m.totalTrades} of ${m.eligible} expiries`} />
        </div>
      </Card>

      {r.score.parts.length > 0 && (
        <details className="rounded-lg border border-[var(--border)] px-3 py-2 text-xs">
          <summary className="cursor-pointer font-semibold">Why it scores {r.score.total}</summary>
          <p className="mt-1 text-[var(--text-muted)]">Each part is this strategy’s percentile among the ranked strategies of the run; short records are discounted and losing strategies are capped at 40.</p>
          <ul className="mt-2 grid gap-1 sm:grid-cols-2">
            {r.score.parts.map((p) => (
              <li key={p.label} className="flex items-center gap-2">
                <span className="w-48 shrink-0 text-[var(--text-secondary)]">
                  {p.label} <span className="text-[var(--text-muted)]">({Math.round(p.weight * 100)}%)</span>
                </span>
                <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-[var(--surface-sunken)]">
                  <span className="block h-full rounded-full bg-[var(--accent)]" style={{ width: `${p.value * 100}%` }} />
                </span>
                <span className="w-10 text-right tabular">{Math.round(p.value * 100)}</span>
              </li>
            ))}
          </ul>
        </details>
      )}

      <Card className="flex flex-col gap-3 p-3">
        <div role="tablist" aria-label="Charts" className="flex flex-wrap gap-1">
          {CHARTS.map((t) => (
            <button
              key={t.id}
              role="tab"
              type="button"
              aria-selected={chart === t.id}
              onClick={() => setChart(t.id)}
              className={`rounded-md px-2.5 py-1 text-xs font-semibold pointer-coarse:min-h-9 ${chart === t.id ? 'bg-[var(--surface-sunken)] text-[var(--text-primary)]' : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'}`}
            >
              {t.label}
            </button>
          ))}
        </div>
        {result ? (
          trades.length ? (
            chartBody()
          ) : (
            <p className="text-xs text-[var(--text-muted)]">No trades to chart.</p>
          )
        ) : (
          !loadError && <p className="text-xs text-[var(--text-muted)]">Re-running this strategy on the historical data for its trades…</p>
        )}
        {chart === 'capital' && <p className="text-[11px] text-[var(--text-muted)]">{MARGIN_NOTE[mk.id]}</p>}
      </Card>

      {showBacktest && result && (
        <Card className="p-3">
          <BacktestResults result={result} stale={false} />
        </Card>
      )}

      <Card className="flex flex-col gap-3 p-3">
        <h3 className="text-sm font-semibold">Strategy conditions</h3>
        <p className="text-xs text-[var(--text-muted)]">{categoryNote(c.category)}</p>
        <div className="grid gap-3 md:grid-cols-2">
          {conditions.map((s) => (
            <section key={s.title} className="rounded-lg border border-[var(--border)] p-2.5">
              <h4 className="mb-1 text-xs font-semibold">{s.title}</h4>
              <ul className="list-disc pl-4 text-xs leading-relaxed text-[var(--text-secondary)]">
                {s.items.map((x) => (
                  <li key={x}>{x}</li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      </Card>

      <Card className="flex flex-col gap-2 p-3 text-xs">
        <h3 className="text-sm font-semibold">Data and coverage</h3>
        <p className="text-[var(--text-secondary)]">
          Tested {c.config.fromDay} to {c.config.toDay}
          {m.firstDay && ` · trades ${m.firstDay} to ${m.lastDay}`} · source: {run?.source ?? '—'}
          {run?.priceNote && ` (${run.priceNote})`}.
        </p>
        <p className="text-[var(--text-secondary)]">
          {m.totalTrades} of {m.eligible} eligible expiries traded ({m.coveragePct.toFixed(0)}%). Every entry is at a historical price; an expiry without a real price for every leg on the entry day is skipped, never estimated.
          {m.staleTrades > 0 && ` ${m.staleTrades} trade${m.staleTrades > 1 ? 's' : ''} used a last traded price on a day a contract didn’t trade, marked in the backtest.`}
          {!!m.estimatedTrades && ` ${m.estimatedTrades} trade${m.estimatedTrades > 1 ? 's were' : ' was'} marked, on days its contract had no quote of its own, at a value read from that day’s quoted chain (implied volatility at the same strike distance and expiry), so drawdowns and stops follow the market between quotes.`}
        </p>
        {r.skipReasons.length > 0 && (
          <div>
            <div className="font-medium">Skipped expiries</div>
            <ul className="list-disc pl-4 text-[var(--text-secondary)]">
              {r.skipReasons.slice(0, 6).map((s) => (
                <li key={s.reason}>
                  <span className="tabular">{s.count}×</span> {s.reason}
                </li>
              ))}
            </ul>
          </div>
        )}
        {r.equivalent && r.equivalent.length > 0 && (
          <p className="text-[var(--text-muted)]">
            Same trades as: {r.equivalent.join('; ')} — those exit rules never triggered on this data, so they are shown once here.
          </p>
        )}
        {regimes.length > 0 && (
          <div>
            <div className="mb-1 font-medium">By market condition at entry (20-day realised volatility, thirds of the period)</div>
            <table className="w-full max-w-lg text-left tabular">
              <thead className="text-[var(--text-muted)]">
                <tr>
                  <th className="py-0.5 font-medium">Condition</th>
                  <th className="py-0.5 text-right font-medium">Trades</th>
                  <th className="py-0.5 text-right font-medium">Win %</th>
                  <th className="py-0.5 text-right font-medium">Net</th>
                </tr>
              </thead>
              <tbody>
                {regimes.map((g) => (
                  <tr key={g.k} className="border-t border-[var(--border)]">
                    <td className="py-0.5">{g.k}</td>
                    <td className="py-0.5 text-right">{g.n}</td>
                    <td className="py-0.5 text-right">{((g.wins / g.n) * 100).toFixed(0)}%</td>
                    <td className="py-0.5 text-right" style={{ color: pnlColor(g.net) }}>
                      {money(g.net)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="text-[var(--text-muted)]">{MARGIN_NOTE[mk.id]} Past results on historical data don’t predict future returns.</p>
      </Card>
      <span className="sr-only">{name}</span>
    </div>
  );
}

function SplitBar({ label, parts, format }: { label: string; parts: { label: string; value: number; tone: 'good' | 'critical' | 'neutral' }[]; format: (v: number) => string }) {
  const total = parts.reduce((a, p) => a + Math.max(0, p.value), 0) || 1;
  const color = { good: 'var(--good)', critical: 'var(--critical)', neutral: 'var(--text-muted)' };
  return (
    <div className="flex flex-col gap-1.5 text-xs">
      <div className="font-medium">{label}</div>
      <div className="flex h-4 gap-0.5 overflow-hidden rounded">
        {parts
          .filter((p) => p.value > 0)
          .map((p) => (
            <div key={p.label} title={`${p.label}: ${format(p.value)}`} style={{ width: `${(p.value / total) * 100}%`, background: color[p.tone] }} />
          ))}
      </div>
      <ul className="flex flex-wrap gap-x-4 text-[var(--text-secondary)]">
        {parts.map((p) => (
          <li key={p.label} className="flex items-center gap-1.5">
            <span className="inline-block size-2.5 rounded-sm" style={{ background: color[p.tone] }} aria-hidden="true" />
            {p.label} <span className="tabular text-[var(--text-primary)]">{format(p.value)}</span>
            <span className="tabular text-[var(--text-muted)]">({((Math.max(0, p.value) / total) * 100).toFixed(0)}%)</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
