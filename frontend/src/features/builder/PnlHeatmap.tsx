import { useMemo, useState } from 'react';
import { Download } from 'lucide-react';
import { entryCost, heatmapDates, heatmapGrid, heatmapRangePrices } from '../../domain/analysis';
import type { Leg } from '../../domain/types';
import { useMarket } from './market';
import { Segmented } from './parts';

const ROWS = 21;
const COLS = 20;
const DAY = 86_400_000;

export type HeatmapMode = 'pnl' | 'pct' | 'value' | 'risk';

/** A column date moved off the weekend: Saturday back to Friday, Sunday on to Monday (never past expiry). */
function weekday(ms: number, tz: string, expiryMs: number | null): number {
  const wd = new Date(ms).toLocaleDateString('en-US', {
    weekday: 'short',
    timeZone: tz,
  });
  const moved = wd === 'Sat' ? ms - DAY : wd === 'Sun' ? ms + DAY : ms;
  return expiryMs !== null && moved > expiryMs ? ms - 2 * DAY : moved;
}

/**
 * The P&L table: underlying prices (rows, spanning the Range slider's ± window, each with its move
 * from spot) against dates from today to the nearest expiry (columns, grouped by month). Every cell
 * shows its number, tinted by sign and size; a dashed rule marks where the current price falls.
 */
export function PnlHeatmap({
  legs,
  symbol,
  spot,
  fallbackIv,
  nowMs,
  expiryMs,
  range,
  maxLoss,
}: {
  /** Legs already calibrated to the market and IV-scaled. */
  legs: Leg[];
  symbol: string;
  spot: number | null;
  fallbackIv: number | null;
  nowMs: number;
  expiryMs: number | null;
  /** Half-width of the price window as a fraction of spot (0.34 = ±34%). */
  range: number;
  /** The strategy's max loss (≤ 0), or null when unlimited: the base of "% of max risk". */
  maxLoss: number | null;
}) {
  const mk = useMarket();
  const us = mk.id === 'US';
  const tz = us ? 'America/New_York' : 'Asia/Kolkata';
  const locale = us ? 'en-US' : 'en-IN';
  const [mode, setMode] = useState<HeatmapMode>('pnl');
  const [hover, setHover] = useState<{ r: number; c: number } | null>(null);
  const base = spot ?? 0;
  const model = mk.model;
  const cost = useMemo(() => entryCost(legs), [legs]);
  const risk = maxLoss !== null && maxLoss < 0 ? -maxLoss : null;

  const { prices, dates, grid } = useMemo(() => {
    const p = base > 0 ? heatmapRangePrices(base, range, ROWS) : [];
    const raw = expiryMs !== null ? heatmapDates(nowMs, expiryMs, COLS) : [nowMs];
    const d = [...new Set(raw.map((t, i) => (i === 0 || t === expiryMs ? t : weekday(t, tz, expiryMs))))];
    return {
      prices: p,
      dates: d,
      grid: heatmapGrid(legs, p, d, fallbackIv, expiryMs, model),
    };
  }, [legs, base, range, nowMs, expiryMs, fallbackIv, model, tz]);

  if (!base) return <div className="px-3 py-16 text-center text-sm text-[var(--text-muted)]">The table needs a spot price.</div>;

  const pctBase = Math.abs(cost);
  const valueOf = (pnl: number): number | null => {
    switch (mode) {
      case 'pnl':
        return pnl;
      case 'value':
        return cost + pnl;
      case 'pct':
        return pctBase > 0 ? (pnl / pctBase) * 100 : null;
      case 'risk':
        return risk ? (pnl / risk) * 100 : null;
    }
  };
  const pctMode = mode === 'pct' || mode === 'risk';
  const cellText = (pnl: number) => {
    const v = valueOf(pnl);
    if (v === null) return '—';
    if (pctMode) return `${Math.abs(v) >= 100 ? Math.round(v) : v.toFixed(Math.abs(v) >= 10 ? 0 : 1)}%`;
    const a = Math.abs(v);
    const n = a < 10_000 ? Math.round(a).toLocaleString(locale) : mk.axis(a);
    // No "-0": a loss that rounds to nothing shows as 0.
    return `${v < 0 && n !== '0' ? '-' : ''}${n}`;
  };
  const fullText = (pnl: number) => {
    const v = valueOf(pnl);
    if (v === null) return '—';
    return pctMode ? `${v >= 0 ? '+' : ''}${v.toFixed(1)}%` : mode === 'value' ? mk.money(v) : mk.signedMoney(v);
  };

  // Tint by P&L, scaled separately for gains and losses so both sides use the full range.
  const flat = grid.flat();
  const peakGain = Math.max(1e-9, ...flat);
  const peakLoss = Math.max(1e-9, ...flat.map((v) => -v));
  const cellColor = (pnl: number) => {
    const share = Math.round(Math.min(Math.abs(pnl) / (pnl >= 0 ? peakGain : peakLoss), 1) ** 0.6 * 55) + 8;
    return `color-mix(in srgb, ${pnl >= 0 ? 'var(--good)' : 'var(--critical)'} ${share}%, transparent)`;
  };

  // The dashed rule goes under the last row at or above spot.
  const spotGap = prices.findIndex((p) => p < base) - 1;
  const monthOf = (ms: number) => {
    const d = new Date(ms);
    const m = d.toLocaleDateString('en-US', { month: 'short', timeZone: tz });
    return m === 'Jan' ? `Jan '${d.toLocaleDateString('en-US', { year: '2-digit', timeZone: tz })}` : m;
  };
  const months: { label: string; span: number }[] = [];
  for (const d of dates) {
    const label = monthOf(d);
    const last = months[months.length - 1];
    if (last && last.label === label) last.span++;
    else months.push({ label, span: 1 });
  }
  const dayNum = (ms: number) => new Date(ms).toLocaleDateString('en-US', { day: 'numeric', timeZone: tz });
  const longDay = (ms: number) =>
    new Date(ms).toLocaleDateString(locale, {
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      timeZone: tz,
    });
  const move = (p: number) => {
    const m = ((p - base) / base) * 100;
    return `${m > 0 ? '' : m < 0 ? '-' : ''}${Math.abs(m) >= 10 ? Math.abs(m).toFixed(0) : Math.abs(m).toFixed(1)}%`;
  };

  const downloadCsv = () => {
    const header = ['Price', ...dates.map((d) => new Date(d).toISOString().slice(0, 10))].join(',');
    const lines = prices.map((p, r) => [p, ...grid[r].map((v) => (valueOf(v) ?? NaN).toFixed(2))].join(','));
    const blob = new Blob([[header, ...lines].join('\n')], {
      type: 'text/csv',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${mk.display(symbol)}-${mode}-table.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const hovered = hover
    ? {
        price: prices[hover.r],
        date: dates[hover.c],
        pnl: grid[hover.r][hover.c],
      }
    : null;
  const modes: {
    id: HeatmapMode;
    label: string;
    title?: string;
    disabled?: boolean;
  }[] = [
    { id: 'pnl', label: `Profit / Loss ${mk.currencySymbol}` },
    {
      id: 'pct',
      label: 'Profit / Loss %',
      title: `P&L as a % of the ${cost >= 0 ? 'cost to open' : 'credit received'} (${mk.money(pctBase)})`,
    },
    {
      id: 'value',
      label: 'Position value',
      title: 'What the whole position is worth: stock and options at that price and date',
    },
    {
      id: 'risk',
      label: '% of max risk',
      title: risk ? `P&L as a % of the max loss (${mk.money(risk)})` : 'Max loss is unlimited',
    },
  ];

  return (
    <div className="px-3 pb-2 pt-3">
      <div className="overflow-x-auto">
        <table className="w-full min-w-[760px] border-separate border-spacing-0 text-[11px] tabular" onMouseLeave={() => setHover(null)}>
          <thead>
            <tr className="text-[var(--text-secondary)]">
              <th colSpan={2} />
              {months.map((m, i) => (
                <th key={`${m.label}${i}`} colSpan={m.span} className="border-x border-[var(--surface-card)] bg-[var(--surface-sunken)] px-1 py-0.5 font-medium">
                  {m.label}
                </th>
              ))}
            </tr>
            <tr className="text-[var(--text-primary)]">
              <th colSpan={2} />
              {dates.map((d, i) => (
                <th key={d} className="px-1 pb-1 pt-0.5 font-semibold" title={i === 0 ? `Today, ${longDay(d)}` : longDay(d)}>
                  {dayNum(d)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {prices.map((p, r) => (
              <tr key={p} className={r === spotGap ? '[&>td]:border-b [&>td]:border-dashed [&>td]:border-b-[var(--text-primary)]' : ''}>
                <td className="whitespace-nowrap pr-1 text-right font-semibold text-[var(--text-primary)]">{us ? `$${Math.round(p) === p ? p : p.toFixed(2)}` : mk.price(p)}</td>
                <td className="whitespace-nowrap pr-2 text-right text-[10px] text-[var(--text-muted)]">{move(p)}</td>
                {grid[r].map((v, c) => (
                  <td
                    key={c}
                    onMouseEnter={() => setHover({ r, c })}
                    onClick={() => setHover({ r, c })}
                    title={`${mk.price(p)} on ${longDay(dates[c])}: ${fullText(v)}`}
                    className={`h-[18px] whitespace-nowrap px-1 text-center text-[var(--text-primary)] ${
                      hover?.r === r && hover?.c === c ? 'outline outline-2 -outline-offset-2 outline-[var(--text-primary)]' : ''
                    }`}
                    style={{ background: cellColor(v) }}
                  >
                    {cellText(v)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-2 text-xs">
        <Segmented
          label="Table values"
          size="xs"
          value={mode}
          onChange={setMode}
          options={modes.map((m) => ({
            id: m.id,
            label: m.label,
            title: m.title,
          }))}
        />
        <span className="min-w-[14rem] flex-1 text-[var(--text-secondary)]">
          {hovered ? (
            <>
              {mk.price(hovered.price)} on {longDay(hovered.date)}:{' '}
              <span
                className="font-semibold"
                style={{
                  color: hovered.pnl >= 0 ? 'var(--good-text)' : 'var(--critical)',
                }}
              >
                {fullText(hovered.pnl)}
              </span>
            </>
          ) : (
            <span className="text-[var(--text-muted)]">Rows follow the Range slider (±{(range * 100).toFixed(0)}%); the dashed line is today’s price.</span>
          )}
        </span>
        <button type="button" onClick={downloadCsv} className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border)] px-2.5 py-1 hover:border-[var(--border-strong)]">
          <Download size={14} aria-hidden="true" />
          CSV
        </button>
      </div>
    </div>
  );
}
