import { bsPrice } from '../src/domain/blackScholes';

/**
 * Synthetic history for the backtester in `npm run dev:mock`: a seeded random
 * walk for the underlying, weekly Thursday expiries, and option closes priced
 * from it. It exists only so the backtest UI can be developed offline; the
 * responses carry source: 'demo' and the app labels every result as demo data.
 * The real backend serves traded prices of expired contracts from Upstox.
 */

const IST = 19800;
const START = Date.UTC(2022, 0, 3) / 1000;
const BASE: Record<string, number> = { NIFTY: 17_500, BANKNIFTY: 37_000, FINNIFTY: 17_800, MIDCPNIFTY: 7_800 };
const STEP: Record<string, number> = { NIFTY: 50, BANKNIFTY: 100, FINNIFTY: 50, MIDCPNIFTY: 25 };

function rng(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const gauss = (r: () => number) => Math.sqrt(-2 * Math.log(r() || 1e-9)) * Math.cos(2 * Math.PI * r());
const dayOf = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);
const hash = (s: string) => [...s].reduce((a, c) => (a * 31 + c.charCodeAt(0)) | 0, 7);

interface Path {
  days: string[];
  close: Map<string, number>;
  vol: Map<string, number>;
}
const paths = new Map<string, Path>();

function path(symbol: string): Path {
  let p = paths.get(symbol);
  if (p) return p;
  const r = rng(hash(symbol));
  const days: string[] = [];
  const close = new Map<string, number>();
  const vol = new Map<string, number>();
  let s = BASE[symbol] ?? 1000;
  let v = 0.14;
  const end = Date.now() / 1000 - 86400;
  for (let t = START; t < end; t += 86400) {
    const wd = new Date(t * 1000).getUTCDay();
    if (wd === 0 || wd === 6) continue;
    v = Math.min(0.32, Math.max(0.09, v + gauss(r) * 0.006 + (0.14 - v) * 0.05));
    s *= Math.exp(0.0003 + (v / Math.sqrt(252)) * gauss(r));
    const d = dayOf(t);
    days.push(d);
    close.set(d, Math.round(s * 100) / 100);
    vol.set(d, v);
  }
  p = { days, close, vol };
  paths.set(symbol, p);
  return p;
}

function expiries(symbol: string): string[] {
  return path(symbol).days.filter((d) => new Date(`${d}T00:00:00Z`).getUTCDay() === 4);
}

const lotSize = (symbol: string, expiry: string) =>
  symbol !== 'NIFTY' ? 30 : expiry < '2024-04-26' ? 50 : expiry < '2024-11-20' ? 25 : expiry < '2025-12-30' ? 75 : 65;

function contracts(symbol: string, expiry: string) {
  const p = path(symbol);
  const step = STEP[symbol] ?? 10;
  // Monthly expiries list strikes from a year back, like long-dated index options, so yearly cycles can be tested.
  const monthly = expiry === expiries(symbol).filter((e) => e.slice(0, 7) === expiry.slice(0, 7)).pop();
  const window = p.days.filter((d) => d <= expiry).slice(monthly ? -270 : -70);
  const closes = window.map((d) => p.close.get(d)!);
  const lo = Math.floor((Math.min(...closes) * 0.9) / step) * step;
  const hi = Math.ceil((Math.max(...closes) * 1.1) / step) * step;
  const out = [];
  for (let k = lo; k <= hi; k += step) {
    for (const type of ['CE', 'PE'] as const) {
      out.push({ key: `NSE_FO|${type}${k}|${expiry}`, type, strike: k, expiry, lotSize: lotSize(symbol, expiry), name: `${symbol} ${expiry} ${k} ${type}` });
    }
  }
  if (monthly) {
    out.push({ key: `NSE_FO|FUT|${expiry}`, type: 'FUT' as const, strike: 0, expiry, lotSize: lotSize(symbol, expiry), name: `${symbol} ${expiry} FUT` });
  }
  return out;
}

/** Intraday spot for a 30-minute bar k (0–12) of a day: a bridge from the previous close to this close. */
function spotAt(p: Path, d: string, k: number, symbol: string): number {
  const i = p.days.indexOf(d);
  const prev = i > 0 ? p.close.get(p.days[i - 1])! : p.close.get(d)!;
  const c = p.close.get(d)!;
  const r = rng(hash(`${symbol}${d}${k}`));
  const f = (k + 1) / 13;
  return Math.round((prev + (c - prev) * f + (k === 12 ? 0 : gauss(r) * c * 0.0015)) * 100) / 100;
}

function stamps(d: string, interval: string): { t: number; k: number }[] {
  const midnight = Date.parse(`${d}T00:00:00Z`) / 1000 - IST;
  if (interval !== '30minute') return [{ t: midnight, k: 12 }];
  return Array.from({ length: 13 }, (_, k) => ({ t: midnight + 9 * 3600 + 15 * 60 + k * 1800, k }));
}

function underlying(symbol: string, from: string, to: string, interval: string) {
  const p = path(symbol);
  return p.days
    .filter((d) => d >= from && d <= to)
    .flatMap((d) =>
      stamps(d, interval).map(({ t, k }) => {
        const c = interval === '30minute' ? spotAt(p, d, k, symbol) : p.close.get(d)!;
        return [t, c, c, c, c, d];
      }),
    );
}

function candles(symbol: string, key: string, from: string, to: string, interval: string) {
  const [, spec, expiry] = key.split('|');
  const p = path(symbol);
  const r = rng(hash(key));
  const out: (number | string)[][] = [];
  for (const d of p.days) {
    if (d < from || d > to || d > expiry) continue;
    for (const { t, k } of stamps(d, interval)) {
      const s = interval === '30minute' ? spotAt(p, d, k, symbol) : p.close.get(d)!;
      let c: number;
      if (spec === 'FUT') c = s;
      else {
        const type = spec.slice(0, 2) as 'CE' | 'PE';
        const strike = Number(spec.slice(2));
        const years = Math.max(0, (Date.parse(`${expiry}T10:00:00Z`) - (t + (interval === '30minute' ? 1800 : 15.5 * 3600)) * 1000) / (365 * 86400_000));
        const skew = 1 + Math.abs(strike / s - 1) * 2;
        c = Math.round(bsPrice(type, s, strike, years, p.vol.get(d)! * skew) * 20) / 20;
        // Far out-of-the-money contracts don't trade every bar.
        if (c < 2 && r() < 0.3) continue;
      }
      out.push([t, c, c, c, c, d]);
    }
  }
  return out;
}

/** Answers /backtest/* routes; returns undefined for anything else. */
export function backtestMock(route: string, q: URLSearchParams): unknown {
  const symbol = (q.get('symbol') ?? 'NIFTY').toUpperCase();
  const interval = q.get('interval') ?? 'day';
  const from = q.get('from') ?? '2000-01-01';
  const to = q.get('to') ?? '2100-01-01';
  switch (route) {
    case '/backtest/expiries':
      return { source: 'demo', expiries: expiries(symbol) };
    case '/backtest/contracts':
      return { contracts: contracts(symbol, q.get('expiry') ?? '') };
    case '/backtest/underlying':
      return { bars: underlying(symbol, from, to, interval) };
    case '/backtest/candles':
      return { bars: Object.fromEntries((q.get('keys') ?? '').split(',').filter(Boolean).map((k) => [k, candles(symbol, k, from, to, interval)])) };
  }
  return undefined;
}
