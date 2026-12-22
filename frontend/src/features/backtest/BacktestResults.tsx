import { useMemo, useState } from 'react';
import { Download, FileSpreadsheet } from 'lucide-react';
import { Button, Notice, Stat } from '../../components/ui';
import { ESTIMATED_NOTE } from '../../domain/backtest/engine';
import { EXPORT_COLUMNS, exportRows, toCsv, toXlsx } from '../../domain/backtest/export';
import { backtestStats, byPeriod, equityCurve } from '../../domain/backtest/stats';
import type { BacktestResult, Trade } from '../../domain/backtest/types';
import { ColumnBars, LineArea, TipLine } from '../pnl/charts';
import { useMarket } from '../builder/market';

type ChartTab = 'equity' | 'annual' | 'monthly' | 'drawdown' | 'trades';
const TABS: { id: ChartTab; label: string }[] = [
  { id: 'equity', label: 'Equity curve' },
  { id: 'annual', label: 'Annual' },
  { id: 'monthly', label: 'Monthly' },
  { id: 'drawdown', label: 'Drawdown' },
  { id: 'trades', label: 'Trade analysis' },
];

const PAGE = 50;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const fmtDay = (d: string) => `${Number(d.slice(8, 10))} ${MONTHS[Number(d.slice(5, 7)) - 1]} ${d.slice(0, 4)}`;
const fmtMonth = (m: string) => `${MONTHS[Number(m.slice(5, 7)) - 1]} ${m.slice(2, 4)}`;
const pnlColor = (v: number) => (v > 0 ? 'var(--good-text)' : v < 0 ? 'var(--critical)' : 'var(--text-secondary)');
const tone = (v: number): 'good' | 'critical' | 'neutral' => (v > 0 ? 'good' : v < 0 ? 'critical' : 'neutral');

function download(name: string, data: BlobPart, type: string) {
  const url = URL.createObjectURL(new Blob([data], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function BacktestResults({ result, stale }: { result: BacktestResult; stale: boolean }) {
  const mk = useMarket();
  const { trades, config } = result;
  const capital = config.capital;
  const stats = useMemo(() => backtestStats(trades, capital), [trades, capital]);
  const curve = useMemo(() => equityCurve(trades, capital), [trades, capital]);
  const [tab, setTab] = useState<ChartTab>('equity');
  const pct = (v: number, d = 1) => `${v >= 0 && v !== 0 ? '+' : ''}${v.toFixed(d)}%`;

  const settled = trades.filter((t) => t.legs.some((l) => l.settled)).length;
  const stalePriced = trades.filter((t) => t.notes.some((n) => /last traded price/.test(n))).length;
  const estimated = trades.filter((t) => t.notes.includes(ESTIMATED_NOTE)).length;

  return (
    <div className="flex flex-col gap-3">
      {result.sourceId === 'demo' ? (
        <Notice tone="warning">
          <strong>Demo data.</strong> {result.source}. Connect the real backend with an Upstox Plus account (or import a CSV) for genuine historical prices.
        </Notice>
      ) : (
        <Notice tone="info">
          Source: {result.source}.{' '}
          {result.priceNote
            ? `Premiums are historical ${result.priceNote} (real quotes, not trades); nothing is estimated with a pricing model.`
            : 'Every premium is a historical traded close; nothing is estimated with a pricing model.'}
        </Notice>
      )}
      {stale && <Notice tone="warning">The strategy or settings changed after this run. Run the backtest again to update these results.</Notice>}
      {config.interval === 'day' && (
        <Notice tone="info">
          Daily-data backtest: stop-loss, target and premium exits are checked once a day at the close and fill at that close. Moves inside the day are not seen,
          so a real stop could have filled earlier, and a gap could lose more than the stop. Use 30-minute bars for closer checks.
        </Notice>
      )}

      {trades.length === 0 ? (
        <Notice tone="warning">No trades were taken. {result.skipped.length ? 'See the skipped expiries below for why.' : 'No expiries in the chosen range have data.'}</Notice>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-x-4 gap-y-3 rounded-lg border border-[var(--border)] bg-[var(--surface-sunken)] p-3 sm:grid-cols-4 lg:grid-cols-6">
            <Stat label="Total net P&L" value={mk.signedMoney(stats.totalNet)} tone={tone(stats.totalNet)} size="lg" hint={`Gross ${mk.signedMoney(stats.grossTotal)}`} />
            <Stat label="Total return" value={pct(stats.totalReturnPct)} tone={tone(stats.totalReturnPct)} size="lg" hint={`on ${mk.money(capital)} per trade`} />
            <Stat label="Win rate" value={`${stats.winRatePct.toFixed(1)}%`} size="lg" hint={`${stats.wins} won · ${stats.losses} lost${stats.flat ? ` · ${stats.flat} flat` : ''}`} />
            <Stat label="Total trades" value={stats.totalTrades} size="lg" hint={result.skipped.length ? `${result.skipped.length} expiries skipped` : 'none skipped'} />
            <Stat label="Max drawdown" value={mk.signedMoney(stats.maxDrawdown)} tone={stats.maxDrawdown < 0 ? 'critical' : 'neutral'} size="lg" hint={pct(stats.maxDrawdownPct)} />
            <Stat label="Avg holding" value={`${stats.avgHoldingDays.toFixed(1)} days`} size="lg" />
            <Stat label="Winning trades" value={stats.wins} tone="good" />
            <Stat label="Losing trades" value={stats.losses} tone={stats.losses ? 'critical' : 'neutral'} />
            <Stat label="Max profit (trade)" value={mk.signedMoney(stats.maxProfit)} tone={tone(stats.maxProfit)} />
            <Stat label="Max loss (trade)" value={mk.signedMoney(stats.maxLoss)} tone={tone(stats.maxLoss)} />
            <Stat label="Avg profit / win" value={mk.signedMoney(stats.avgWin)} tone={stats.avgWin > 0 ? 'good' : 'neutral'} />
            <Stat label="Avg loss / loss" value={mk.signedMoney(stats.avgLoss)} tone={stats.avgLoss < 0 ? 'critical' : 'neutral'} />
            <Stat label="Brokerage & charges" value={mk.money(stats.costsTotal)} />
            <Stat label="Profit factor" value={stats.profitFactor === null ? '—' : stats.profitFactor.toFixed(2)} hint="gross wins ÷ gross losses" />
          </div>

          {(settled > 0 || stalePriced > 0 || estimated > 0) && (
            <p className="text-[11px] text-[var(--text-muted)]">
              Data notes: {settled > 0 && `${settled} trade${settled === 1 ? '' : 's'} settled at intrinsic value on expiry (the exchange's cash settlement)`}
              {settled > 0 && stalePriced > 0 && '; '}
              {stalePriced > 0 && `${stalePriced} trade${stalePriced === 1 ? '' : 's'} used a leg's last traded price on a bar it didn't trade (flagged in the table)`}
              {(settled > 0 || stalePriced > 0) && estimated > 0 && '; '}
              {estimated > 0 && `${estimated} trade${estimated === 1 ? ' was' : 's were'} marked, on days a leg had no quote of its own, at a value from that day's quoted chain (implied volatility at the same strike and expiry), so drawdowns and stops track the market between quotes`}.
            </p>
          )}

          <div>
            <div role="tablist" aria-label="Performance charts" className="mb-2 flex flex-wrap gap-1">
              {TABS.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  role="tab"
                  aria-selected={tab === t.id}
                  onClick={() => setTab(t.id)}
                  className={`rounded-md px-2.5 py-1 text-xs font-medium pointer-coarse:min-h-9 ${
                    tab === t.id ? 'bg-[var(--surface-raised)] text-[var(--text-primary)] shadow-[0_0_0_1px_var(--border-strong)]' : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>
            <div role="tabpanel" className="rounded-lg border border-[var(--border)] p-3">
              <ChartView tab={tab} result={result} curve={curve} stats={stats} />
            </div>
          </div>

          <TradeTable result={result} />
        </>
      )}

      {result.skipped.length > 0 && (
        <details className="rounded-lg border border-[var(--border)] px-3 py-2 text-xs">
          <summary className="cursor-pointer text-[var(--text-secondary)]">
            {result.skipped.length} expir{result.skipped.length === 1 ? 'y' : 'ies'} skipped — no trade was invented where data was missing
          </summary>
          <ul className="mt-2 grid gap-0.5 sm:grid-cols-2">
            {result.skipped.map((s) => (
              <li key={s.expiry} className="flex gap-2">
                <span className="tabular w-24 shrink-0 text-[var(--text-muted)]">{fmtDay(s.expiry)}</span>
                <span>{s.reason}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

function ChartView({ tab, result, curve, stats }: { tab: ChartTab; result: BacktestResult; curve: ReturnType<typeof equityCurve>; stats: ReturnType<typeof backtestStats> }) {
  const mk = useMarket();
  const capital = result.config.capital;
  const { trades } = result;
  if (tab === 'equity' || tab === 'drawdown') {
    const loss = tab === 'drawdown';
    return (
      <LineArea
        label={loss ? 'Drawdown' : 'Cumulative net P&L'}
        tone={loss ? 'loss' : 'accent'}
        money={mk.signedMoney}
        height={220}
        points={curve.map((p) => ({
          key: p.d,
          label: fmtDay(p.d),
          value: loss ? p.drawdown : p.equity,
          detail: (
            <>
              <TipLine name="Equity" value={p.equity} money={mk.signedMoney} />
              <TipLine name="Drawdown" value={p.drawdown} money={mk.signedMoney} />
              <div className="text-[var(--text-muted)]">{p.drawdownPct.toFixed(2)}% from peak</div>
            </>
          ),
        }))}
      />
    );
  }
  if (tab === 'annual' || tab === 'monthly') {
    const rows = byPeriod(trades, tab === 'annual' ? 'year' : 'month', capital);
    return (
      <>
        <ColumnBars
          label={tab === 'annual' ? 'Net P&L by year' : 'Net P&L by month'}
          money={mk.signedMoney}
          height={200}
          rows={rows.map((r) => ({
            key: r.key,
            label: tab === 'annual' ? r.key : fmtMonth(r.key),
            value: r.net,
            detail: (
              <>
                <TipLine name="Net P&L" value={r.net} money={mk.signedMoney} />
                <div className="text-[var(--text-muted)]">
                  {r.returnPct >= 0 ? '+' : ''}
                  {r.returnPct.toFixed(2)}% · {r.trades} trade{r.trades === 1 ? '' : 's'}
                  {r.trades ? ` · ${Math.round((r.wins / r.trades) * 100)}% won` : ''}
                </div>
              </>
            ),
          }))}
        />
        {tab === 'annual' && (
          <table className="mt-3 w-full text-xs tabular">
            <thead className="text-[var(--text-muted)]">
              <tr>
                <th className="py-1 text-left font-medium">Year</th>
                <th className="text-right font-medium">Trades</th>
                <th className="text-right font-medium">Win rate</th>
                <th className="text-right font-medium">Net P&amp;L</th>
                <th className="text-right font-medium">Return</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.key} className="border-t border-[var(--border)]">
                  <td className="py-1">{r.key}</td>
                  <td className="text-right">{r.trades}</td>
                  <td className="text-right">{r.trades ? `${Math.round((r.wins / r.trades) * 100)}%` : '—'}</td>
                  <td className="text-right" style={{ color: pnlColor(r.net) }}>
                    {mk.signedMoney(r.net)}
                  </td>
                  <td className="text-right" style={{ color: pnlColor(r.net) }}>
                    {r.returnPct >= 0 ? '+' : ''}
                    {r.returnPct.toFixed(2)}%
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </>
    );
  }
  // Trade analysis: every trade's net, then wins against losses.
  const winSum = trades.filter((t) => t.net > 0).reduce((a, t) => a + t.net, 0);
  const lossSum = trades.filter((t) => t.net < 0).reduce((a, t) => a + t.net, 0);
  const total = stats.wins + stats.losses || 1;
  const reasons = new Map<string, number>();
  for (const t of trades) reasons.set(t.exitReason, (reasons.get(t.exitReason) ?? 0) + 1);
  return (
    <div className="flex flex-col gap-4">
      <ColumnBars
        label="Net P&L per trade"
        money={mk.signedMoney}
        height={180}
        rows={trades.map((t) => ({
          key: t.id,
          label: fmtDay(t.exitDay),
          value: t.net,
          detail: (
            <>
              <TipLine name="Net P&L" value={t.net} money={mk.signedMoney} />
              <div className="text-[var(--text-muted)]">
                {t.exitReason} · expiry {fmtDay(t.baseExpiry)}
              </div>
            </>
          ),
        }))}
      />
      <div className="grid gap-3 sm:grid-cols-2">
        <div>
          <div className="mb-1 flex justify-between text-xs">
            <span style={{ color: 'var(--good-text)' }}>
              {stats.wins} winning · {mk.signedMoney(winSum)}
            </span>
            <span style={{ color: 'var(--critical)' }}>
              {stats.losses} losing · {mk.signedMoney(lossSum)}
            </span>
          </div>
          <div className="flex h-3 overflow-hidden rounded-full bg-[var(--surface-sunken)]" role="img" aria-label={`${stats.wins} winning and ${stats.losses} losing trades`}>
            <span style={{ width: `${(stats.wins / total) * 100}%`, background: 'var(--good)' }} />
            <span style={{ width: `${(stats.losses / total) * 100}%`, background: 'var(--critical)' }} />
          </div>
        </div>
        <div className="text-xs">
          <div className="mb-1 text-[var(--text-muted)]">Exit reasons</div>
          <ul className="flex flex-wrap gap-x-3 gap-y-1">
            {[...reasons].map(([r, n]) => (
              <li key={r}>
                {r} <span className="tabular font-semibold">{n}</span>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </div>
  );
}

function TradeTable({ result }: { result: BacktestResult }) {
  const mk = useMarket();
  const years = useMemo(() => [...new Set(result.trades.map((t) => t.exitDay.slice(0, 4)))].sort(), [result.trades]);
  const [year, setYear] = useState('all');
  const [shown, setShown] = useState(PAGE);
  const trades = year === 'all' ? result.trades : result.trades.filter((t) => t.exitDay.startsWith(year));
  const base = `backtest-${result.symbol.replace(/[^\w]+/g, '')}-${result.config.startYear}-${result.config.endYear}${year === 'all' ? '' : `-${year}`}`;

  return (
    <div className="rounded-lg border border-[var(--border)]">
      <div className="flex flex-wrap items-center gap-2 border-b border-[var(--border)] px-3 py-2">
        <h3 className="text-sm font-semibold">Trade history</h3>
        <span className="text-xs text-[var(--text-muted)]">{trades.length} trades</span>
        <label className="ml-auto flex items-center gap-1.5 text-xs">
          Exit year
          <select value={year} onChange={(e) => (setYear(e.target.value), setShown(PAGE))} className="rounded border border-[var(--border)] bg-transparent px-1.5 py-1 text-xs">
            <option value="all">All</option>
            {years.map((y) => (
              <option key={y} value={y}>
                {y}
              </option>
            ))}
          </select>
        </label>
        <Button size="xs" aria-label="Export CSV" onClick={() => download(`${base}.csv`, '\uFEFF' + toCsv(EXPORT_COLUMNS, exportRows(result, trades)), 'text/csv;charset=utf-8')}>
          <Download size={12} aria-hidden="true" /> CSV
        </Button>
        <Button
          size="xs"
          aria-label="Export Excel"
          onClick={() =>
            download(`${base}.xlsx`, toXlsx('Backtest trades', EXPORT_COLUMNS, exportRows(result, trades)) as BlobPart, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
          }
        >
          <FileSpreadsheet size={12} aria-hidden="true" /> Excel
        </Button>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[1080px] text-xs tabular">
          <thead className="bg-[var(--surface-sunken)] text-[var(--text-muted)]">
            <tr className="text-left">
              <th className="px-2 py-1.5 font-medium">Entry</th>
              <th className="px-2 font-medium">Exit</th>
              <th className="px-2 font-medium">Strategy</th>
              <th className="px-2 font-medium">Option legs (entry → exit)</th>
              <th className="px-2 text-right font-medium">Entry premium</th>
              <th className="px-2 text-right font-medium">Exit premium</th>
              <th className="px-2 font-medium">Exit reason</th>
              <th className="px-2 text-right font-medium">Gross P&amp;L</th>
              <th className="px-2 text-right font-medium">Charges</th>
              <th className="px-2 text-right font-medium">Net P&amp;L</th>
              <th className="px-2 text-right font-medium">Return</th>
            </tr>
          </thead>
          <tbody>
            {trades.slice(0, shown).map((t) => (
              <TradeRow key={t.id} t={t} strategy={result.strategyName} money={mk.money} signed={mk.signedMoney} price={mk.price} />
            ))}
          </tbody>
        </table>
      </div>
      {trades.length > shown && (
        <div className="border-t border-[var(--border)] p-2 text-center">
          <Button size="xs" variant="ghost" onClick={() => setShown((n) => n + PAGE)}>
            Show {Math.min(PAGE, trades.length - shown)} more of {trades.length - shown}
          </Button>
        </div>
      )}
    </div>
  );
}

function TradeRow({ t, strategy, money, signed, price }: { t: Trade; strategy: string; money: (v: number) => string; signed: (v: number) => string; price: (v: number) => string }) {
  const credit = (v: number) => `${money(Math.abs(v))} ${v >= 0 ? 'cr' : 'dr'}`;
  return (
    <tr className="border-t border-[var(--border)] align-top">
      <td className="whitespace-nowrap px-2 py-1.5">
        {fmtDay(t.entryDay)}
        <div className="text-[10px] text-[var(--text-muted)]">spot {price(t.spotAtEntry)}</div>
      </td>
      <td className="whitespace-nowrap px-2 py-1.5">
        {fmtDay(t.exitDay)}
        <div className="text-[10px] text-[var(--text-muted)]">
          spot {price(t.spotAtExit)} · {t.holdingDays}d
        </div>
      </td>
      <td className="px-2 py-1.5">{strategy}</td>
      <td className="px-2 py-1.5">
        {t.legs.map((l, i) => (
          <div key={i} className="whitespace-nowrap">
            <span style={{ color: l.action === 'BUY' ? 'var(--good-text)' : 'var(--critical)' }}>{l.action === 'BUY' ? 'B' : 'S'}</span> {l.lots}× {l.name}{' '}
            <span className="text-[var(--text-muted)]">
              {l.entryPrice.toFixed(2)} → {l.exitPrice.toFixed(2)}
              {l.settled ? ' settled' : ''}
              {l.exitReason !== t.exitReason ? ` · ${l.exitReason}` : ''}
            </span>
          </div>
        ))}
        {t.notes.length > 0 && (
          <div className="mt-0.5 max-w-md whitespace-normal text-[10px] text-[var(--warning)]" title={t.notes.join('\n')}>
            ⚑ {t.notes.join(' · ')}
          </div>
        )}
      </td>
      <td className="px-2 py-1.5 text-right">{credit(t.entryPremium)}</td>
      <td className="px-2 py-1.5 text-right">{credit(t.exitPremium)}</td>
      <td className="whitespace-nowrap px-2 py-1.5">{t.exitReason}</td>
      <td className="px-2 py-1.5 text-right" style={{ color: pnlColor(t.gross) }}>
        {signed(t.gross)}
      </td>
      <td className="px-2 py-1.5 text-right text-[var(--text-secondary)]">{money(t.costs)}</td>
      <td className="px-2 py-1.5 text-right font-semibold" style={{ color: pnlColor(t.net) }}>
        {signed(t.net)}
      </td>
      <td className="px-2 py-1.5 text-right" style={{ color: pnlColor(t.net) }}>
        {t.returnPct >= 0 ? '+' : ''}
        {t.returnPct.toFixed(2)}%
      </td>
    </tr>
  );
}
