import type { BacktestConfig, Bar, BarInterval, Day, ExitReason, HistContract, LegFill, LegRule, StrikeMode, Trade } from './types';
import { daysBetween } from './rules';

/**
 * The backtesting engine: rebuilds a strategy on one historical expiry and
 * walks it forward bar by bar, oldest first.
 *
 * - Entries fill at the contract's own historical price only; a leg with no
 *   price on the entry day means the trade is skipped rather than entered at
 *   an invented price. Later bars use the contract's own price when there is
 *   one; otherwise, where the source can value it from that day's quoted chain
 *   (end-of-day CSVs, see surface.ts), that estimate, flagged on the trade;
 *   otherwise its last price stands in and the trade records it as stale.
 * - Every exit check on a bar uses that bar's close and earlier data only, and
 *   fills at that same close: no look-ahead. With daily bars that means stops
 *   and targets are checked once a day, at the close.
 * - What is still open on the base expiry settles at intrinsic value from the
 *   underlying's close that day (how NSE cash-settles index options), and is
 *   marked as settled.
 */

const sign = (a: 'BUY' | 'SELL') => (a === 'BUY' ? 1 : -1);

/** Recorded on a trade that was marked (or closed) on a day its contract had no quote of its own. */
export const ESTIMATED_NOTE = 'Some marks used a value estimated from that day’s quoted option chain (the contract itself had no quote that day)';

/** The contract of a leg's type nearest the rule's strike. Ties go to the strike nearer the spot. */
export function selectContract(contracts: HistContract[], rule: LegRule, spot: number, mode: StrikeMode): HistContract | null {
  if (rule.type === 'EQ') return null;
  if (rule.type === 'FUT') return contracts.find((c) => c.type === 'FUT') ?? null;
  const target = mode === 'pct' ? spot * (1 + rule.offsetPct) : spot + rule.offsetPts;
  let best: HistContract | null = null;
  for (const c of contracts) {
    if (c.type !== rule.type) continue;
    if (
      !best ||
      Math.abs(c.strike - target) < Math.abs(best.strike - target) - 1e-9 ||
      (Math.abs(Math.abs(c.strike - target) - Math.abs(best.strike - target)) <= 1e-9 && Math.abs(c.strike - spot) < Math.abs(best.strike - spot))
    ) {
      best = c;
    }
  }
  return best;
}

/** The last trading day on or before `target` (and no earlier than `floor`), from the sorted list of trading days. */
export function tradingDayOnOrBefore(days: Day[], target: Day, floor?: Day): Day | null {
  let lo = 0;
  let hi = days.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (days[mid] <= target) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  if (found < 0) return null;
  const d = days[found];
  return floor && d < floor ? null : d;
}

export interface PlannedLeg {
  rule: LegRule;
  /** Null for a stock leg, which trades the underlying itself. */
  contract: HistContract | null;
  qty: number;
  /** The contract's bars, or the underlying's for a stock leg. */
  bars: Bar[];
}

export interface TradeInput {
  baseExpiry: Day;
  entryDay: Day;
  /** The time-exit day, when that exit is on. */
  timeExitDay: Day | null;
  legs: PlannedLeg[];
  /** The underlying's bars covering entry day to base expiry: the trade's clock. */
  underlying: Bar[];
  interval: BarInterval;
  config: Pick<BacktestConfig, 'exits' | 'costs' | 'capital'>;
}

export type TradeOutcome = { trade: Trade } | { skip: string };

/** Index on the underlying's timeline of each bar of a leg, by trading day (daily) or timestamp (intraday). */
function alignToTimeline(bars: Bar[], timeline: Bar[], interval: BarInterval): (Bar | undefined)[] {
  const at = new Map<string | number, number>();
  timeline.forEach((b, i) => at.set(interval === 'day' ? b.d : b.t, i));
  const out: (Bar | undefined)[] = new Array(timeline.length);
  for (const b of bars) {
    const i = at.get(interval === 'day' ? b.d : b.t);
    if (i !== undefined) out[i] = b;
  }
  return out;
}

function legLabel(rule: LegRule, c: HistContract | null): string {
  return c ? c.name : `${rule.type} (underlying)`;
}

export function simulateTrade(input: TradeInput): TradeOutcome {
  const { legs, underlying, interval, config, baseExpiry, entryDay, timeExitDay } = input;
  const { exits, costs } = config;

  // The trade's clock: from the last bar of the entry day to the last bar on or before the base expiry.
  const timeline = underlying.filter((b) => b.d >= entryDay && b.d <= baseExpiry);
  let i0 = -1;
  for (let i = 0; i < timeline.length; i++) if (timeline[i].d === entryDay) i0 = i;
  if (i0 < 0) return { skip: `No underlying price on the entry day (${entryDay})` };
  const iEnd = timeline.length - 1;
  const notes = new Set<string>();
  if (timeline[iEnd].d !== baseExpiry) notes.add(`Underlying has no bar on expiry day; settled on ${timeline[iEnd].d}'s close`);

  const n = legs.length;
  const aligned = legs.map((l) => (l.contract ? alignToTimeline(l.bars, timeline, interval) : timeline.map((b) => b)));

  // Entry: each leg's latest trade on the entry day, at or before the entry bar.
  const entry: number[] = [];
  for (let k = 0; k < n; k++) {
    let bar: Bar | undefined;
    for (let i = i0; i >= 0 && timeline[i].d === entryDay; i--) {
      // Entries fill at the contract's own price, never at an estimate.
      if (aligned[k][i] && !aligned[k][i]!.est) {
        bar = aligned[k][i];
        break;
      }
    }
    if (!bar || !(bar.c > 0)) {
      return { skip: `${legLabel(legs[k].rule, legs[k].contract)} did not trade on the entry day (${entryDay})` };
    }
    if (bar.t !== timeline[i0].t && interval !== 'day') notes.add(`Entry price for ${legLabel(legs[k].rule, legs[k].contract)} is its last trade before the entry bar`);
    entry.push(bar.c);
  }

  const costOf = (price: number, qty: number, lots: number, traded: boolean) =>
    (traded ? costs.perOrder + costs.perLot * lots + (costs.slippagePct / 100) * price * qty : 0) + (costs.chargesPct / 100) * price * qty;

  const open = legs.map(() => true);
  const last = entry.slice();
  const fills: (LegFill | null)[] = legs.map(() => null);
  let realized = 0;
  let costsPaid = 0;
  for (let k = 0; k < n; k++) costsPaid += costOf(entry[k], legs[k].qty, legs[k].rule.lots, true);

  const marks: { d: Day; v: number; p?: number[] }[] = [];
  // Credit received for the options at entry: the base of credit-relative targets and stops.
  const credit = legs.reduce((a, l, k) => (l.rule.type === 'CE' || l.rule.type === 'PE' ? a - sign(l.rule.action) * entry[k] * l.qty : a), 0);
  const targetLevel = !exits.target.on || !(exits.target.amount > 0) ? null : exits.target.mode === 'creditPct' ? (credit > 0 ? (credit * exits.target.amount) / 100 : null) : exits.target.amount;
  const stopLevel = !exits.stop.on || !(exits.stop.amount > 0) ? null : exits.stop.mode === 'creditMultiple' ? (credit > 0 && exits.stop.amount > 1 ? (exits.stop.amount - 1) * credit : null) : exits.stop.amount;
  if (credit <= 0 && ((exits.target.on && exits.target.mode === 'creditPct') || (exits.stop.on && exits.stop.mode === 'creditMultiple'))) {
    notes.add('Entered for a net debit, so the credit-based target / stop did not apply');
  }
  let exitReason: ExitReason | null = null;
  let exitIndex = iEnd;

  const close = (k: number, i: number, price: number, reason: ExitReason, settled: boolean) => {
    const l = legs[k];
    const exitCost = costOf(price, l.qty, l.rule.lots, !settled);
    const gross = sign(l.rule.action) * (price - entry[k]) * l.qty;
    realized += gross;
    costsPaid += exitCost;
    open[k] = false;
    fills[k] = {
      action: l.rule.action,
      type: l.rule.type,
      strike: l.contract?.strike ?? 0,
      expiry: l.contract?.expiry ?? null,
      name: legLabel(l.rule, l.contract),
      qty: l.qty,
      lots: l.rule.lots,
      entryPrice: entry[k],
      entryAt: timeline[i0].t,
      exitPrice: price,
      exitAt: timeline[i].t,
      exitReason: reason,
      settled,
      gross,
      costs: costOf(entry[k], l.qty, l.rule.lots, true) + exitCost,
    };
  };
  const mtm = () => {
    let v = realized;
    for (let k = 0; k < n; k++) if (open[k]) v += sign(legs[k].rule.action) * (last[k] - entry[k]) * legs[k].qty;
    return v;
  };
  const closeAll = (i: number, reason: ExitReason) => {
    for (let k = 0; k < n; k++) if (open[k]) close(k, i, last[k], reason, false);
  };
  const isOption = (k: number) => legs[k].rule.type === 'CE' || legs[k].rule.type === 'PE';

  for (let i = i0 + 1; i <= iEnd && open.some(Boolean); i++) {
    const bar = timeline[i];
    const fresh: boolean[] = [];
    for (let k = 0; k < n; k++) {
      const b = aligned[k][i];
      fresh.push(!!b);
      if (b && b.c >= 0) last[k] = b.c;
      if (b?.est && open[k]) notes.add(ESTIMATED_NOTE);
    }
    const final = i === iEnd;
    const staleOpen = legs.some((_, k) => open[k] && !fresh[k]);
    let reason: ExitReason | null = null;

    // B / C: total strategy P&L (realised + open, before costs) at this close.
    const pnl = mtm();
    if (stopLevel !== null && pnl <= -stopLevel) reason = 'Stop loss';
    else if (targetLevel !== null && pnl >= targetLevel) reason = 'Target profit';
    if (reason) {
      if (staleOpen) notes.add('A leg had no trade on the exit bar; it was closed at its last traded price');
      closeAll(i, reason);
      exitReason = reason;
      exitIndex = i;
      break;
    }

    // E: per-leg premium conditions, on fresh trades only (a stale price is no new information).
    if (exits.premium.on) {
      for (let k = 0; k < n && !reason; k++) {
        if (!open[k] || !fresh[k] || !isOption(k)) continue;
        const e = entry[k];
        const p = last[k];
        const short = legs[k].rule.action === 'SELL';
        const s = exits.premium.legStopPct / 100;
        const g = exits.premium.legTargetPct / 100;
        let hit: ExitReason | null = null;
        if (exits.premium.legStopOn && s > 0 && (short ? p >= e * (1 + s) : p <= e * (1 - s))) hit = 'Premium stop';
        else if (exits.premium.legTargetOn && g > 0 && (short ? p <= e * (1 - g) : p >= e * (1 + g))) hit = 'Premium target';
        if (!hit) continue;
        if (exits.premium.scope === 'all') {
          if (staleOpen) notes.add('A leg had no trade on the exit bar; it was closed at its last traded price');
          closeAll(i, hit);
          reason = hit;
        } else {
          close(k, i, p, hit, false);
        }
      }
      if (reason) {
        exitReason = reason;
        exitIndex = i;
        break;
      }
      if (!open.some(Boolean)) {
        // Every leg closed on its own premium trigger: the last one to close decides the trade's reason.
        exitReason = fills.reduce<LegFill | null>((a, f) => (f && (!a || f.exitAt >= a.exitAt) ? f : a), null)?.exitReason ?? 'Premium stop';
        exitIndex = i;
        break;
      }
    }

    // D: time-based exit on the chosen day.
    if (timeExitDay && bar.d >= timeExitDay && (i === iEnd || timeline[i + 1].d !== bar.d)) {
      if (staleOpen) notes.add('A leg had no trade on the exit bar; it was closed at its last traded price');
      closeAll(i, 'Time exit');
      exitReason = 'Time exit';
      exitIndex = i;
      break;
    }

    // A: expiry. Legs expiring today settle at intrinsic; later-expiry legs and futures/stock close at the market.
    if (final) {
      const spot = bar.c;
      for (let k = 0; k < n; k++) {
        if (!open[k]) continue;
        const l = legs[k];
        const expiresNow = l.contract && l.contract.expiry <= bar.d;
        if (expiresNow && isOption(k)) {
          const intrinsic = Math.max(0, l.rule.type === 'CE' ? spot - l.contract!.strike : l.contract!.strike - spot);
          close(k, i, intrinsic, 'Expiry', true);
        } else if (expiresNow && l.rule.type === 'FUT') {
          close(k, i, spot, 'Expiry', true);
        } else {
          if (!fresh[k]) notes.add(`${legLabel(l.rule, l.contract)} closed at its last traded price (no trade on ${bar.d})`);
          close(k, i, last[k], 'Expiry', false);
          if (l.contract) notes.add('Later-expiry legs closed at the market on the base expiry');
        }
      }
      exitReason = 'Expiry';
      exitIndex = i;
      break;
    }

    if (staleOpen) notes.add('Some marks used a leg’s last traded price (no trade that bar)');
    // A mark at each day's last bar, for the equity curve.
    if (timeline[i + 1]?.d !== bar.d) marks.push({ d: bar.d, v: mtm() - costsPaid, p: last.slice() });
  }

  // Data ran out before expiry (shouldn't happen when the timeline reaches it): close at the last prices.
  if (open.some(Boolean)) {
    notes.add('Data ended before expiry; closed at the last traded prices');
    closeAll(iEnd, 'Expiry');
    exitReason = 'Expiry';
    exitIndex = iEnd;
  }

  const legFills = fills as LegFill[];
  const gross = legFills.reduce((a, f) => a + f.gross, 0);
  const totalCosts = legFills.reduce((a, f) => a + f.costs, 0);
  const net = gross - totalCosts;
  const exitBar = timeline[exitIndex];
  if (marks[marks.length - 1]?.d === exitBar.d) marks.pop();
  marks.push({ d: exitBar.d, v: net, p: legFills.map((f) => f.exitPrice) });
  const options = legFills.filter((f) => f.type === 'CE' || f.type === 'PE');
  const capital = config.capital > 0 ? config.capital : 0;

  return {
    trade: {
      id: baseExpiry,
      baseExpiry,
      entryAt: timeline[i0].t,
      entryDay,
      exitAt: exitBar.t,
      exitDay: exitBar.d,
      spotAtEntry: timeline[i0].c,
      spotAtExit: exitBar.c,
      legs: legFills,
      entryPremium: options.reduce((a, f) => a - sign(f.action) * f.entryPrice * f.qty, 0),
      exitPremium: options.reduce((a, f) => a + sign(f.action) * f.exitPrice * f.qty, 0),
      exitReason: exitReason ?? 'Expiry',
      gross,
      costs: totalCosts,
      net,
      returnPct: capital ? (net / capital) * 100 : 0,
      holdingDays: daysBetween(entryDay, exitBar.d),
      notes: [...notes],
      marks,
    },
  };
}
