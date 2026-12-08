import { Card } from '../../components/ui';
import { categoryLabel } from '../../domain/discovery/candidates';
import type { DiscoveryRun } from '../../domain/discovery/types';
import { pct } from './format';

const x = (v: number) => `${v.toFixed(2)}×`;

/**
 * Premium behaviour and market conditions behind a run: for plain short calls
 * and puts held to expiry, the premium collected, its implied volatility,
 * how far it ran against the seller and how it decayed; and the
 * underlying's yearly move and volatility. All from the run's real prices.
 */
export function PremiumView({ run }: { run: DiscoveryRun }) {
  const cats = [...new Set(run.premium.map((p) => p.category))];
  return (
    <div className="flex flex-col gap-3">
      {run.underlyingYears.length > 0 && (
        <Card className="overflow-x-auto p-3">
          <h3 className="mb-2 text-sm font-semibold">The underlying, year by year</h3>
          <table className="w-full min-w-[28rem] text-left text-xs tabular">
            <thead className="text-[var(--text-muted)]">
              <tr>
                <th className="py-1 font-medium">Year</th>
                <th className="py-1 text-right font-medium">Change</th>
                <th className="py-1 text-right font-medium">Realised volatility</th>
                <th className="py-1 text-right font-medium">Deepest fall from a high</th>
              </tr>
            </thead>
            <tbody>
              {run.underlyingYears.map((y) => (
                <tr key={y.year} className="border-t border-[var(--border)]">
                  <td className="py-1">{y.year}</td>
                  <td className="py-1 text-right" style={{ color: y.changePct >= 0 ? 'var(--good-text)' : 'var(--critical)' }}>
                    {pct(y.changePct)}
                  </td>
                  <td className="py-1 text-right">{(y.vol * 100).toFixed(1)}%</td>
                  <td className="py-1 text-right">{y.maxFallPct.toFixed(1)}%</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}

      {cats.length === 0 && (
        <Card className="p-4 text-sm text-[var(--text-secondary)]">
          No single-leg short call or put traded in this run, so there is no premium history to show. Include the Short Call and Short Put structures to see it.
        </Card>
      )}
      {cats.map((cat) => {
        const rows = run.premium.filter((p) => p.category === cat).sort((a, b) => a.type.localeCompare(b.type) || a.otmPct - b.otmPct || b.entryDays - a.entryDays);
        return (
          <Card key={cat} className="overflow-x-auto p-3">
            <h3 className="mb-1 text-sm font-semibold">{categoryLabel(cat)} premiums</h3>
            <p className="mb-2 text-[11px] text-[var(--text-muted)]">
              Short options held to expiry. Premium is the median at entry as % of spot; IV is solved from those real premiums. “Ran to” is the highest the premium went while held, as a multiple of entry (what a seller had to sit through).
            </p>
            <table className="w-full min-w-[46rem] text-left text-xs tabular">
              <thead className="text-[var(--text-muted)]">
                <tr>
                  <th className="py-1 font-medium">Option</th>
                  <th className="py-1 text-right font-medium">Entry</th>
                  <th className="py-1 text-right font-medium">Trades</th>
                  <th className="py-1 text-right font-medium">Premium</th>
                  <th className="py-1 text-right font-medium">IV</th>
                  <th className="py-1 text-right font-medium">Ran to (median / worst)</th>
                  <th className="py-1 text-right font-medium">Expired worthless</th>
                  <th className="py-1 pl-3 font-medium">Decay (median, entry → expiry)</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((p) => (
                  <tr key={`${p.type}|${p.otmPct}|${p.entryDays}`} className="border-t border-[var(--border)]">
                    <td className="py-1">
                      {p.otmPct}% OTM {p.type === 'CE' ? 'call' : 'put'}
                    </td>
                    <td className="py-1 text-right">{p.entryDays} d</td>
                    <td className="py-1 text-right">{p.trades}</td>
                    <td className="py-1 text-right">{p.premiumPctSpot.toFixed(2)}%</td>
                    <td className="py-1 text-right">{p.iv === null ? '—' : `${(p.iv * 100).toFixed(1)}%`}</td>
                    <td className="py-1 text-right">
                      {x(p.adverseMedian)} / {x(p.adverseWorst)}
                    </td>
                    <td className="py-1 text-right">{p.worthlessPct.toFixed(0)}%</td>
                    <td className="py-1 pl-3">
                      <Decay values={p.decay} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
        );
      })}
    </div>
  );
}

/** A tiny line of the median premium through the holding period (1 = entry premium). */
function Decay({ values }: { values: (number | null)[] }) {
  const pts = values.map((v, i) => (v === null ? null : { x: (i / (values.length - 1)) * 96 + 2, v }));
  const hi = Math.max(1.2, ...values.filter((v): v is number => v !== null));
  const y = (v: number) => 22 - (v / hi) * 20;
  const d = pts.filter((p): p is { x: number; v: number } => p !== null).map((p, i) => `${i ? 'L' : 'M'}${p.x.toFixed(1)},${y(p.v).toFixed(1)}`).join('');
  const label = values.map((v, i) => `${i * 10}%: ${v === null ? '—' : x(v)}`).join(', ');
  return (
    <svg width="100" height="24" role="img" aria-label={`Median premium through the trade, ${label}`}>
      <title>{label}</title>
      <line x1="2" x2="98" y1={y(1)} y2={y(1)} stroke="var(--border)" strokeDasharray="2 2" />
      <path d={d} fill="none" stroke="var(--cat-1)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
