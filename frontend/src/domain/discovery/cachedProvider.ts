import { addDays } from '../backtest/rules';
import type { Bar, BarInterval, Day, HistContract, HistoricalProvider } from '../backtest/types';

function sliceDays(bars: Bar[], from: Day, to: Day): Bar[] {
  let lo = 0;
  let hi = bars.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (bars[m].d < from) lo = m + 1;
    else hi = m;
  }
  const start = lo;
  hi = bars.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (bars[m].d <= to) lo = m + 1;
    else hi = m;
  }
  return bars.slice(start, lo);
}

/**
 * Wraps a provider so a discovery run, which backtests hundreds of strategies
 * on the same expiries, fetches each piece of data once. Contract bars are
 * fetched from `lookbackDays` before the requested end, the earliest any
 * candidate can enter, so later candidates on that contract are served from
 * memory. Prices are passed through untouched.
 */
export function cachedProvider(p: HistoricalProvider, lookbackDays: number): HistoricalProvider {
  const expiries = new Map<string, Promise<Day[]>>();
  const contracts = new Map<Day, Promise<HistContract[]>>();
  const quoted = new Map<string, Promise<Set<string>>>();
  const bars = new Map<string, { from: Day; to: Day; bars: Bar[] }>();
  const under = new Map<BarInterval, { from: Day; to: Day; bars: Bar[] }>();

  const wrapped: HistoricalProvider = {
    get id() {
      return p.id;
    },
    get label() {
      return p.label;
    },
    intervals: p.intervals,
    priceNote: p.priceNote,
    expiries: (from, to) => {
      const k = `${from}|${to}`;
      let v = expiries.get(k);
      if (!v) {
        v = p.expiries(from, to);
        expiries.set(k, v);
      }
      return v;
    },
    underlying: async (from, to, interval) => {
      const c = under.get(interval);
      if (c && c.from <= from && c.to >= to) return sliceDays(c.bars, from, to);
      const f = c && c.from < from ? c.from : from;
      const t = c && c.to > to ? c.to : to;
      const got = await p.underlying(f, t, interval);
      under.set(interval, { from: f, to: t, bars: got });
      return sliceDays(got, from, to);
    },
    contracts: (expiry) => {
      let v = contracts.get(expiry);
      if (!v) {
        v = p.contracts(expiry);
        contracts.set(expiry, v);
      }
      return v;
    },
    bars: async (keys, from, to, interval) => {
      const out: Record<string, Bar[]> = {};
      const missing: string[] = [];
      for (const k of keys) {
        const c = bars.get(`${interval}|${k}`);
        if (c && c.from <= from && c.to >= to) out[k] = sliceDays(c.bars, from, to);
        else missing.push(k);
      }
      if (missing.length) {
        const wide = addDays(to, -lookbackDays);
        const f = wide < from ? wide : from;
        const got = await p.bars(missing, f, to, interval);
        for (const k of missing) {
          const b = got[k] ?? [];
          bars.set(`${interval}|${k}`, { from: f, to, bars: b });
          out[k] = sliceDays(b, from, to);
        }
      }
      return out;
    },
  };
  if (p.quotedOn) {
    const q = p.quotedOn.bind(p);
    wrapped.quotedOn = (expiry, day) => {
      const k = `${expiry}|${day}`;
      let v = quoted.get(k);
      if (!v) {
        v = q(expiry, day);
        quoted.set(k, v);
      }
      return v;
    };
  }
  return wrapped;
}
