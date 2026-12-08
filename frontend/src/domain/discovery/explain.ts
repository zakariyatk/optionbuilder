import type { Candidate } from './types';
import { CATEGORIES } from './candidates';

export interface ConditionSection {
  title: string;
  items: string[];
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const pct = (v: number) => `${Number((v * 100).toFixed(2))}%`;
const legName = (type: 'CE' | 'PE' | 'FUT' | 'EQ') => (type === 'CE' ? 'CALL' : type === 'PE' ? 'PUT' : type);

/**
 * "Strategy Conditions": the rules a strategy was actually tested with, in
 * plain words, built from its leg rules and backtest settings (never a fixed
 * description), so the text always matches the numbers.
 */
export function strategyConditions(c: Candidate, currency: string): ConditionSection[] {
  const cfg = c.config;
  const ex = cfg.exits;
  const months = cfg.expiryMonths?.length ? cfg.expiryMonths.map((m) => MONTHS[m - 1]).join(', ') : null;
  const cycle =
    c.category === 'yearly'
      ? `the monthly (last) expiry of ${months ?? 'December'} each year`
      : c.category === 'monthly'
        ? 'each monthly (last-of-month) expiry'
        : 'every expiry, weekly and monthly';

  const entry = [
    `Trade ${cycle} from ${cfg.fromDay} to ${cfg.toDay}.`,
    `Enter at the close of the last trading day on or before ${cfg.entryDaysBefore} calendar days before that expiry.`,
    'Only one position at a time: an expiry whose entry falls before the previous trade has closed is skipped.',
    'Every leg must have a real price on the entry day; if any leg has none, that expiry is skipped (no estimated entry).',
  ];

  const strikes = c.rules.map((r) => {
    const side = r.action === 'SELL' ? 'Sell' : 'Buy';
    const dist = Math.abs(r.offsetPct) < 1e-9 ? 'at the money (nearest strike to spot)' : `${pct(Math.abs(r.offsetPct))} ${r.offsetPct > 0 ? 'above' : 'below'} spot`;
    const lots = `${r.lots} lot${r.lots > 1 ? 's' : ''}`;
    return `${side} ${lots} ${legName(r.type)} ${dist}, on the same expiry.`;
  });
  strikes.push(
    'Strikes are measured from the underlying’s close on the entry day — data available at entry, no look-ahead — and the nearest strike that had a price that day is used.',
  );
  if (c.otm.wing !== null) strikes.push(`Protective wings sit a further ${c.otm.wing}% of spot beyond each short strike.`);

  const adjust: string[] = [];
  if (ex.premium.on && ex.premium.legStopOn) {
    const mult = 1 + ex.premium.legStopPct / 100;
    adjust.push('Monitor each short leg’s premium independently at every daily close.');
    adjust.push(`If a leg’s premium reaches ${Number(mult.toFixed(2))}× its entry premium, close that leg only.`);
    adjust.push('Keep the other legs open; they continue under the remaining exit rules.');
  } else adjust.push('No adjustments: all legs are held together until an exit rule closes the position.');

  const stop: string[] = [];
  if (ex.stop.on) {
    stop.push(
      ex.stop.mode === 'creditMultiple'
        ? `Close all legs when the cost to buy the position back reaches ${ex.stop.amount}× the credit received (a loss of ${Number((ex.stop.amount - 1).toFixed(2))}× the credit, before costs).`
        : `Close all legs when the position’s loss reaches ${currency}${ex.stop.amount.toLocaleString()} (before costs).`,
    );
  }
  if (ex.premium.on && ex.premium.legStopOn) stop.push(`Per-leg stop as above at ${Number((1 + ex.premium.legStopPct / 100).toFixed(2))}× entry premium.`);
  if (!stop.length) stop.push('No stop-loss: losses run to the exit date or expiry.');
  stop.push('Stops are checked once a day at the close and fill at that close; moves inside the day are not seen.');

  const target: string[] = [];
  if (ex.target.on) {
    target.push(
      ex.target.mode === 'creditPct'
        ? `Close all legs once ${ex.target.amount}% of the entry credit has been earned (before costs).`
        : `Close all legs once profit reaches ${currency}${ex.target.amount.toLocaleString()} (before costs).`,
    );
  } else target.push('No early profit booking: premium is held to decay until the exit date or expiry.');

  const exit: string[] = [];
  if (ex.time.on) {
    const held = cfg.entryDaysBefore - ex.time.daysBefore;
    exit.push(`Maximum holding period of about ${held} calendar days: close everything at the close ${ex.time.daysBefore} day${ex.time.daysBefore === 1 ? '' : 's'} before expiry.`);
  }
  exit.push('Whatever is still open on expiry day settles at intrinsic value from the underlying’s close (cash settlement), with no exit costs.');
  exit.push('When several rules fire on the same close, the order is: combined stop, profit target, per-leg stop, time exit, expiry.');

  const costs = cfg.costs;
  const costItems = [
    `Brokerage ${currency}${costs.perOrder} per order${costs.perLot ? ` + ${currency}${costs.perLot} per lot / contract` : ''}, charges ${costs.chargesPct}% of premium turnover, slippage ${costs.slippagePct}% of price on every traded fill.`,
    'Lot sizes come from each historical expiry’s contract when the data has them.',
  ];

  return [
    { title: 'Entry rules', items: entry },
    { title: 'Strike selection', items: strikes },
    { title: 'Adjustment rules', items: adjust },
    { title: 'Stop-loss rules', items: stop },
    { title: 'Profit booking', items: target },
    { title: 'Final exit', items: exit },
    { title: 'Costs & execution', items: costItems },
  ];
}

export const categoryNote = (id: Candidate['category']) => CATEGORIES.find((c) => c.id === id)?.note ?? '';
