import { useRef, useState, type ReactNode } from 'react';
import { seriesColor, seriesDash } from './format';

/**
 * Charts for New Discovery's comparisons. Series colours come from the fixed,
 * validated categorical order (--cat-1 … --cat-8); a 9th and 10th strategy
 * reuse slots 1 and 2 with a dashed line, so identity is colour + dash, and
 * every chart has a legend and numbered labels besides colour. Text always
 * uses text tokens; marks carry the colour.
 */


export interface Series {
  id: string;
  name: string;
  /** One value per x position; null where the series has no value. */
  values: (number | null)[];
}

function Legend({ series }: { series: { id: string; name: string }[] }) {
  return (
    <ul className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-[var(--text-secondary)]" aria-label="Legend">
      {series.map((s, i) => (
        <li key={s.id} className="flex items-center gap-1.5">
          <svg width="18" height="8" aria-hidden="true">
            <line x1="1" x2="17" y1="4" y2="4" stroke={seriesColor(i)} strokeWidth="2.5" strokeDasharray={seriesDash(i)} strokeLinecap="round" />
          </svg>
          <span className="tabular font-semibold text-[var(--text-primary)]">{i + 1}</span>
          <span className="max-w-[16rem] truncate">{s.name}</span>
        </li>
      ))}
    </ul>
  );
}

function Tip({ x, y, children }: { x: number; y: number; children: ReactNode }) {
  return (
    <div
      className="pointer-events-none absolute z-10 min-w-40 rounded-md border border-[var(--border)] bg-[var(--surface-raised)] px-2.5 py-1.5 text-[11px] shadow-lg"
      style={{ left: x, top: y, transform: 'translate(-50%, calc(-100% - 8px))' }}
    >
      {children}
    </div>
  );
}

const W = 720;

/** Several series over a shared x axis (dates), one y scale; crosshair tooltip lists every series. */
export function MultiLine({
  xs,
  series,
  label,
  format,
  height = 240,
}: {
  xs: string[];
  series: Series[];
  label: string;
  format: (v: number) => string;
  height?: number;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  const H = height;
  const pad = { l: 56, r: 12, t: 10, b: 22 };
  const all = series.flatMap((s) => s.values.filter((v): v is number => v !== null));
  const hi = Math.max(0, ...all);
  const lo = Math.min(0, ...all);
  const span = hi - lo || 1;
  const n = xs.length;
  const x = (i: number) => pad.l + (n <= 1 ? 0 : (i / (n - 1)) * (W - pad.l - pad.r));
  const y = (v: number) => pad.t + ((hi - v) / span) * (H - pad.t - pad.b);
  const path = (vals: (number | null)[]) => {
    let d = '';
    let pen = false;
    vals.forEach((v, i) => {
      if (v === null) {
        pen = false;
        return;
      }
      d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
      pen = true;
    });
    return d;
  };
  const onMove = (e: React.PointerEvent) => {
    const r = box.current?.getBoundingClientRect();
    if (!r || n === 0) return;
    const px = ((e.clientX - r.left) / r.width) * W;
    setHover(Math.max(0, Math.min(n - 1, Math.round(((px - pad.l) / (W - pad.l - pad.r)) * (n - 1)))));
  };
  const ticks = [...new Set([0, Math.floor((n - 1) / 2), Math.max(0, n - 1)])];
  return (
    <div className="flex flex-col gap-2">
      <Legend series={series} />
      <div ref={box} className="relative" onPointerMove={onMove} onPointerLeave={() => setHover(null)}>
        <svg viewBox={`0 0 ${W} ${H}`} className="block h-auto w-full" role="img" aria-label={label}>
          {[hi, (hi + lo) / 2, lo].map((v, i) => (
            <g key={i}>
              <line x1={pad.l} x2={W - pad.r} y1={y(v)} y2={y(v)} stroke="var(--gridline)" strokeWidth={1} />
              <text x={pad.l - 6} y={y(v) + 3} textAnchor="end" fontSize={10} fill="var(--text-muted)">
                {format(v)}
              </text>
            </g>
          ))}
          <line x1={pad.l} x2={W - pad.r} y1={y(0)} y2={y(0)} stroke="var(--baseline)" strokeWidth={1} />
          {series.map((s, i) => (
            <path key={s.id} d={path(s.values)} fill="none" stroke={seriesColor(i)} strokeWidth={2} strokeDasharray={seriesDash(i)} strokeLinejoin="round" strokeLinecap="round" />
          ))}
          {ticks.map((i) => (
            <text key={i} x={x(i)} y={H - 6} textAnchor={i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle'} fontSize={10} fill="var(--text-muted)">
              {xs[i]}
            </text>
          ))}
          {hover !== null && (
            <g>
              <line x1={x(hover)} x2={x(hover)} y1={pad.t} y2={H - pad.b} stroke="var(--border-strong)" strokeWidth={1} />
              {series.map((s, i) => {
                const v = s.values[hover];
                return v === null ? null : <circle key={s.id} cx={x(hover)} cy={y(v)} r={4} fill={seriesColor(i)} stroke="var(--surface-card)" strokeWidth={2} />;
              })}
            </g>
          )}
        </svg>
        {hover !== null && box.current && (
          <Tip x={(x(hover) / W) * box.current.clientWidth} y={pad.t}>
            <div className="mb-1 font-semibold">{xs[hover]}</div>
            {series.map((s, i) => {
              const v = s.values[hover];
              return (
                <div key={s.id} className="flex justify-between gap-3 tabular">
                  <span className="text-[var(--text-secondary)]">
                    {i + 1}. {s.name.length > 28 ? `${s.name.slice(0, 27)}…` : s.name}
                  </span>
                  <span>{v === null ? '—' : format(v)}</span>
                </div>
              );
            })}
          </Tip>
        )}
      </div>
    </div>
  );
}

/** One group of bars per x category (years), one bar per series; values signed around a zero line. */
export function GroupedBars({ xs, series, label, format, height = 220 }: { xs: string[]; series: Series[]; label: string; format: (v: number) => string; height?: number }) {
  const box = useRef<HTMLDivElement>(null);
  const [tip, setTip] = useState<{ g: number; s: number } | null>(null);
  const H = height;
  const pad = { l: 56, r: 8, t: 10, b: 22 };
  const all = series.flatMap((s) => s.values.filter((v): v is number => v !== null));
  const hi = Math.max(0, ...all);
  const lo = Math.min(0, ...all);
  const span = hi - lo || 1;
  const y = (v: number) => pad.t + ((hi - v) / span) * (H - pad.t - pad.b);
  const groupW = (W - pad.l - pad.r) / Math.max(1, xs.length);
  const gap = 2;
  const barW = Math.max(2, Math.min(28, (groupW * 0.8) / Math.max(1, series.length) - gap));
  const bx = (g: number, s: number) => pad.l + g * groupW + (groupW - series.length * (barW + gap)) / 2 + s * (barW + gap);
  return (
    <div className="flex flex-col gap-2">
      <Legend series={series} />
      <div ref={box} className="relative" onPointerLeave={() => setTip(null)}>
        <svg viewBox={`0 0 ${W} ${H}`} className="block h-auto w-full" role="img" aria-label={label}>
          {[hi, lo].map((v, i) => (
            <text key={i} x={pad.l - 6} y={y(v) + 3} textAnchor="end" fontSize={10} fill="var(--text-muted)">
              {format(v)}
            </text>
          ))}
          <line x1={pad.l} x2={W - pad.r} y1={y(0)} y2={y(0)} stroke="var(--baseline)" strokeWidth={1} />
          {xs.map((label, g) => (
            <g key={label}>
              {series.map((s, si) => {
                const v = s.values[g];
                if (v === null || v === 0) return null;
                const top = Math.min(y(v), y(0));
                const h = Math.max(1, Math.abs(y(v) - y(0)));
                return (
                  <rect
                    key={s.id}
                    x={bx(g, si)}
                    y={top}
                    width={barW}
                    height={h}
                    rx={Math.min(3, barW / 2)}
                    fill={seriesColor(si)}
                    opacity={si >= 8 ? 0.55 : 1}
                    onPointerEnter={() => setTip({ g, s: si })}
                  />
                );
              })}
              <text x={pad.l + g * groupW + groupW / 2} y={H - 6} textAnchor="middle" fontSize={10} fill="var(--text-muted)">
                {label}
              </text>
            </g>
          ))}
        </svg>
        {tip && box.current && (
          <Tip x={((bx(tip.g, tip.s) + barW / 2) / W) * box.current.clientWidth} y={(y(Math.max(0, series[tip.s].values[tip.g] ?? 0)) / H) * box.current.clientHeight}>
            <div className="font-semibold">
              {tip.s + 1}. {series[tip.s].name}
            </div>
            <div className="tabular">
              {xs[tip.g]}: {format(series[tip.s].values[tip.g] ?? 0)}
            </div>
          </Tip>
        )}
      </div>
    </div>
  );
}

export interface ScatterPoint {
  id: string;
  name: string;
  x: number;
  y: number;
}

/** Risk (x) against return (y): each strategy a numbered dot, so identity never rests on colour. */
export function Scatter({ points, xLabel, yLabel, fx, fy }: { points: ScatterPoint[]; xLabel: string; yLabel: string; fx: (v: number) => string; fy: (v: number) => string }) {
  const box = useRef<HTMLDivElement>(null);
  const [tip, setTip] = useState<number | null>(null);
  const H = 260;
  const pad = { l: 56, r: 16, t: 14, b: 34 };
  const xMax = Math.max(1e-9, ...points.map((p) => p.x)) * 1.1;
  const yHi = Math.max(0, ...points.map((p) => p.y));
  const yLo = Math.min(0, ...points.map((p) => p.y));
  const ySpan = yHi - yLo || 1;
  const sx = (v: number) => pad.l + (v / xMax) * (W - pad.l - pad.r);
  const sy = (v: number) => pad.t + ((yHi + ySpan * 0.08 - v) / (ySpan * 1.16)) * (H - pad.t - pad.b);
  return (
    <div ref={box} className="relative" onPointerLeave={() => setTip(null)}>
      <svg viewBox={`0 0 ${W} ${H}`} className="block h-auto w-full" role="img" aria-label={`${yLabel} against ${xLabel}`}>
        <line x1={pad.l} x2={W - pad.r} y1={sy(0)} y2={sy(0)} stroke="var(--baseline)" strokeWidth={1} />
        <line x1={pad.l} x2={pad.l} y1={pad.t} y2={H - pad.b} stroke="var(--gridline)" strokeWidth={1} />
        {[yHi, yLo].map((v, i) => (
          <text key={i} x={pad.l - 6} y={sy(v) + 3} textAnchor="end" fontSize={10} fill="var(--text-muted)">
            {fy(v)}
          </text>
        ))}
        {[0, xMax / 1.1].map((v, i) => (
          <text key={i} x={sx(v)} y={H - pad.b + 14} textAnchor={i ? 'end' : 'start'} fontSize={10} fill="var(--text-muted)">
            {fx(v)}
          </text>
        ))}
        <text x={(W + pad.l) / 2} y={H - 4} textAnchor="middle" fontSize={10} fill="var(--text-secondary)">
          {xLabel} →
        </text>
        <text x={12} y={pad.t + 4} fontSize={10} fill="var(--text-secondary)">
          ↑ {yLabel}
        </text>
        {points.map((p, i) => (
          <g key={p.id} onPointerEnter={() => setTip(i)}>
            <circle cx={sx(p.x)} cy={sy(p.y)} r={14} fill="transparent" />
            <circle cx={sx(p.x)} cy={sy(p.y)} r={6} fill={seriesColor(i)} stroke="var(--surface-card)" strokeWidth={2} />
            <text x={sx(p.x) + 9} y={sy(p.y) - 7} fontSize={11} fontWeight={600} fill="var(--text-primary)">
              {i + 1}
            </text>
          </g>
        ))}
      </svg>
      {tip !== null && box.current && (
        <Tip x={(sx(points[tip].x) / W) * box.current.clientWidth} y={(sy(points[tip].y) / H) * box.current.clientHeight}>
          <div className="font-semibold">
            {tip + 1}. {points[tip].name}
          </div>
          <div className="tabular">
            {yLabel}: {fy(points[tip].y)} · {xLabel}: {fx(points[tip].x)}
          </div>
        </Tip>
      )}
    </div>
  );
}

/** Trade P&L distribution: bins coloured by sign, the count printed on each bar. */
export function Histogram({ values, format, bins = 14 }: { values: number[]; format: (v: number) => string; bins?: number }) {
  const [tip, setTip] = useState<number | null>(null);
  if (!values.length) return <p className="text-xs text-[var(--text-muted)]">No trades.</p>;
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  const k = values.length < 8 ? Math.max(3, values.length) : bins;
  const step = (hi - lo || 1) / k;
  const counts = Array.from({ length: k }, () => 0);
  for (const v of values) counts[Math.min(k - 1, Math.floor((v - lo) / step))]++;
  const max = Math.max(...counts);
  const H = 170;
  const bw = (W - 20) / k;
  return (
    <div className="relative">
      <svg viewBox={`0 0 ${W} ${H}`} className="block h-auto w-full" role="img" aria-label="Distribution of trade P&L">
        {counts.map((c, i) => {
          const from = lo + i * step;
          const mid = from + step / 2;
          const h = max ? (c / max) * (H - 40) : 0;
          return (
            <g key={i} onPointerEnter={() => setTip(i)} onPointerLeave={() => setTip(null)}>
              <rect x={10 + i * bw + 1} y={H - 22 - h} width={bw - 2} height={Math.max(c ? 2 : 0, h)} rx={3} fill={mid >= 0 ? 'var(--good)' : 'var(--critical)'} opacity={tip === null || tip === i ? 1 : 0.6} />
              {c > 0 && (
                <text x={10 + i * bw + bw / 2} y={H - 26 - h} textAnchor="middle" fontSize={10} fill="var(--text-secondary)">
                  {c}
                </text>
              )}
            </g>
          );
        })}
        <text x={10} y={H - 6} fontSize={10} fill="var(--text-muted)">
          {format(lo)}
        </text>
        <text x={W - 10} y={H - 6} textAnchor="end" fontSize={10} fill="var(--text-muted)">
          {format(hi)}
        </text>
      </svg>
      {tip !== null && (
        <p className="text-[11px] tabular text-[var(--text-secondary)]">
          {format(lo + tip * step)} to {format(lo + (tip + 1) * step)}: {counts[tip]} trade{counts[tip] === 1 ? '' : 's'}
        </p>
      )}
    </div>
  );
}

/** Rows of strategies × months, shaded by P&L: loss in the critical hue, profit in the good hue, flat neutral. */
export function MonthHeatmap({ months, rows, format }: { months: string[]; rows: { id: string; name: string; values: Record<string, number> }[]; format: (v: number) => string }) {
  const [tip, setTip] = useState<{ r: number; m: string } | null>(null);
  const max = Math.max(1e-9, ...rows.flatMap((r) => Object.values(r.values).map(Math.abs)));
  const shade = (v: number | undefined) => {
    if (v === undefined || v === 0) return 'var(--surface-sunken)';
    const p = Math.round(20 + (Math.abs(v) / max) * 75);
    return `color-mix(in srgb, ${v > 0 ? 'var(--good)' : 'var(--critical)'} ${p}%, var(--surface-sunken))`;
  };
  const years = [...new Set(months.map((m) => m.slice(0, 4)))];
  return (
    <div className="flex flex-col gap-1">
      <div className="overflow-x-auto">
        <table className="border-separate border-spacing-[2px] text-[10px]">
          <thead>
            <tr>
              <th />
              {months.map((m, i) => (
                <th key={m} className="w-4 text-center font-normal text-[var(--text-muted)]">
                  {m.endsWith('-01') || i === 0 ? m.slice(2, 4) : ''}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, ri) => (
              <tr key={r.id}>
                <th className="pr-2 text-left font-semibold whitespace-nowrap text-[var(--text-primary)]">{ri + 1}</th>
                {months.map((m) => (
                  <td
                    key={m}
                    className="h-4 w-4 rounded-[3px]"
                    style={{ background: shade(r.values[m]) }}
                    onPointerEnter={() => setTip({ r: ri, m })}
                    onPointerLeave={() => setTip(null)}
                    aria-label={`${r.name}, ${m}: ${r.values[m] !== undefined ? format(r.values[m]) : 'no trade'}`}
                  />
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="min-h-4 text-[11px] tabular text-[var(--text-secondary)]">
        {tip
          ? `${tip.r + 1}. ${rows[tip.r].name} · ${tip.m}: ${rows[tip.r].values[tip.m] !== undefined ? format(rows[tip.r].values[tip.m]) : 'no trade closed'}`
          : `Months from ${years[0] ?? ''} to ${years[years.length - 1] ?? ''} (column labels mark January). Greener = more profit, redder = more loss.`}
      </p>
    </div>
  );
}

/** One column per trade, single hue: the margin each trade tied up (capital utilisation). */
export function MarginColumns({ rows, format }: { rows: { key: string; label: string; value: number }[]; format: (v: number) => string }) {
  const [tip, setTip] = useState<number | null>(null);
  const H = 150;
  const max = Math.max(1e-9, ...rows.map((r) => r.value));
  const bw = (W - 60) / Math.max(1, rows.length);
  return (
    <div>
      <svg viewBox={`0 0 ${W} ${H}`} className="block h-auto w-full" role="img" aria-label="Estimated margin per trade">
        <text x={50} y={12} textAnchor="end" fontSize={10} fill="var(--text-muted)">
          {format(max)}
        </text>
        <line x1={56} x2={W} y1={H - 18} y2={H - 18} stroke="var(--baseline)" />
        {rows.map((r, i) => {
          const h = (r.value / max) * (H - 30);
          return (
            <rect
              key={r.key}
              x={58 + i * bw + (bw > 4 ? 1 : 0)}
              y={H - 18 - h}
              width={Math.max(1, bw - (bw > 4 ? 2 : 0))}
              height={h}
              rx={Math.min(3, bw / 3)}
              fill="var(--series-blue)"
              opacity={tip === null || tip === i ? 1 : 0.55}
              onPointerEnter={() => setTip(i)}
              onPointerLeave={() => setTip(null)}
            />
          );
        })}
        <text x={58} y={H - 4} fontSize={10} fill="var(--text-muted)">
          {rows[0]?.label}
        </text>
        <text x={W} y={H - 4} textAnchor="end" fontSize={10} fill="var(--text-muted)">
          {rows[rows.length - 1]?.label}
        </text>
      </svg>
      <p className="min-h-4 text-[11px] tabular text-[var(--text-secondary)]">{tip !== null ? `${rows[tip].label}: ${format(rows[tip].value)}` : 'Hover a column for the trade’s margin.'}</p>
    </div>
  );
}
