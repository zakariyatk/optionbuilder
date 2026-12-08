import { useEffect, useRef, useState } from 'react';
import type { OptionChain } from '../../api/types';
import { sideMid } from '../../domain/analysis';
import { addDays, daysBetween, isMonthlyExpiry } from '../../domain/backtest/rules';
import type { Day } from '../../domain/backtest/types';
import type { Candidate } from '../../domain/discovery/types';
import type { NewLeg } from '../../domain/types';
import { useBacktestSettingsIN, useBacktestSettingsUS } from '../backtest/settings';
import { today, useDiscovery, type ImportRequest, type Market } from './store';

const expiryDay = (e: string) => e.slice(0, 10);

/**
 * The listed expiry that matches a discovered strategy best today: of the
 * category's kind (a monthly expiry for Monthly, a monthly expiry in one of
 * the chosen months for Yearly, any expiry for Weekly), closest to the
 * strategy's days-to-expiry at entry, and not in the past.
 */
export function pickExpiry(c: Candidate, listed: string[], now: Day = today()): string | null {
  const days = [...new Set(listed.map(expiryDay))].filter((d) => d >= now).sort();
  if (!days.length) return null;
  let pool = days;
  if (c.category !== 'weekly') pool = days.filter((d) => isMonthlyExpiry(d, days));
  if (c.category === 'yearly') {
    const months = new Set(c.config.expiryMonths?.length ? c.config.expiryMonths : [12]);
    const inMonths = pool.filter((d) => months.has(Number(d.slice(5, 7))));
    if (inMonths.length) pool = inMonths;
  }
  if (!pool.length) pool = days;
  const target = addDays(now, c.config.entryDaysBefore);
  const best = pool.reduce((a, d) => (Math.abs(daysBetween(d, target)) < Math.abs(daysBetween(a, target)) ? d : a));
  return listed.find((e) => expiryDay(e) === best) ?? best;
}

/**
 * The strategy's legs on today's chain: each strike nearest the rule's
 * distance from spot, priced at the chain's mid (or last price). Without a
 * chain the strikes come from the strike step and premiums are left at 0 to
 * be filled in.
 */
export function legsFromCandidate(
  c: Candidate,
  opts: { chain: OptionChain | null; spot: number; lotSize: number; lots: number; strikeStep: number },
): { legs: NewLeg[]; priced: boolean } {
  const rows = opts.chain?.rows ?? [];
  // A modelled chain (no listed quotes) is an estimate: the premiums are filled in but flagged.
  let priced = rows.length > 0 && opts.chain?.source !== 'model';
  const legs = c.rules.map((r) => {
    const target = opts.spot * (1 + r.offsetPct);
    if (r.type !== 'CE' && r.type !== 'PE') {
      return { action: r.action, type: r.type, strike: 0, premium: opts.spot, lots: r.lots * opts.lots, lotSize: opts.lotSize, expiry: null };
    }
    if (!rows.length) {
      const strike = Math.round(target / opts.strikeStep) * opts.strikeStep;
      return { action: r.action, type: r.type, strike, premium: 0, lots: r.lots * opts.lots, lotSize: opts.lotSize, expiry: null, instrumentKey: null, iv: null };
    }
    const row = rows.reduce((a, x) => (Math.abs(x.strike - target) < Math.abs(a.strike - target) ? x : a));
    const side = r.type === 'CE' ? row.call : row.put;
    const mid = sideMid(side);
    if (mid === null) priced = false;
    return {
      action: r.action,
      type: r.type,
      strike: row.strike,
      premium: mid !== null ? Number(mid.toFixed(2)) : 0,
      lots: r.lots * opts.lots,
      lotSize: opts.lotSize,
      instrumentKey: side?.instrumentKey ?? null,
      iv: side?.iv ?? null,
      expiry: opts.chain?.expiry ?? null,
    };
  });
  return { legs, priced };
}

/**
 * Loads a strategy sent from New Discovery into a builder once its chain is
 * on the right expiry: legs, strikes and premiums from the chain, and the
 * entry, exits and costs into the backtest settings, where they stay editable.
 */
export function useDiscoveryImport(opts: {
  market: Market;
  /** The builder is on screen (its chain is loading for its expiry). */
  active: boolean;
  symbol: string;
  setSymbol: (s: string) => void;
  chain: OptionChain | null;
  chainLoading: boolean;
  spot: number | null;
  lotSize: number;
  strikeStep: (spot: number) => number;
  setExpiry: (e: string) => void;
  replaceLegs: (legs: NewLeg[]) => void;
  onNotice: (msg: string) => void;
}) {
  const pending = useDiscovery((s) => (s.pendingImport?.market === opts.market ? s.pendingImport : null));
  const asked = useRef<string | null>(null);
  // The chain starts loading only once the builder is on screen: wait for it, up to 8 s, before building without it.
  const [gaveUp, setGaveUp] = useState<ImportRequest | null>(null);
  useEffect(() => {
    if (!pending || !opts.active) return;
    const t = window.setTimeout(() => setGaveUp(pending), 8000);
    return () => window.clearTimeout(t);
  }, [pending, opts.active]);
  const o = useRef(opts);
  useEffect(() => {
    o.current = opts;
  });

  useEffect(() => {
    if (!pending || !opts.active) return;
    const { symbol, setSymbol, chain, chainLoading, spot, setExpiry, replaceLegs, onNotice, lotSize, strikeStep } = o.current;
    const c = pending.candidate;
    if (symbol !== pending.symbol) {
      setSymbol(pending.symbol);
      return;
    }
    if (!chain?.rows?.length && gaveUp !== pending) return;
    if (chain?.expiryDates?.length) {
      const want = pickExpiry(c, chain.expiryDates);
      if (want && chain.expiry && expiryDay(chain.expiry) !== expiryDay(want)) {
        // One request for the expiry; if the chain comes back on another, use what it gives.
        if (asked.current !== want) {
          asked.current = want;
          setExpiry(want);
          return;
        }
        if (gaveUp !== pending) return;
      }
    }
    if (spot === null) {
      if (!chainLoading) {
        onNotice('No live price for the underlying, so the strategy could not be built.');
        useDiscovery.getState().clearImport();
      }
      return;
    }
    const wanted = asked.current;
    asked.current = null;
    const lots = Math.max(1, Math.round(useDiscovery.getState().settings[pending.market].lots || 1));
    const { legs, priced } = legsFromCandidate(c, { chain, spot, lotSize, lots, strikeStep: strikeStep(spot) });
    replaceLegs(legs);

    const cfg = c.config;
    const store = pending.market === 'US' ? useBacktestSettingsUS : useBacktestSettingsIN;
    store.getState().set({
      startYear: cfg.startYear,
      endYear: cfg.endYear,
      fromDay: cfg.fromDay,
      toDay: cfg.toDay,
      expiryMonths: cfg.expiryMonths,
      strikeTolerance: cfg.strikeTolerance,
      entryDaysBefore: cfg.entryDaysBefore,
      expiryFilter: cfg.expiryFilter,
      strikeMode: 'pct',
      oneAtATime: true,
      exits: cfg.exits,
      costs: cfg.costs,
      capital: null,
    });
    const off = wanted && chain?.expiry && expiryDay(chain.expiry) !== expiryDay(wanted) ? ` Built on ${expiryDay(chain.expiry)}: the ${expiryDay(wanted)} chain didn’t load.` : '';
    onNotice(
      (priced
        ? `Loaded “${c.name}” (${c.params}) — premiums from today’s chain; the backtest below has its rules.`
        : chain?.source === 'model'
          ? `Loaded “${c.name}” — premiums are model estimates (no listed quotes); check them before trading.`
          : `Loaded “${c.name}” — enter premiums manually (no live quotes for some legs).`) + off,
    );
    useDiscovery.getState().clearImport();
  }, [pending, gaveUp, opts.active, opts.symbol, opts.chain, opts.chainLoading, opts.spot]);
}
