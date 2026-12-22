import type { LegAction, LegType } from '../types';

/**
 * Historical options backtesting: the data the engine works on and the
 * settings it runs with. The engine (engine.ts) is separate from the payoff
 * engine (payoff.ts): it never prices an option with a model. Every premium it
 * trades at is a historical traded price from the data provider; anything else
 * it uses (a stale last trade, settlement at intrinsic value) is recorded on
 * the trade so the results say so.
 */

/** YYYY-MM-DD, the exchange's calendar date. */
export type Day = string;

export type BarInterval = 'day' | '30minute';

/** One OHLC bar. `t` is unix seconds; `d` the exchange-local trading day it belongs to. */
export interface Bar {
  t: number;
  d: Day;
  o: number;
  h: number;
  l: number;
  c: number;
  /**
   * Not a quote of this contract: its value that day estimated from the rest of that day's quoted
   * chain (see surface.ts), for a day the source recorded other strikes / expiries but not this one.
   */
  est?: boolean;
}

/** A listed contract on a historical expiry. */
export interface HistContract {
  /** Provider's key for its candles (an Upstox expired instrument key, or a CSV contract id). */
  key: string;
  type: 'CE' | 'PE' | 'FUT';
  /** 0 for futures. */
  strike: number;
  expiry: Day;
  /** Units per lot on that expiry (NSE lot sizes change over the years). Null when the source doesn't say. */
  lotSize: number | null;
  /** Exchange trading symbol, for the trade table. */
  name: string;
}

/**
 * Where historical prices come from. Upstox (expired NSE contracts) and an
 * imported CSV both implement this, so the engine doesn't care which.
 */
export interface HistoricalProvider {
  id: 'upstox' | 'csv' | 'demo';
  /** Shown on the results: "Upstox expired contracts", "Imported CSV: file.csv". */
  label: string;
  intervals: BarInterval[];
  /** What the prices are, for the results: e.g. "end-of-day bid/ask mid quotes". Traded closes when absent. */
  priceNote?: string;
  /** Expiry dates with data, ascending, between `from` and `to` inclusive. */
  expiries(from: Day, to: Day): Promise<Day[]>;
  /** The underlying's bars, ascending. These also define the trading calendar (holidays have no bar). */
  underlying(from: Day, to: Day, interval: BarInterval): Promise<Bar[]>;
  /** Contracts that were listed on an expiry. */
  contracts(expiry: Day): Promise<HistContract[]>;
  /**
   * Keys of an expiry's contracts that have a price on `day`, when the source can tell cheaply. Strikes
   * are then picked among those (known on the entry day, so no look-ahead) instead of among every listed one.
   */
  quotedOn?(expiry: Day, day: Day): Promise<Set<string>>;
  /** Bars per contract key, ascending. A contract that never traded in the range maps to []. */
  bars(keys: string[], from: Day, to: Day, interval: BarInterval): Promise<Record<string, Bar[]>>;
}

/**
 * How one leg of the builder's strategy is rebuilt on a historical expiry:
 * the same side, type and lots, at the same distance from the underlying,
 * on the same expiry in sequence (0 = the strategy's nearest expiry).
 */
export interface LegRule {
  action: LegAction;
  type: LegType;
  lots: number;
  /** Units per lot as built today; used for stock legs, and when the source has no lot size. */
  lotSize: number;
  /** Strike distance from the spot when the strategy was built, as a fraction (0.02 = 2% above). */
  offsetPct: number;
  /** The same distance in price points. */
  offsetPts: number;
  /** 0 = the base (nearest) expiry; 1 = the next expiry after it, and so on. */
  expiryIndex: number;
}

export type StrikeMode = 'pct' | 'points';
export type ExpiryFilter = 'all' | 'monthly' | 'weekly';

export interface ExitSettings {
  /**
   * B. Target on total P&L (before costs). `amount` is money, or with mode 'creditPct' a % of the
   * credit received at entry (book profit once that much of the premium has been earned).
   * A (expiry) is always on: whatever is still open on the base expiry settles there.
   */
  target: { on: boolean; amount: number; mode?: 'amount' | 'creditPct' };
  /**
   * C. Stop on total P&L (before costs). `amount` is money, or with mode 'creditMultiple' a multiple of
   * the entry credit that the position's premium may reach (2 = exit when it costs twice the credit to close).
   */
  stop: { on: boolean; amount: number; mode?: 'amount' | 'creditMultiple' };
  time: { on: boolean; daysBefore: number };
  premium: {
    on: boolean;
    /** Close a leg when its premium moves against it by this % of its entry premium (short: rises; long: falls). */
    legStopOn: boolean;
    legStopPct: number;
    /** Close a leg when its premium moves in its favour by this % (short: decays; long: rises). */
    legTargetOn: boolean;
    legTargetPct: number;
    /** What a premium trigger closes: just that leg, or the whole strategy. */
    scope: 'leg' | 'all';
  };
}

export interface CostSettings {
  /** Flat brokerage per executed order (one leg, one side). */
  perOrder: number;
  /** Fee per lot / contract traded. */
  perLot: number;
  /** Taxes and exchange charges, % of premium turnover. */
  chargesPct: number;
  /** Adverse fill, % of the price: buys fill higher, sells lower. */
  slippagePct: number;
}

export interface BacktestConfig {
  startYear: number;
  endYear: number;
  interval: BarInterval;
  expiryFilter: ExpiryFilter;
  /** Expiries the user unticked. */
  excluded: Day[];
  /** Only base expiries in these calendar months (1–12), e.g. [12] for December cycles. All when absent. */
  expiryMonths?: number[];
  /** Exact date range of base expiries; narrows startYear / endYear when set. */
  fromDay?: Day;
  toDay?: Day;
  /** Enter this many calendar days before the base expiry (on the last trading day on or before it). */
  entryDaysBefore: number;
  strikeMode: StrikeMode;
  /**
   * How far the strike used may be from the rule's target, as a fraction of spot: the larger of `abs`
   * and `rel` × the rule's own distance from spot. Past that the expiry is skipped rather than traded
   * at a different distance. No limit when absent.
   */
  strikeTolerance?: { abs: number; rel: number };
  /** Skip an expiry whose entry falls before the previous trade has closed. */
  oneAtATime: boolean;
  /** Capital per trade, for return %. */
  capital: number;
  exits: ExitSettings;
  costs: CostSettings;
}

export type ExitReason = 'Expiry' | 'Target profit' | 'Stop loss' | 'Time exit' | 'Premium stop' | 'Premium target';

export interface LegFill {
  action: LegAction;
  type: LegType;
  strike: number;
  expiry: Day | null;
  name: string;
  /** Units (lots × lot size). */
  qty: number;
  lots: number;
  entryPrice: number;
  entryAt: number;
  exitPrice: number;
  exitAt: number;
  exitReason: ExitReason;
  /** Settled at intrinsic value from the underlying's close, not traded. */
  settled: boolean;
  gross: number;
  costs: number;
}

export interface Trade {
  id: string;
  baseExpiry: Day;
  entryAt: number;
  entryDay: Day;
  exitAt: number;
  exitDay: Day;
  spotAtEntry: number;
  spotAtExit: number;
  legs: LegFill[];
  /** + credit received, − debit paid, at the entry fills. */
  entryPremium: number;
  /** + credit received, − debit paid to close (or settle). */
  exitPremium: number;
  exitReason: ExitReason;
  gross: number;
  costs: number;
  net: number;
  returnPct: number;
  /** Calendar days held. */
  holdingDays: number;
  /** Data caveats for this trade: stale prices, settlement at intrinsic, etc. */
  notes: string[];
  /**
   * Mark-to-market net P&L (after costs paid so far) at the close of each day held, with each leg's
   * price used for that mark (`p`, in leg order; the last traded price when a leg didn't trade).
   */
  marks: { d: Day; v: number; p?: number[] }[];
}

export interface SkippedExpiry {
  expiry: Day;
  reason: string;
}

export interface BacktestResult {
  config: BacktestConfig;
  source: string;
  sourceId: HistoricalProvider['id'];
  priceNote?: string;
  symbol: string;
  strategyName: string;
  trades: Trade[];
  skipped: SkippedExpiry[];
  ranAt: number;
}
