import { api, ApiError, type BacktestRow } from '../../api/client';
import type { Bar, HistoricalProvider } from '../../domain/backtest/types';

const toBar = ([t, o, h, l, c, d]: BacktestRow): Bar => ({ t, d, o, h, l, c });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Retries Upstox's rate limit (429) with backoff; anything else fails at once. */
async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 429) || attempt >= 4) throw e;
      await sleep(1500 * 2 ** attempt);
    }
  }
}

/**
 * Expired NSE contracts and their traded candles from Upstox (through the
 * backend, which caches them). In mock mode the backend answers with clearly
 * labelled synthetic demo data instead.
 */
export function upstoxProvider(symbol: string): HistoricalProvider {
  const provider: HistoricalProvider = {
    id: 'upstox',
    label: 'Upstox expired contracts (NSE traded prices)',
    intervals: ['day', '30minute'],
    expiries: async (from, to) => {
      const r = await withRetry(() => api.backtestExpiries(symbol));
      if (r.source === 'demo') {
        provider.id = 'demo';
        provider.label = 'Demo data — synthetic prices from the offline mock, not market history';
      }
      return r.expiries.filter((d) => d >= from && d <= to);
    },
    underlying: async (from, to, interval) => (await withRetry(() => api.backtestUnderlying(symbol, from, to, interval))).bars.map(toBar),
    contracts: async (expiry) => (await withRetry(() => api.backtestContracts(symbol, expiry))).contracts,
    bars: async (keys, from, to, interval) => {
      const out: Record<string, Bar[]> = {};
      for (let i = 0; i < keys.length; i += 8) {
        const chunk = keys.slice(i, i + 8);
        const r = await withRetry(() => api.backtestCandles(symbol, chunk, from, to, interval));
        for (const k of chunk) out[k] = (r.bars[k] ?? []).map(toBar);
      }
      return out;
    },
  };
  return provider;
}
