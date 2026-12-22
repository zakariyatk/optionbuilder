import { breakevenText } from '../../domain/analysis';
import type { Greeks, Leg, StrategyMetrics } from '../../domain/types';
import { useMarket } from './market';

/** Headline numbers and position Greeks, pinned under the app header while the page scrolls. */
export function SummaryStrip({
  metrics: m,
  pop,
  margin,
  marginIsBroker,
  legs,
  spot,
  greeks,
}: {
  metrics: StrategyMetrics;
  pop: number | null;
  /** India: broker or estimated margin. US: capital at risk (max loss). */
  margin: number | null;
  marginIsBroker: boolean;
  legs: Leg[];
  spot: number | null;
  /** Position Greeks now: delta in shares, theta per day, vega per vol point, rho per rate point. */
  greeks: Greeks | null;
}) {
  const mk = useMarket();
  const credit = m.netPremium >= 0;
  const us = mk.id === 'US';
  const cur = mk.currencySymbol;
  const items: { label: string; value: string; color?: string; title?: string }[] = [
    { label: credit ? 'Net credit' : 'Net debit', value: mk.money(Math.abs(m.netPremium)) },
    { label: 'Max profit', value: m.maxProfit === null ? 'Unlimited' : mk.signedMoney(m.maxProfit), color: 'var(--good-text)' },
    { label: 'Max loss', value: m.maxLoss === null ? 'Unlimited' : mk.signedMoney(m.maxLoss), color: 'var(--critical)' },
    { label: 'Chance of profit', value: pop === null ? '—' : `${Math.round(pop * 100)}%`, title: 'Lognormal probability of a profit at expiry, from implied volatility' },
    us
      ? { label: 'Capital at risk', value: margin === null ? 'Unlimited' : mk.money(margin), title: 'The most the position can lose at expiry' }
      : {
          label: marginIsBroker ? `Margin (Upstox)` : 'Est. margin',
          value: margin === null ? '—' : mk.money(margin),
          title: marginIsBroker ? `Live SPAN + exposure from Upstox` : 'Estimate — confirm with your broker',
        },
    {
      label: 'Breakeven',
      value: breakevenText(legs, m.breakevens, spot, (v) => `${cur}${mk.price(v)}`),
      title: 'Where the position breaks even at expiry, and how far that is from the current price',
    },
  ];
  const fmt = (v: number, d: number) => (Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(d)).replace('-', '−');
  const greekItems = greeks
    ? [
        { sym: 'Δ', name: 'Delta', value: fmt(greeks.delta, 1), title: `share-equivalent exposure: P&L per ${cur}1 move in the underlying` },
        { sym: 'Θ', name: 'Theta', value: fmt(greeks.theta, 1), title: 'P&L per day from time decay' },
        { sym: 'Γ', name: 'Gamma', value: fmt(greeks.gamma, 3), title: `change in delta per ${cur}1 move` },
        { sym: 'ν', name: 'Vega', value: fmt(greeks.vega, 1), title: 'P&L per 1-point rise in implied volatility' },
        { sym: 'ρ', name: 'Rho', value: fmt(greeks.rho, 1), title: 'P&L per 1-point rise in interest rates' },
      ]
    : [];
  return (
    <div
      className="sticky z-20 -mx-[var(--gutter)] border-b border-[var(--border)] bg-[color-mix(in_srgb,var(--surface-page)_88%,transparent)] px-[var(--gutter)] py-2 backdrop-blur"
      style={{ top: 'calc(var(--header-h) + env(safe-area-inset-top))' }}
    >
      <div className="grid grid-cols-3 gap-x-4 gap-y-1 sm:grid-cols-6">
        {items.map((it, i) => (
          <div key={it.label} className={`min-w-0 ${i === 4 ? 'max-sm:hidden' : ''} ${i === 3 || i === 5 ? 'max-sm:col-span-3' : ''}`} title={it.title}>
            <div className="truncate text-[11px] text-[var(--text-muted)]">{it.label}</div>
            <div className="truncate text-sm font-semibold tabular" style={{ color: it.color }}>
              {it.value}
            </div>
          </div>
        ))}
      </div>
      {greekItems.length > 0 && (
        <div className="mt-1 flex flex-wrap gap-x-5 gap-y-0.5 text-[11px] tabular text-[var(--text-muted)]">
          {greekItems.map((g) => (
            <span key={g.name} title={`${g.name}: ${g.title}`}>
              {g.name}{' '}
              <span className="font-semibold text-[var(--text-primary)]">
                {g.sym}
                {g.value}
              </span>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
