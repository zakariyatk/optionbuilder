import { describe, expect, it, vi } from 'vitest';
import { csvProvider, parseOptionsCsv } from '../backtest/csv';
import { simulateTrade, type PlannedLeg } from '../backtest/engine';
import { runBacktest } from '../backtest/runner';
import type { BacktestConfig, Bar, HistContract, HistoricalProvider, LegFill, LegRule, Trade } from '../backtest/types';
import { cachedProvider } from './cachedProvider';
import { buildCandidates, defaultSpace, exitVariants, STRUCTURES } from './candidates';
import { strategyConditions } from './explain';
import { tradeMargin } from './margin';
import { maxConsecutiveLosses, scoreAll, strategyMetrics } from './metrics';
import { runDiscovery } from './run';
import type { DiscoverySettings, Metrics, StrategyResult } from './types';

const bar = (d: string, c: number): Bar => ({ t: Date.parse(`${d}T00:00:00Z`) / 1000, d, o: c, h: c, l: c, c });
const DAYS = ['2024-01-01', '2024-01-02', '2024-01-03', '2024-01-04', '2024-01-05'];
const EXP = '2024-01-05';
const contract = (type: 'CE' | 'PE', strike: number): HistContract => ({ key: `${type}${strike}`, type, strike, expiry: EXP, lotSize: 10, name: `${strike} ${type}` });
const rule = (action: 'BUY' | 'SELL', type: 'CE' | 'PE', offsetPct = 0): LegRule => ({ action, type, lots: 1, lotSize: 10, offsetPct, offsetPts: 0, expiryIndex: 0 });
const leg = (action: 'BUY' | 'SELL', type: 'CE' | 'PE', strike: number, closes: number[]): PlannedLeg => ({
  rule: rule(action, type),
  contract: contract(type, strike),
  qty: 10,
  bars: DAYS.map((d, i) => bar(d, closes[i])),
});

const base: BacktestConfig = {
  startYear: 2024,
  endYear: 2024,
  interval: 'day',
  expiryFilter: 'all',
  excluded: [],
  entryDaysBefore: 4,
  strikeMode: 'pct',
  oneAtATime: true,
  capital: 10_000,
  exits: {
    target: { on: false, amount: 0 },
    stop: { on: false, amount: 0 },
    time: { on: false, daysBefore: 1 },
    premium: { on: false, legStopOn: false, legStopPct: 50, legTargetOn: false, legTargetPct: 50, scope: 'leg' },
  },
  costs: { perOrder: 0, perLot: 0, chargesPct: 0, slippagePct: 0 },
};
const sim = (legs: PlannedLeg[], cfg: BacktestConfig) => {
  const out = simulateTrade({ baseExpiry: EXP, entryDay: DAYS[0], timeExitDay: null, legs, underlying: DAYS.map((d) => bar(d, 1000)), interval: 'day', config: cfg });
  if ('skip' in out) throw new Error(out.skip);
  return out.trade;
};

describe('credit-relative exits', () => {
  it('books profit at a % of the entry credit', () => {
    // Credit 100 × 10 = 1000; 50% is earned once the premium is 50.
    const t = sim([leg('SELL', 'CE', 1100, [100, 80, 50, 40, 10])], { ...base, exits: { ...base.exits, target: { on: true, amount: 50, mode: 'creditPct' } } });
    expect(t.exitReason).toBe('Target profit');
    expect(t.exitDay).toBe('2024-01-03');
    expect(t.gross).toBe(500);
  });
  it('stops when the premium reaches a multiple of the credit', () => {
    // 2× stop: exit when it costs 200 to buy back (loss = 1× credit).
    const t = sim([leg('SELL', 'CE', 1100, [100, 150, 210, 300, 0])], { ...base, exits: { ...base.exits, stop: { on: true, amount: 2, mode: 'creditMultiple' } } });
    expect(t.exitReason).toBe('Stop loss');
    expect(t.exitDay).toBe('2024-01-03');
    expect(t.gross).toBe(-1100);
  });
  it('ignores credit-based rules on a net debit and says so', () => {
    const t = sim([leg('BUY', 'CE', 1100, [100, 300, 300, 300, 300])], { ...base, exits: { ...base.exits, target: { on: true, amount: 10, mode: 'creditPct' } } });
    expect(t.exitReason).toBe('Expiry');
    expect(t.notes.join()).toMatch(/net debit/);
  });
  it('records each leg’s price on every mark', () => {
    const t = sim([leg('SELL', 'CE', 1100, [100, 80, 50, 40, 10]), leg('SELL', 'PE', 900, [90, 70, 60, 30, 5])], base);
    expect(t.marks[0].p).toEqual([80, 70]);
  });
});

describe('strike tolerance', () => {
  // Only a 1040 call is quoted: 4% from spot, when the rule asks for 10%.
  const csv = ['date,expiry,type,strike,close,underlying', ...DAYS.map((d) => `${d},${EXP},CE,1040,${10},1000`)].join('\n');
  it('skips an expiry rather than trading a strike far from the target', async () => {
    const res = await runBacktest({
      provider: csvProvider(parseOptionsCsv(csv), 'x.csv'),
      rules: [rule('SELL', 'CE', 0.1)],
      config: { ...base, strikeTolerance: { abs: 0.0025, rel: 0.2 } },
      symbol: 'X',
      strategyName: 'x',
      today: '2024-06-01',
    });
    expect(res.trades).toHaveLength(0);
    expect(res.skipped[0].reason).toMatch(/No CE strike near the target/);
  });
  it('trades it when no tolerance is set (the backtester’s behaviour)', async () => {
    const res = await runBacktest({ provider: csvProvider(parseOptionsCsv(csv), 'x.csv'), rules: [rule('SELL', 'CE', 0.1)], config: base, symbol: 'X', strategyName: 'x', today: '2024-06-01' });
    expect(res.trades).toHaveLength(1);
  });
});

const fill = (action: 'BUY' | 'SELL', type: 'CE' | 'PE', strike: number, entryPrice: number, qty = 10): LegFill => ({
  action,
  type,
  strike,
  expiry: EXP,
  name: '',
  qty,
  lots: 1,
  entryPrice,
  entryAt: 0,
  exitPrice: 0,
  exitAt: 0,
  exitReason: 'Expiry',
  settled: true,
  gross: 0,
  costs: 0,
});
const tradeOf = (legs: LegFill[], net = 0, exitDay = EXP, marks: Trade['marks'] = []): Trade => ({
  id: exitDay,
  baseExpiry: exitDay,
  entryAt: 0,
  entryDay: '2024-01-01',
  exitAt: 0,
  exitDay,
  spotAtEntry: 1000,
  spotAtExit: 1000,
  legs,
  entryPremium: 0,
  exitPremium: 0,
  exitReason: 'Expiry',
  gross: net,
  costs: 0,
  net,
  returnPct: 0,
  holdingDays: 4,
  notes: [],
  marks: marks.length ? marks : [{ d: exitDay, v: net }],
});

describe('margin estimate', () => {
  it('charges a hedged condor its widest spread', () => {
    const t = tradeOf([fill('SELL', 'CE', 1050, 5), fill('BUY', 'CE', 1080, 2), fill('SELL', 'PE', 950, 5), fill('BUY', 'PE', 900, 2)]);
    expect(tradeMargin(t, 'IN')).toBe(50 * 10);
  });
  it('charges an Indian strangle its larger side at ~12% of notional', () => {
    const t = tradeOf([fill('SELL', 'CE', 1050, 5), fill('SELL', 'PE', 950, 5)]);
    expect(tradeMargin(t, 'IN')).toBeCloseTo(0.12 * 1000 * 10);
  });
  it('uses Reg T for a US naked put', () => {
    // max(20% × 1000 − 50 OTM, 10% × 950) = 150 per share, plus the premium.
    const t = tradeOf([fill('SELL', 'PE', 950, 4)]);
    expect(tradeMargin(t, 'US')).toBeCloseTo(150 * 10 + 40);
  });
});

const settings = (over: Partial<DiscoverySettings> = {}): DiscoverySettings => ({
  market: 'IN',
  symbol: 'NIFTY',
  period: { kind: 'custom', from: '2024-01-01', to: '2024-12-31' },
  categories: { yearly: { ...defaultSpace('yearly'), on: false }, monthly: { ...defaultSpace('monthly'), on: false }, weekly: { on: true, otmPcts: [1, 2], entryDays: [4] } },
  structures: ['strangle', 'call'],
  wingPct: 2,
  asymmetric: false,
  targetPcts: [50],
  stopMultiples: [2],
  legStopMultiples: [2],
  maxHoldDays: [2],
  minTrades: 1,
  lots: 1,
  lotSize: 10,
  costs: { perOrder: 0, perLot: 0, chargesPct: 0, slippagePct: 0 },
  ...over,
});

describe('candidate grid', () => {
  it('crosses structures, distances, entries and exits', () => {
    const c = buildCandidates(settings());
    // Strangle: 2 distances × 7 exits (base, TP, SL, TP+SL, leg SL, leg SL+TP, max hold); call: 2 × 5 (no leg stops).
    expect(c).toHaveLength(2 * 7 + 2 * 5);
    expect(new Set(c.map((x) => x.id)).size).toBe(c.length);
    const strangle = c.find((x) => x.structure === 'strangle' && x.exit.legStopMultiple === 2 && x.exit.targetPct === null)!;
    expect(strangle.config.exits.premium).toMatchObject({ on: true, legStopOn: true, legStopPct: 100, scope: 'leg' });
    expect(strangle.rules.map((r) => [r.action, r.type, r.offsetPct])).toEqual([
      ['SELL', 'CE', 0.01],
      ['SELL', 'PE', -0.01],
    ]);
  });
  it('drops holding caps as long as the trade', () => {
    expect(exitVariants({ targetPcts: [], stopMultiples: [], legStopMultiples: [], maxHoldDays: [10] }, false)).toHaveLength(2);
    const c = buildCandidates(settings({ maxHoldDays: [10] }));
    expect(c.some((x) => x.exit.maxHoldDays === 10)).toBe(false);
  });
  it('builds yearly December cycles with wings for condors', () => {
    const c = buildCandidates(
      settings({ categories: { yearly: { on: true, otmPcts: [10], entryDays: [180], months: [12] }, monthly: { ...defaultSpace('monthly'), on: false }, weekly: { ...defaultSpace('weekly'), on: false } }, structures: ['condor'] }),
    );
    expect(c[0].config.expiryMonths).toEqual([12]);
    expect(c[0].config.expiryFilter).toBe('monthly');
    expect(c[0].rules.map((r) => r.offsetPct)).toEqual([0.1, 0.12, -0.1, -0.12]);
  });
  it('lists every structure', () => {
    expect(STRUCTURES.map((s) => s.id)).toEqual(['strangle', 'straddle', 'call', 'put', 'condor', 'putSpread', 'callSpread']);
  });
});

describe('strategy conditions', () => {
  it('describes the rules the strategy was tested with', () => {
    const c = buildCandidates(settings()).find((x) => x.structure === 'strangle' && x.exit.targetPct === 50 && x.exit.stopMultiple === 2)!;
    const text = strategyConditions(c, '₹')
      .flatMap((s) => [s.title, ...s.items])
      .join('\n');
    expect(text).toMatch(/Sell 1 lot CALL 1% above spot/);
    expect(text).toMatch(/Sell 1 lot PUT 1% below spot/);
    expect(text).toMatch(/50% of the entry credit/);
    expect(text).toMatch(/2× the credit/);
    expect(text).toMatch(/4 calendar days before/);
    expect(text).toMatch(/No adjustments/);
  });
  it('explains a per-leg stop as an adjustment', () => {
    const c = buildCandidates(settings()).find((x) => x.structure === 'strangle' && x.exit.legStopMultiple === 2 && x.exit.targetPct === null)!;
    const adj = strategyConditions(c, '₹').find((s) => s.title === 'Adjustment rules')!.items.join(' ');
    expect(adj).toMatch(/reaches 2× its entry premium, close that leg only/);
  });
});

const metrics = (m: Partial<Metrics>): Metrics => ({
  totalTrades: 20,
  wins: 15,
  losses: 5,
  winRatePct: 75,
  grossTotal: 0,
  costsTotal: 0,
  netTotal: 1000,
  avgWin: 0,
  avgLoss: 0,
  avgTrade: 0,
  maxProfit: 0,
  maxLoss: -100,
  maxDrawdown: -200,
  maxDrawdownPct: 0,
  profitFactor: 2,
  capitalRequired: 10_000,
  avgMargin: 0,
  roiPct: 10,
  annualisedPct: 10,
  avgHoldingDays: 5,
  maxConsecutiveLosses: 1,
  profitableYearsPct: 100,
  avgAdverse: 0,
  worstAdverse: 0,
  avgFavourable: 0,
  staleTrades: 0,
  eligible: 20,
  coveragePct: 100,
  firstDay: null,
  lastDay: null,
  ...m,
});

describe('ranking', () => {
  const cand = buildCandidates(settings())[0];
  const r = (m: Partial<Metrics>): Omit<StrategyResult, 'score'> => ({ candidate: cand, metrics: metrics(m), years: [], skipReasons: [] });
  it('weighs drawdown and consistency, not profit alone', () => {
    const steady = r({ netTotal: 1000, maxDrawdown: -100, profitFactor: 4, profitableYearsPct: 100 });
    const lumpy = r({ netTotal: 1200, maxDrawdown: -2000, profitFactor: 1.1, profitableYearsPct: 50, maxLoss: -2000 });
    const out = scoreAll([lumpy, steady], 5);
    expect(out[0]).toMatchObject({ metrics: steady.metrics });
  });
  it('caps a losing strategy and leaves thin samples unranked', () => {
    const out = scoreAll([r({ netTotal: -50, roiPct: 50, profitFactor: 9 }), r({ totalTrades: 2 })], 5);
    const loser = out.find((x) => x.metrics.netTotal < 0)!;
    expect(loser.score.total!).toBeLessThanOrEqual(40);
    expect(out.find((x) => x.metrics.totalTrades === 2)!.score.total).toBeNull();
  });
  it('counts the longest losing streak', () => {
    expect(maxConsecutiveLosses([10, -1, -2, 5, -1, -1, -1].map((n) => tradeOf([], n)))).toBe(3);
  });
  it('measures adverse moves inside trades and ROI on the required margin', () => {
    const t1 = tradeOf([fill('SELL', 'CE', 1050, 5)], 50, '2024-01-05', [
      { d: '2024-01-02', v: -30 },
      { d: '2024-01-05', v: 50 },
    ]);
    const m = strategyMetrics({ trades: [t1], skipped: [{ expiry: 'x', reason: 'y' }] } as never, [1000]);
    expect(m.worstAdverse).toBe(-30);
    expect(m.roiPct).toBe(5);
    expect(m.coveragePct).toBe(50);
  });
});

describe('cached provider', () => {
  it('fetches each contract once across candidates', async () => {
    const inner: HistoricalProvider = {
      id: 'csv',
      label: 'x',
      intervals: ['day'],
      expiries: vi.fn(async () => [EXP]),
      underlying: vi.fn(async () => DAYS.map((d) => bar(d, 1000))),
      contracts: vi.fn(async () => [contract('CE', 1000)]),
      bars: vi.fn(async (keys: string[]) => Object.fromEntries(keys.map((k) => [k, DAYS.map((d) => bar(d, 5))]))),
    };
    const p = cachedProvider(inner, 10);
    await p.bars(['CE1000'], '2024-01-03', EXP, 'day');
    const again = await p.bars(['CE1000'], '2024-01-01', EXP, 'day');
    await p.underlying('2024-01-02', '2024-01-04', 'day');
    await p.underlying('2024-01-01', EXP, 'day');
    await p.underlying('2024-01-02', '2024-01-03', 'day');
    expect(inner.bars).toHaveBeenCalledTimes(1);
    expect(again.CE1000).toHaveLength(5);
    expect(inner.underlying).toHaveBeenCalledTimes(2);
  });
});

describe('runDiscovery', () => {
  // Two weekly expiries; strikes every 10 points, every contract decays steadily.
  const exps = ['2024-01-05', '2024-01-12'];
  const days = ['2024-01-01', '2024-01-02', '2024-01-03', '2024-01-04', '2024-01-05', '2024-01-08', '2024-01-09', '2024-01-10', '2024-01-11', '2024-01-12'];
  const rows: string[] = ['date,expiry,type,strike,close,underlying'];
  for (const e of exps) {
    const life = days.filter((d) => d <= e && d > (e === exps[0] ? '2023-12-31' : '2024-01-05'));
    life.forEach((d, i) => {
      for (let k = 960; k <= 1040; k += 10) {
        rows.push(`${d},${e},CE,${k},${Math.max(0.5, 20 - i * 4)},1000`);
        rows.push(`${d},${e},PE,${k},${Math.max(0.5, 20 - i * 4)},1000`);
      }
    });
  }
  it('tests, ranks and keeps the best in full; folds identical exit variants', async () => {
    const run = await runDiscovery({ provider: csvProvider(parseOptionsCsv(rows.join('\n')), 'w.csv'), settings: settings({ maxHoldDays: [] }), today: '2024-06-01' });
    expect(run.tested).toBe(2 * 6 + 2 * 4);
    expect(run.results.length).toBeGreaterThan(0);
    expect(run.results[0].result).toBeDefined();
    expect(run.results[0].metrics.totalTrades).toBe(2);
    // Hold-to-expiry and the stop variants trade identically here (no stop is ever hit): folded together.
    expect(run.results.some((r) => r.equivalent?.length)).toBe(true);
    expect(run.coverage).toEqual([{ category: 'weekly', expiries: 2, from: exps[0], to: exps[1] }]);
    expect(run.premium.some((p) => p.type === 'CE')).toBe(true);
  });
});
