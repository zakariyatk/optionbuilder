import { describe, expect, it } from 'vitest';
import { bsPrice } from '../blackScholes';
import { contractBars, csvProvider, parseOptionsCsv } from './csv';
import { DaySurface } from './surface';
import { selectContract, simulateTrade, tradingDayOnOrBefore, type PlannedLeg } from './engine';
import { exportRows, toCsv, toXlsx } from './export';
import { baseExpiries, runBacktest, validateConfig } from './runner';
import { filterExpiries, isMonthlyExpiry, legRules } from './rules';
import { backtestStats, byPeriod, equityCurve } from './stats';
import type { BacktestConfig, Bar, HistContract, LegRule, Trade } from './types';

const bar = (d: string, c: number): Bar => ({ t: Date.parse(`${d}T00:00:00Z`) / 1000, d, o: c, h: c, l: c, c });
const series = (days: string[], closes: (number | null)[]) =>
  days.flatMap((d, i) => (closes[i] === null ? [] : [bar(d, closes[i] as number)]));

const DAYS = ['2024-01-01', '2024-01-02', '2024-01-03', '2024-01-04', '2024-01-05'];
const EXP = '2024-01-05';

const contract = (type: 'CE' | 'PE', strike: number): HistContract => ({ key: `${type}${strike}`, type, strike, expiry: EXP, lotSize: 10, name: `${strike} ${type}` });
const rule = (action: 'BUY' | 'SELL', type: 'CE' | 'PE', offsetPct = 0): LegRule => ({ action, type, lots: 1, lotSize: 10, offsetPct, offsetPts: 0, expiryIndex: 0 });
const leg = (action: 'BUY' | 'SELL', type: 'CE' | 'PE', strike: number, closes: (number | null)[]): PlannedLeg => ({
  rule: rule(action, type),
  contract: contract(type, strike),
  qty: 10,
  bars: series(DAYS, closes),
});

const config: BacktestConfig = {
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
const withExits = (patch: Partial<BacktestConfig['exits']>): BacktestConfig => ({ ...config, exits: { ...config.exits, ...patch } });

const run = (legs: PlannedLeg[], cfg = config, spot = [1000, 1010, 1020, 1030, 1050], timeExitDay: string | null = null) => {
  const out = simulateTrade({ baseExpiry: EXP, entryDay: DAYS[0], timeExitDay, legs, underlying: series(DAYS, spot), interval: 'day', config: cfg });
  if ('skip' in out) throw new Error(out.skip);
  return out.trade;
};

describe('simulateTrade', () => {
  it('holds a short straddle to expiry and settles at intrinsic value', () => {
    const t = run([leg('SELL', 'CE', 1000, [100, 90, 80, 70, 60]), leg('SELL', 'PE', 1000, [90, 80, 70, 50, 1])]);
    expect(t.exitReason).toBe('Expiry');
    // CE settles at 1050 − 1000 = 50, PE at 0 — not at their traded closes.
    expect(t.legs.map((l) => l.exitPrice)).toEqual([50, 0]);
    expect(t.legs.every((l) => l.settled)).toBe(true);
    expect(t.gross).toBe((100 - 50) * 10 + (90 - 0) * 10);
    expect(t.entryPremium).toBe(1900);
    expect(t.exitPremium).toBe(-500);
    expect(t.notes).toEqual([]);
  });

  it('stops out at the first close past the stop, at that close, ignoring later bars', () => {
    // Long call: day 3 marks −600 (stop 500), day 4 would have recovered.
    const t = run([leg('BUY', 'CE', 1000, [100, 80, 40, 200, 50])], withExits({ stop: { on: true, amount: 500 } }));
    expect(t.exitReason).toBe('Stop loss');
    expect(t.exitDay).toBe('2024-01-03');
    expect(t.legs[0].exitPrice).toBe(40);
    expect(t.gross).toBe(-600);
  });

  it('takes the target profit on the close that reaches it', () => {
    const t = run([leg('SELL', 'PE', 1000, [100, 60, 30, 10, 0])], withExits({ target: { on: true, amount: 600 } }));
    expect(t.exitReason).toBe('Target profit');
    expect(t.exitDay).toBe('2024-01-03');
    expect(t.gross).toBe(700);
  });

  it('skips a trade whose leg did not trade on the entry day', () => {
    const out = simulateTrade({
      baseExpiry: EXP,
      entryDay: DAYS[0],
      timeExitDay: null,
      legs: [leg('SELL', 'CE', 1000, [null, 90, 80, 70, 60])],
      underlying: series(DAYS, [1000, 1010, 1020, 1030, 1050]),
      interval: 'day',
      config,
    });
    expect(out).toEqual({ skip: expect.stringMatching(/did not trade on the entry day/) });
  });

  it('marks with the last traded price when a leg misses a bar, and says so', () => {
    const t = run([leg('BUY', 'CE', 1100, [20, null, 15, 10, 0])]);
    expect(t.notes.join()).toMatch(/last traded price/);
    expect(t.marks.find((m) => m.d === '2024-01-02')?.v).toBe(0);
  });

  it('closes only the triggered leg on a per-leg premium stop', () => {
    const t = run(
      [leg('SELL', 'CE', 1000, [100, 160, 200, 250, 300]), leg('SELL', 'PE', 1000, [100, 60, 40, 20, 5])],
      withExits({ premium: { ...config.exits.premium, on: true, legStopOn: true, legStopPct: 50, scope: 'leg' } }),
    );
    const [ce, pe] = t.legs;
    expect(ce.exitReason).toBe('Premium stop');
    expect(ce.exitPrice).toBe(160);
    expect(pe.exitReason).toBe('Expiry');
    expect(t.exitDay).toBe(EXP);
  });

  it('closes everything on a premium trigger when the scope is the whole strategy', () => {
    const t = run(
      [leg('SELL', 'CE', 1000, [100, 160, 200, 250, 300]), leg('SELL', 'PE', 1000, [100, 60, 40, 20, 5])],
      withExits({ premium: { ...config.exits.premium, on: true, legStopOn: true, legStopPct: 50, scope: 'all' } }),
    );
    expect(t.exitReason).toBe('Premium stop');
    expect(t.exitDay).toBe('2024-01-02');
    expect(t.legs.map((l) => l.exitPrice)).toEqual([160, 60]);
  });

  it('exits on the time-exit day', () => {
    const t = run([leg('SELL', 'CE', 1000, [100, 90, 80, 70, 60])], withExits({ time: { on: true, daysBefore: 2 } }), undefined, '2024-01-03');
    expect(t.exitReason).toBe('Time exit');
    expect(t.exitDay).toBe('2024-01-03');
    expect(t.gross).toBe(200);
  });

  it('charges brokerage, fees and slippage on traded fills but not on settlement', () => {
    const cfg = { ...config, costs: { perOrder: 20, perLot: 5, chargesPct: 0, slippagePct: 1 } };
    const t = run([leg('BUY', 'CE', 1000, [100, 90, 80, 70, 60])], cfg);
    // Entry: 20 + 5 + 1% × 100 × 10; settlement at intrinsic 50: no order, lot or slippage cost.
    expect(t.costs).toBeCloseTo(35);
    expect(t.net).toBeCloseTo(t.gross - 35);
  });
});

describe('strike and date selection', () => {
  const chain = [contract('CE', 1000), contract('CE', 1050), contract('CE', 1100), contract('PE', 950)];
  it('picks the strike at the same % distance from the historical spot', () => {
    expect(selectContract(chain, rule('SELL', 'CE', 0.05), 1000, 'pct')?.strike).toBe(1050);
    expect(selectContract(chain, rule('SELL', 'CE', 0.05), 1040, 'pct')?.strike).toBe(1100);
    expect(selectContract(chain, rule('SELL', 'PE', -0.05), 1000, 'pct')?.strike).toBe(950);
  });
  it('finds the last trading day on or before a date', () => {
    expect(tradingDayOnOrBefore(['2024-01-01', '2024-01-03'], '2024-01-02')).toBe('2024-01-01');
    expect(tradingDayOnOrBefore(['2024-01-03'], '2024-01-02')).toBeNull();
  });
  it('tells monthly from weekly expiries', () => {
    const all = ['2024-01-04', '2024-01-11', '2024-01-25', '2024-02-01', '2024-02-29'];
    expect(isMonthlyExpiry('2024-01-25', all)).toBe(true);
    expect(filterExpiries(all, 'monthly')).toEqual(['2024-01-25', '2024-02-29']);
    expect(baseExpiries(all, { startYear: 2024, endYear: 2024, expiryFilter: 'weekly', excluded: ['2024-01-11'] })).toEqual(['2024-01-04', '2024-02-01']);
  });
  it('turns legs into rules relative to spot and expiry order', () => {
    const r = legRules(
      [
        { id: 'a', action: 'SELL', type: 'CE', strike: 1100, premium: 5, lots: 2, lotSize: 75, expiry: '2024-01-25' },
        { id: 'b', action: 'BUY', type: 'CE', strike: 1100, premium: 9, lots: 2, lotSize: 75, expiry: '2024-02-29' },
      ],
      1000,
      ['2024-01-18', '2024-01-25', '2024-02-01', '2024-02-29'],
    );
    if ('error' in r) throw new Error(r.error);
    expect(r.baseExpiry).toBe('2024-01-25');
    expect(r.rules.map((x) => [x.offsetPct, x.expiryIndex])).toEqual([
      [0.1, 0],
      [0.1, 2],
    ]);
  });
  it('rejects settings where the time exit comes before entry', () => {
    expect(validateConfig(withExits({ time: { on: true, daysBefore: 5 } }))).toHaveLength(1);
    expect(validateConfig(config)).toEqual([]);
  });
});

const trade = (entryDay: string, exitDay: string, marks: [string, number][]): Trade => ({
  id: exitDay,
  baseExpiry: exitDay,
  entryAt: 0,
  entryDay,
  exitAt: 0,
  exitDay,
  spotAtEntry: 0,
  spotAtExit: 0,
  legs: [],
  entryPremium: 0,
  exitPremium: 0,
  exitReason: 'Expiry',
  gross: marks[marks.length - 1][1],
  costs: 0,
  net: marks[marks.length - 1][1],
  returnPct: 0,
  holdingDays: 3,
  notes: [],
  marks: marks.map(([d, v]) => ({ d, v })),
});

describe('stats', () => {
  const trades = [trade('2024-01-01', '2024-01-03', [['2024-01-02', 100], ['2024-01-03', 300]]), trade('2024-02-01', '2024-02-03', [['2024-02-02', -500], ['2024-02-03', -200]])];
  it('sums trades and measures drawdown from the daily equity curve', () => {
    const s = backtestStats(trades, 10_000);
    expect(s.totalNet).toBe(100);
    expect(s.wins).toBe(1);
    expect(s.losses).toBe(1);
    expect(s.winRatePct).toBe(50);
    expect(s.maxProfit).toBe(300);
    expect(s.maxLoss).toBe(-200);
    // Peak 300 on 3 Jan, trough −200 on 2 Feb.
    expect(s.maxDrawdown).toBe(-500);
    expect(equityCurve(trades, 10_000).map((p) => p.equity)).toEqual([100, 300, -200, 100]);
  });
  it('groups by month with empty months filled', () => {
    const t3 = trade('2024-04-01', '2024-04-02', [['2024-04-02', 50]]);
    expect(byPeriod([...trades, t3], 'month', 10_000).map((r) => [r.key, r.net])).toEqual([
      ['2024-01', 300],
      ['2024-02', -200],
      ['2024-03', 0],
      ['2024-04', 50],
    ]);
  });
});

describe('CSV import and the full run', () => {
  const csv = [
    'date,expiry,type,strike,close,underlying',
    ...DAYS.flatMap((d, i) => [
      `${d},${EXP},CE,1000,${[100, 90, 80, 70, 60][i]},${[1000, 1010, 1020, 1030, 1050][i]}`,
      `${d},${EXP},PE,1000,${[90, 80, 70, 50, 1][i]},${[1000, 1010, 1020, 1030, 1050][i]}`,
      `${d},${EXP},CE,1050,${[40, 40, 40, 40, 20][i]},${[1000, 1010, 1020, 1030, 1050][i]}`,
    ]),
    'garbage,row',
  ].join('\n');

  it('parses rows into contracts and an underlying series', () => {
    const data = parseOptionsCsv(csv);
    expect(data.rows).toBe(15);
    expect(data.rejected).toBe(1);
    expect(data.underlying).toHaveLength(5);
    expect(data.contracts.get(EXP)).toHaveLength(3);
  });

  it('runs a straddle end to end on imported data', async () => {
    const provider = csvProvider(parseOptionsCsv(csv), 'test.csv');
    const res = await runBacktest({
      provider,
      rules: [rule('SELL', 'CE'), rule('SELL', 'PE')],
      config: { ...config, entryDaysBefore: 4 },
      symbol: 'X',
      strategyName: 'Short Straddle',
      today: '2024-06-01',
    });
    expect(res.skipped).toEqual([]);
    expect(res.trades).toHaveLength(1);
    expect(res.trades[0].legs.map((l) => l.strike)).toEqual([1000, 1000]);
    // Lot size isn't in the CSV, so the builder's (10) is used.
    expect(res.trades[0].gross).toBe(1400);
    const out = toCsv(['a'], exportRows(res).map((r) => [r[10]]));
    expect(out).toBe('a\r\n1400\r\n');
  });

  it('writes an xlsx (zip) workbook', () => {
    const bytes = toXlsx('Trades', ['a', 'b'], [[1, 'x']]);
    expect([...bytes.slice(0, 4)]).toEqual([0x50, 0x4b, 0x03, 0x04]);
  });

  it('reads a bid/ask mid column as quotes and labels them', () => {
    const data = parseOptionsCsv('date,expiry,type,strike,mid,bid,ask,underlying\n2024-01-01,2024-01-05,C,1000,10.5,10,11,1000\n');
    expect(data.priceKind).toBe('mid');
    expect(data.bars.get('2024-01-05|CE|1000')?.[0].c).toBe(10.5);
    expect(csvProvider(data, 'q.csv').priceNote).toMatch(/mid/);
  });

  it('picks the nearest strike that had a price on the entry day', async () => {
    // 1000 CE is nearest to spot but has no quote on entry day; 1050 does.
    const sparse = [
      'date,expiry,type,strike,close,underlying',
      `${DAYS[1]},${EXP},CE,1000,50,1000`,
      ...DAYS.map((d, i) => `${d},${EXP},CE,1050,${[30, 25, 20, 10, 0][i]},1000`),
    ].join('\n');
    const res = await runBacktest({
      provider: csvProvider(parseOptionsCsv(sparse), 's.csv'),
      rules: [rule('SELL', 'CE')],
      config,
      symbol: 'X',
      strategyName: 'Short call',
      today: '2024-06-01',
    });
    expect(res.trades[0].legs[0].strike).toBe(1050);
  });

  it('values an unquoted day from that day\'s chain, so a sparse quote record still shows risk', async () => {
    // A rolling strike grid: the held 900 put is quoted only on entry day; other strikes every day.
    // Spot falls and volatility jumps from 20% to 60% on day 3 — the put's value must follow.
    const expiry = '2024-01-31';
    const spots = [1000, 1005, 920, 930, 940];
    const vols = [0.2, 0.19, 0.6, 0.5, 0.45];
    const lines = ['date,expiry,type,strike,mid,underlying'];
    DAYS.forEach((d, i) => {
      const years = (Date.parse(expiry) - Date.parse(d)) / 864e5 / 365;
      for (const k of [800, 850, 875, 925, 950, 1000, 1050, 1100]) {
        for (const type of ['CE', 'PE'] as const) lines.push(`${d},${expiry},${type},${k},${bsPrice(type, spots[i], k, years, vols[i], 0, 0).toFixed(4)},${spots[i]}`);
      }
      if (i === 0) for (const type of ['CE', 'PE'] as const) lines.push(`${d},${expiry},${type},900,${bsPrice(type, spots[0], 900, years, vols[0], 0, 0).toFixed(4)},${spots[0]}`);
    });
    const data = parseOptionsCsv(lines.join('\n'));
    const bars = contractBars(data, `${expiry}|PE|900`, DAYS[0], expiry);
    expect(bars).toHaveLength(5);
    expect(bars[0].est).toBeUndefined();
    const crashYears = (Date.parse(expiry) - Date.parse(DAYS[2])) / 864e5 / 365;
    const truth = bsPrice('PE', 920, 900, crashYears, 0.6, 0, 0);
    expect(bars[2].est).toBe(true);
    expect(Math.abs(bars[2].c / truth - 1)).toBeLessThan(0.03);

    // Short the 900 put with a 2× credit stop: it must stop out on the crash day, not ride to expiry.
    const res = await runBacktest({
      provider: csvProvider(data, 'grid.csv'),
      rules: [{ ...rule('SELL', 'PE', -0.1) }],
      config: { ...withExits({ stop: { on: true, amount: 2, mode: 'creditMultiple' } }), entryDaysBefore: 30 },
      symbol: 'X',
      strategyName: 'Short put',
      today: '2024-06-01',
    });
    const t = res.trades[0];
    expect(t.legs[0].strike).toBe(900);
    expect(t.exitReason).toBe('Stop loss');
    expect(t.exitDay).toBe(DAYS[2]);
    expect(t.notes.some((n) => /estimated from that day/.test(n))).toBe(true);
  });

  it('reads a missing expiry between two quoted ones from the day\'s surface', () => {
    const spot = 500;
    const day = '2024-01-02';
    const chain = new Map<string, { type: 'CE' | 'PE'; strike: number; price: number }[]>();
    for (const [e, years] of [['2024-01-16', 14 / 365], ['2024-02-15', 44 / 365]] as const) {
      chain.set(
        e,
        [420, 450, 480, 500, 520, 550, 580].flatMap((k) => (['CE', 'PE'] as const).map((type) => ({ type, strike: k, price: bsPrice(type, spot, k, years, 0.2, 0, 0) }))),
      );
    }
    const v = new DaySurface(day, spot, chain).value('PE', 465, '2024-01-31');
    const truth = bsPrice('PE', spot, 465, 29 / 365, 0.2, 0, 0);
    expect(v).not.toBeNull();
    expect(Math.abs(v! - truth)).toBeLessThan(0.02);
  });
});
