import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import type { Plugin } from 'vite';
import { backtestMock } from './backtestMock';
import { indiaSearch } from './indiaSearch';

/**
 * Offline backend for `npm run dev:mock`.
 *
 * Serves market data recorded from the real PHP backend so the whole UI can be
 * developed and demoed without PHP, an Upstox login or market hours. Responses
 * mirror the PHP routes in ../api/index.php one-for-one.
 */

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(join(here, 'fixtures', `${name}.json`), 'utf8'));

const SYMBOLS = {
  indices: [
    { symbol: 'NIFTY', label: 'NIFTY 50', lotSize: 65 },
    { symbol: 'BANKNIFTY', label: 'NIFTY BANK', lotSize: 30 },
    { symbol: 'FINNIFTY', label: 'NIFTY FIN SERVICE', lotSize: 60 },
    { symbol: 'MIDCPNIFTY', label: 'NIFTY MIDCAP SELECT', lotSize: 120 },
  ],
  all: [] as unknown[],
};
SYMBOLS.all = [
  ...SYMBOLS.indices,
  { symbol: 'RELIANCE', label: 'Reliance Industries', lotSize: 500 },
  { symbol: 'TCS', label: 'Tata Consultancy Services', lotSize: 175 },
  { symbol: 'HDFCBANK', label: 'HDFC Bank', lotSize: 550 },
  { symbol: 'INFY', label: 'Infosys', lotSize: 400 },
];

/**
 * The recorded chain's expiries are long past, which would zero every Greek
 * and the target-date curve. Shift them so the nearest is a week out, keeping
 * the spacing between expiries intact.
 */
function freshChain(): unknown {
  const chain = fixture('chain') as { expiryDates: string[]; expiry: string };
  const day = 86_400_000;
  const first = Date.parse(`${chain.expiryDates[0]}T00:00:00Z`);
  const shift = Math.round((Date.now() + 7 * day - first) / day) * day;
  const move = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) + shift).toISOString().slice(0, 10);
  return { ...chain, expiryDates: chain.expiryDates.map(move), expiry: move(chain.expiry), timestamp: new Date().toISOString() };
}

interface MockSide {
  instrumentKey: string;
  ltp: number;
}
interface MockRow {
  strike: number;
  call: MockSide | null;
  put: MockSide | null;
}

/** Recorded LTP per instrument key, nudged a little on every call so live views visibly tick. */
function mockQuotes(keys: string[]): Record<string, number> {
  const rows = (fixture('chain') as { rows: MockRow[] }).rows;
  const ltp = new Map<string, number>();
  for (const r of rows) for (const s of [r.call, r.put]) if (s) ltp.set(s.instrumentKey, s.ltp);
  const out: Record<string, number> = {};
  for (const k of keys) {
    const base = ltp.get(k);
    if (base !== undefined) out[k] = Math.max(0.05, Math.round(base * (1 + (Math.random() - 0.5) * 0.06) * 20) / 20);
  }
  return out;
}

const TF_SECONDS: Record<string, number> = { '1m': 60, '3m': 180, '5m': 300, '15m': 900, '30m': 1800, '1h': 3600, '4h': 14400, '1D': 86400, '1W': 604800, '1M': 2592000 };

/** A deterministic random walk ending near `last`, in NSE session hours for intraday timeframes. */
function mockCandles(symbol: string, tf: string, last: number, hasVolume: boolean): number[][] {
  const step = TF_SECONDS[tf] ?? 900;
  const intraday = step < 86400;
  let seed = [...`${symbol}${tf}`].reduce((a, c) => a * 31 + c.charCodeAt(0), 7) >>> 0;
  const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  const times: number[] = [];
  let t = Math.floor(Date.now() / 1000 / step) * step;
  while (times.length < 400) {
    const ist = new Date((t + 19800) * 1000);
    const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
    const weekday = ist.getUTCDay() >= 1 && ist.getUTCDay() <= 5;
    if (!intraday ? weekday || step > 86400 : weekday && mins >= 555 && mins < 930) times.unshift(t);
    t -= step;
  }
  const vol = Math.min(0.02, 0.0015 * Math.sqrt(step / 300));
  const closes: number[] = [last];
  for (let i = 1; i < times.length; i++) closes.unshift(closes[0] * (1 - (rand() - 0.5) * 2 * vol));
  return times.map((time, i) => {
    const close = closes[i];
    const open = i ? closes[i - 1] : close;
    const high = Math.max(open, close) * (1 + rand() * vol * 0.6);
    const low = Math.min(open, close) * (1 - rand() * vol * 0.6);
    const r2 = (v: number) => Math.round(v * 100) / 100;
    // Volume peaks at the open and close, as NSE sessions do. Indices have none on Upstox; the mock gives them some so the volume pane isn't empty.
    const ist = new Date((time + 19800) * 1000);
    const dayPos = intraday ? (ist.getUTCHours() * 60 + ist.getUTCMinutes() - 555) / 375 : 0.5;
    const shape = 1 + 1.6 * (Math.abs(dayPos - 0.5) * 2) ** 2;
    const base = hasVolume ? 120_000 : 2_400_000;
    return [time, r2(open), r2(high), r2(low), r2(close), Math.round(base * shape * (0.5 + rand()))];
  });
}

const readBody = (req: NodeJS.ReadableStream): Promise<Record<string, unknown>> =>
  new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      try {
        resolve(JSON.parse(raw || '{}'));
      } catch {
        resolve({});
      }
    });
  });

// ---------------------------------------------------------- portfolio mocks

/** Where each synthetic history ends, its yearly drift and volatility, and currency. */
const HISTORY_SPEC: Record<string, { end: number; mu: number; vol: number; currency?: string }> = {
  NIFTY: { end: 24175.65, mu: 0.11, vol: 0.13 },
  BANKNIFTY: { end: 51234.5, mu: 0.1, vol: 0.17 },
  SENSEX: { end: 79540, mu: 0.11, vol: 0.13 },
  SP500: { end: 6710, mu: 0.13, vol: 0.16, currency: 'USD' },
  QQQ: { end: 598, mu: 0.18, vol: 0.22, currency: 'USD' },
  DOW: { end: 46300, mu: 0.09, vol: 0.15, currency: 'USD' },
  GOLD: { end: 3980, mu: 0.14, vol: 0.15, currency: 'USD' },
  USDINR: { end: 88.7, mu: 0.03, vol: 0.04 },
  HDFCBANK: { end: 1650.25, mu: 0.08, vol: 0.2 },
  INFY: { end: 1520.6, mu: 0.1, vol: 0.24 },
  RELIANCE: { end: 1172.3, mu: 0.07, vol: 0.22 },
  ICICIBANK: { end: 1402.3, mu: 0.2, vol: 0.22 },
  TATAMOTORS: { end: 688.4, mu: 0.12, vol: 0.34 },
  TCS: { end: 3410.8, mu: 0.06, vol: 0.2 },
  'US:AAPL': { end: 342, mu: 0.2, vol: 0.27, currency: 'USD' },
  'US:MSFT': { end: 520, mu: 0.18, vol: 0.24, currency: 'USD' },
  'US:NVDA': { end: 185, mu: 0.45, vol: 0.5, currency: 'USD' },
  'US:VOO': { end: 615, mu: 0.13, vol: 0.16, currency: 'USD' },
};

/** What the mock /api/search knows about. */
const US_LISTINGS = [
  { symbol: 'US:AAPL', ticker: 'AAPL', name: 'Apple Inc.', exchange: 'NASDAQ', type: 'EQUITY' },
  { symbol: 'US:MSFT', ticker: 'MSFT', name: 'Microsoft Corporation', exchange: 'NASDAQ', type: 'EQUITY' },
  { symbol: 'US:NVDA', ticker: 'NVDA', name: 'NVIDIA Corporation', exchange: 'NASDAQ', type: 'EQUITY' },
  { symbol: 'US:VOO', ticker: 'VOO', name: 'Vanguard S&P 500 ETF', exchange: 'NYSE Arca', type: 'ETF' },
  { symbol: 'US:SPY', ticker: 'SPY', name: 'SPDR S&P 500 ETF Trust', exchange: 'NYSE Arca', type: 'ETF' },
  { symbol: 'US:QQQ', ticker: 'QQQ', name: 'Invesco QQQ Trust', exchange: 'NASDAQ', type: 'ETF' },
  { symbol: 'US:TSLA', ticker: 'TSLA', name: 'Tesla, Inc.', exchange: 'NASDAQ', type: 'EQUITY' },
];

/** Mock US prices — shared by /spot, /watch and the US option chain. */
const US_PRICES: Record<string, { price: number; prev: number; q: number }> = {
  'US:SPY': { price: 683.4, prev: 685.1, q: 0.011 },
  'US:QQQ': { price: 618.2, prev: 615.9, q: 0.005 },
  'US:AAPL': { price: 342, prev: 339.6, q: 0.004 },
  'US:MSFT': { price: 520, prev: 523.8, q: 0.007 },
  'US:NVDA': { price: 185, prev: 181.2, q: 0.0002 },
  'US:TSLA': { price: 446.3, prev: 452.1, q: 0 },
  'US:VOO': { price: 615, prev: 617.2, q: 0.012 },
};

function usStrikeStep(price: number): number {
  return price < 25 ? 0.5 : price < 100 ? 1 : price < 250 ? 2.5 : 5;
}

/**
 * A synthetic Yahoo-shaped chain: weekly Fridays plus third-Friday monthlies,
 * Black-Scholes premiums off a volatility smile, bid / ask around them.
 * MOCK_US_CHAIN_FAIL=1 makes it fail, to exercise the builder's model fallback.
 * MOCK_US_MARKET_CLOSED=1 mimics Yahoo outside US hours: zero bid / ask, IVs near 0%.
 */
function mockUsChain(symbol: string, expiry: string | null): unknown {
  const info = US_PRICES[symbol] ?? { price: 100, prev: 100, q: 0 };
  const closed = process.env.MOCK_US_MARKET_CLOSED === '1';
  const day = 86_400_000;
  const fridays: string[] = [];
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() + ((5 - d.getUTCDay() + 7) % 7 || 7));
  for (let i = 0; i < 8; i++) fridays.push(new Date(d.getTime() + i * 7 * day).toISOString().slice(0, 10));
  for (let m = 2; m < 8; m++) {
    const first = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + m, 1));
    const third = new Date(first.getTime() + (((5 - first.getUTCDay() + 7) % 7) + 14) * day);
    fridays.push(third.toISOString().slice(0, 10));
  }
  const expiries = Array.from(new Set(fridays)).sort();
  const target = expiry && expiries.includes(expiry) ? expiry : expiries[0];
  const years = Math.max((Date.parse(`${target}T20:00:00Z`) - Date.now()) / (365 * day), 1 / 365);
  const S = info.price;
  const r = 0.0405;
  const step = usStrikeStep(S);
  const atm = Math.round(S / step) * step;
  const N = (x: number) => 0.5 * (1 + Math.tanh(0.7978845608 * (x + 0.044715 * x ** 3)));
  const price = (call: boolean, K: number, v: number) => {
    const d1 = (Math.log(S / K) + (r - info.q + (v * v) / 2) * years) / (v * Math.sqrt(years));
    const d2 = d1 - v * Math.sqrt(years);
    return call
      ? S * Math.exp(-info.q * years) * N(d1) - K * Math.exp(-r * years) * N(d2)
      : K * Math.exp(-r * years) * N(-d2) - S * Math.exp(-info.q * years) * N(-d1);
  };
  const rows = Array.from({ length: 41 }, (_, i) => {
    const K = Math.round((atm + (i - 20) * step) * 100) / 100;
    const m = Math.log(K / S);
    const v = 0.22 + 0.6 * m * m - 0.12 * m;
    const side = (call: boolean) => {
      const mid = Math.max(price(call, K, v), 0.01);
      const spread = Math.max(0.01, mid * 0.03);
      const rand = seededRandom(`${symbol}${target}${K}${call}`);
      return {
        instrumentKey: null,
        ltp: Math.round(mid * (1 + (rand() - 0.5) * 0.02) * 100) / 100,
        change: Math.round((rand() - 0.5) * mid * 20) / 100,
        oi: Math.round(rand() * 40000 * Math.exp(-Math.abs(i - 20) / 8)),
        oiChange: 0,
        volume: Math.round(rand() * 9000 * Math.exp(-Math.abs(i - 20) / 6)),
        iv: closed ? Math.round(rand() * 300) / 100 : Math.round(v * 10000) / 100,
        delta: null,
        theta: null,
        bid: closed ? 0 : Math.round((mid - spread / 2) * 100) / 100,
        ask: closed ? 0 : Math.round((mid + spread / 2) * 100) / 100,
      };
    };
    return { strike: K, call: side(true), put: side(false) };
  });
  return { source: 'yahoo', symbol, lotSize: 100, underlyingValue: S, timestamp: new Date().toISOString(), expiryDates: expiries, expiry: target, rows, dividendYield: info.q };
}

function seededRandom(seed: string) {
  let h = 2166136261;
  for (const c of seed) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  let s = h >>> 0 || 1;
  return () => ((s = Math.imul(s, 1103515245) + 12345) >>> 0) / 4294967296;
}

/** Six years of weekday closes, deterministic per symbol, ending at its current mock price. */
function mockHistory(key: string): { currency: string; points: [number, number][] } | null {
  const spec = HISTORY_SPEC[key];
  if (!spec) return null;
  const rand = seededRandom(key);
  const days: number[] = [];
  const end = new Date();
  end.setUTCHours(10, 0, 0, 0);
  for (let d = new Date(end.getTime() - 6 * 365 * 864e5); d < end; d = new Date(d.getTime() + 864e5)) {
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) days.push(d.getTime() / 1000);
  }
  let x = 1;
  const raw = days.map(() => {
    const z = (rand() + rand() + rand() + rand() - 2) * 1.7;
    x *= 1 + spec.mu / 252 + (spec.vol / Math.sqrt(252)) * z;
    return x;
  });
  const scale = spec.end / raw[raw.length - 1];
  return { currency: spec.currency ?? 'INR', points: days.map((t, i) => [t, Math.round(raw[i] * scale * 100) / 100]) };
}

/** A sample portfolio so the page has something to show on first run. */
function seedPortfolio(): Record<string, unknown> {
  const ago = (days: number) => new Date(Date.now() - days * 864e5).toISOString().slice(0, 10);
  const close = (sym: string, days: number) => {
    const h = mockHistory(sym)!;
    const target = Date.now() / 1000 - days * 86400;
    const p = [...h.points].reverse().find(([t]) => t <= target) ?? h.points[0];
    return Math.round(p[1] * 20) / 20;
  };
  const stock = (symbol: string, side: 'BUY' | 'SELL', days: number, qty: number) => ({
    ...(symbol.startsWith('US:') ? { fx: close('USDINR', days) } : {}),
    id: `seed-${symbol}-${days}`,
    kind: 'STOCK',
    side,
    symbol,
    date: ago(days),
    qty,
    price: close(symbol, days),
    fees: Math.round(qty * close(symbol, days) * 0.001),
  });
  const nextMonthEnd = (() => {
    const d = new Date();
    d.setUTCMonth(d.getUTCMonth() + 1, 0);
    return d.toISOString().slice(0, 10);
  })();
  return {
    id: 'seed-main',
    name: 'Long-term',
    createdAt: Date.now() - 700 * 864e5,
    transactions: [
      stock('HDFCBANK', 'BUY', 690, 80),
      stock('INFY', 'BUY', 610, 90),
      stock('RELIANCE', 'BUY', 540, 100),
      stock('HDFCBANK', 'BUY', 400, 40),
      stock('ICICIBANK', 'BUY', 360, 65),
      stock('TATAMOTORS', 'BUY', 250, 150),
      stock('INFY', 'SELL', 120, 30),
      stock('RELIANCE', 'BUY', 45, 20),
      stock('US:AAPL', 'BUY', 330, 15),
      stock('US:NVDA', 'BUY', 200, 40),
      { id: 'seed-fut-1', kind: 'FUT', side: 'BUY', symbol: 'NIFTY', date: ago(9), qty: 2, price: close('NIFTY', 9) + 40, fees: 120, lotSize: 65, expiry: nextMonthEnd, instrumentKey: 'NSE_FO|MOCKNIFTYFUT' },
    ],
  };
}

function mockFutures(symbol: string) {
  const lots: Record<string, number> = { NIFTY: 65, BANKNIFTY: 30, FINNIFTY: 60, MIDCPNIFTY: 120, RELIANCE: 500, HDFCBANK: 550, INFY: 400, TCS: 175, ICICIBANK: 700 };
  if (!lots[symbol]) return [];
  return [0, 1, 2].map((m) => {
    const d = new Date();
    d.setUTCMonth(d.getUTCMonth() + m + 1, 0); // last day of the month as a stand-in expiry
    return { expiry: d.toISOString().slice(0, 10), instrumentKey: `NSE_FO|MOCK${symbol}FUT${m}`, lotSize: lots[symbol] };
  });
}

export function mockApi(base: string): Plugin {
  let loggedIn = false;
  /** Draft portfolios live in memory for the life of the dev server. */
  let drafts: Record<string, unknown>[] = [];
  let portfolios: Record<string, unknown>[] = [seedPortfolio()];
  const prefix = `${base.replace(/\/$/, '')}/api`;

  return {
    name: 'option-builder-mock-api',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = new URL(req.url ?? '/', 'http://localhost');
        if (!url.pathname.startsWith(prefix)) return next();
        const route = url.pathname.slice(prefix.length) || '/';

        const send = (body: unknown, status = 200) => {
          res.statusCode = status;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(body));
        };

        if (route.startsWith('/backtest/')) {
          const body = backtestMock(route, url.searchParams);
          if (body !== undefined) return send(body);
        }

        if (route === '/session') {
          // MOCK_SUPABASE_URL + MOCK_SUPABASE_KEY switch the gate to Supabase sign-in against a real project.
          const supabase = process.env.MOCK_SUPABASE_URL && process.env.MOCK_SUPABASE_KEY
            ? { url: process.env.MOCK_SUPABASE_URL, key: process.env.MOCK_SUPABASE_KEY, google: process.env.MOCK_SUPABASE_GOOGLE === '1' }
            : null;
          return send({ authRequired: true, loggedIn, supabase, passwordLogin: !supabase });
        }
        if ((route === '/login' || route === '/login/supabase') && req.method === 'POST') {
          // Any non-empty password opens the mock — there is nothing to protect.
          loggedIn = true;
          return send({ ok: true });
        }
        if (!loggedIn) return send({ error: 'LOGIN_REQUIRED' }, 401);
        if (route === '/logout') {
          loggedIn = false;
          return send({ ok: true });
        }

        // AI Trade: a canned Claude answer built from the app's own plan in the brief (no API call).
        if (route === '/ai/status') return send({ server: true, model: 'claude-opus-5-5 (mock)', limit: 40, used: 3 });
        if (route === '/ai/analyse' && req.method === 'POST') {
          void readBody(req).then((body) => {
            const brief = String(body.brief ?? '');
            const n = (re: RegExp) => Number(brief.match(re)?.[1] ?? NaN);
            const close = n(/Last close (\d+(?:\.\d+)?)/);
            const atr = n(/ATR\(14\) (\d+(?:\.\d+)?)/);
            const m = brief.match(/Rule-based plan: (BUY|SELL)(?: entry ([\d.]+), stop ([\d.]+), targets ([\d.]+) \/ ([\d.]+))?/);
            const signal = m
              ? {
                  action: m[1], bias: m[1] === 'BUY' ? 'bullish' : 'bearish', confidence: 64, entry: Number(m[2]), stop_loss: Number(m[3]), targets: [Number(m[4]), Number(m[5])],
                  risk_reward: Math.abs(Number(m[4]) - Number(m[2])) / Math.abs(Number(m[2]) - Number(m[3])),
                  trend: `${m[1] === 'BUY' ? 'Uptrend' : 'Downtrend'}: last break of structure agrees (mock).`,
                  reasoning: 'Mock answer: the app found price at a zone with the trend, and this repeats its plan. A real run has Claude check the candles.',
                  trigger: 'A candle closing back in the trend direction from the zone.', invalidation: 'A close beyond the stop level.',
                  summary: `${m[1]} from the zone the app found (mock).`,
                }
              : {
                  action: 'WAIT', bias: 'neutral', confidence: 35, entry: null, stop_loss: null, targets: [], risk_reward: null,
                  trend: 'Mixed structure (mock).', reasoning: 'Mock answer: no clean setup at the current price.',
                  trigger: `A pullback into support near ${(close - 2 * atr).toFixed(2)} that holds, or a close above resistance.`,
                  invalidation: 'Not applicable while waiting.', summary: 'Wait for price to reach a level (mock).',
                };
            const key_levels = Number.isFinite(close) && Number.isFinite(atr)
              ? [{ kind: 'support', low: +(close - 2.2 * atr).toFixed(2), high: +(close - 1.8 * atr).toFixed(2), note: 'Mock level below price' }, { kind: 'resistance', low: +(close + 1.8 * atr).toFixed(2), high: +(close + 2.2 * atr).toFixed(2), note: 'Mock level above price' }]
              : [];
            setTimeout(() => send({ signal: { ...signal, key_levels }, model: 'claude-opus-5-5 (mock)', at: Date.now(), cached: false }), 1200);
          });
          return;
        }

        const now = Date.now();
        if (route.startsWith('/drafts') && req.method === 'POST') {
          void readBody(req).then((body) => {
            if (route === '/drafts') {
              const at = Date.now();
              const legs = (body.legs as Record<string, unknown>[]) ?? [];
              const trades = legs.map((l) => ({ at, action: l.action, type: l.type, strike: l.strike, expiry: l.expiry, lots: l.lots, lotSize: l.lotSize, price: l.premium, realized: 0 }));
              const draft = { ...body, id: Math.random().toString(16).slice(2, 18), createdAt: at, closedAt: null, exitPremiums: null, exitSpot: null, realized: 0, trades };
              drafts = [draft, ...drafts];
              return send({ draft }, 201);
            }
            const i = drafts.findIndex((d) => d.id === body.id);
            if (i < 0) return send({ error: 'Draft not found' }, 404);
            if (route === '/drafts/delete') {
              drafts = drafts.filter((d) => d.id !== body.id);
              return send({ ok: true });
            }
            const d = { ...drafts[i] };
            if (typeof body.name === 'string') d.name = body.name.trim() || 'Untitled';
            const close = body.close as { exitPremiums?: number[]; exitSpot?: number | null } | undefined;
            if (close && d.closedAt === null) Object.assign(d, { exitPremiums: close.exitPremiums, exitSpot: close.exitSpot ?? null, closedAt: Date.now() });
            if (body.reopen) Object.assign(d, { exitPremiums: null, exitSpot: null, closedAt: null });
            const adjust = body.adjust as { legs: unknown[]; trade: Record<string, number | string | null>; spot: number | null } | undefined;
            if (adjust && d.closedAt === null) {
              const t = adjust.trade;
              const fill = { at: Date.now(), action: t.action, type: t.type, strike: t.strike, expiry: t.expiry, lots: t.lots, lotSize: t.lotSize, price: t.premium, realized: t.realized };
              Object.assign(d, {
                legs: adjust.legs,
                realized: Math.round((((d.realized as number) ?? 0) + Number(t.realized)) * 100) / 100,
                trades: [...((d.trades as unknown[]) ?? []), fill],
              });
              if (adjust.legs.length === 0) Object.assign(d, { closedAt: Date.now(), exitPremiums: [], exitSpot: adjust.spot });
            }
            drafts[i] = d;
            return send({ draft: d });
          });
          return;
        }
        if (route.startsWith('/portfolios') && req.method === 'POST') {
          void readBody(req).then((body) => {
            if (route === '/portfolios') {
              const portfolio = { id: Math.random().toString(16).slice(2, 18), name: String(body.name ?? '').trim() || 'Untitled', createdAt: Date.now(), transactions: [] };
              portfolios = [...portfolios, portfolio];
              return send({ portfolio }, 201);
            }
            const i = portfolios.findIndex((p) => p.id === body.id);
            if (i < 0) return send({ error: 'Portfolio not found' }, 404);
            if (route === '/portfolios/delete') {
              portfolios = portfolios.filter((p) => p.id !== body.id);
              return send({ ok: true });
            }
            const p = { ...portfolios[i] };
            if (typeof body.name === 'string') p.name = body.name.trim();
            if (Array.isArray(body.transactions)) p.transactions = body.transactions;
            portfolios[i] = p;
            return send({ portfolio: p });
          });
          return;
        }
        switch (route) {
          case '/portfolios':
            return send({ portfolios });
          case '/history': {
            const series: Record<string, unknown> = {};
            for (const k of (url.searchParams.get('symbols') ?? '').split(',')) {
              const h = mockHistory(k);
              if (h) series[k] = h;
            }
            return send({ series });
          }
          case '/search': {
            if (url.searchParams.get('market') === 'in') return send({ results: indiaSearch(url.searchParams.get('q') ?? '') });
            const q = (url.searchParams.get('q') ?? '').toLowerCase();
            return send({ results: US_LISTINGS.filter((l) => l.ticker.toLowerCase().startsWith(q) || l.name.toLowerCase().includes(q)) });
          }
          case '/sectors': {
            const known: Record<string, string> = {
              RELIANCE: 'Oil Gas & Consumable Fuels', TCS: 'Information Technology', INFY: 'Information Technology', HDFCBANK: 'Financial Services',
              ICICIBANK: 'Financial Services', SBIN: 'Financial Services', ITC: 'Fast Moving Consumer Goods', LT: 'Construction', MARUTI: 'Automobile and Auto Components',
              TATAMOTORS: 'Automobile and Auto Components', NIFTYBEES: 'Index ETF', GOLDBEES: 'Commodities', SILVERBEES: 'Commodities',
              BANKBEES: 'Financial Services', LIQUIDBEES: 'Debt', 'US:GLD': 'Commodities', 'US:SLV': 'Commodities', 'US:AAPL': 'Technology', 'US:MSFT': 'Technology', 'US:NVDA': 'Technology',
              'US:GOOGL': 'Communication Services', 'US:AMZN': 'Consumer Cyclical', 'US:TSLA': 'Consumer Cyclical', 'US:JPM': 'Financial Services', 'US:QQQ': 'Index ETF', 'US:SPY': 'Index ETF',
            };
            const symbols = (url.searchParams.get('symbols') ?? '').split(',').filter(Boolean);
            return send({ sectors: Object.fromEntries(symbols.map((s) => [s, known[s] ?? null])) });
          }
          case '/futures': {
            const symbol = url.searchParams.get('symbol') ?? '';
            return send({ symbol, contracts: mockFutures(symbol) });
          }
          case '/oi-intraday': {
            const chain = freshChain() as { expiry: string; underlyingValue: number; rows: { strike: number; call: { oi: number; oiChange: number } | null; put: { oi: number; oiChange: number } | null }[] };
            const min = Number(url.searchParams.get('min'));
            const max = Number(url.searchParams.get('max'));
            // Today's session so far (or the whole of it after the close), one point a minute.
            const ist = (t: number) => new Date((t + 19800) * 1000);
            const day = ist(Math.floor(now / 1000));
            const open = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 9, 15) / 1000 - 19800;
            const end = Math.min(Math.floor(now / 60000) * 60, open + 375 * 60 - 60);
            const times: number[] = [];
            for (let t = open; t <= Math.max(end, open + 374 * 60); t += 60) times.push(t);
            const n = times.length;
            const wave = (i: number, k: number) => Math.sin(i / 37 + k) * 0.08;
            const side = (s: { oi: number; oiChange: number } | null, k: number) =>
              s && { prevOi: s.oi - s.oiChange, oi: times.map((_, i) => Math.round(s.oi - s.oiChange + s.oiChange * (i / (n - 1)) * (1 + wave(i, k)))) };
            return send({
              expiry: url.searchParams.get('expiry') ?? chain.expiry,
              times,
              spot: times.map((_, i) => Math.round((chain.underlyingValue - 120 + 120 * (i / (n - 1)) + Math.sin(i / 20) * 25) * 100) / 100),
              rows: chain.rows.filter((r) => r.strike >= min && r.strike <= max).map((r, k) => ({ strike: r.strike, call: side(r.call, k), put: side(r.put, k + 2) })),
            });
          }
          case '/candles': {
            const symbol = url.searchParams.get('symbol') ?? 'NIFTY';
            const tf = url.searchParams.get('tf') ?? '15m';
            const last: Record<string, number> = { NIFTY: 24175.65, BANKNIFTY: 51234.5, FINNIFTY: 23410.2, MIDCPNIFTY: 12890.4, RELIANCE: 1172.3, TCS: 3410.8, HDFCBANK: 1650.25, INFY: 1520.6, ICICIBANK: 1402.3, TATAMOTORS: 688.4, SBIN: 812.5, ITC: 405.2, USDINR: 88.7, MCXGOLD: 134550, 'US:AAPL': 342, 'US:MSFT': 520, 'US:NVDA': 185, 'US:VOO': 615 };
            const isIndex = ['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'MIDCPNIFTY'].includes(symbol);
            return send({ symbol, tf, candles: mockCandles(symbol, tf, last[symbol] ?? 1000, !isIndex) });
          }
          case '/watch': {
            const spot = fixture('spot') as { price: number; previousClose: number };
            const bases: Record<string, number> = { INDIAVIX: 14.1, NIFTY: spot.price, BANKNIFTY: 51234.5, FINNIFTY: 23410.2, MIDCPNIFTY: 12890.4, RELIANCE: 1172.3, TCS: 3410.8, HDFCBANK: 1650.25, INFY: 1520.6, ICICIBANK: 1402.3, TATAMOTORS: 688.4, SBIN: 812.5, ITC: 405.2, USDINR: 88.7, 'US:AAPL': 342, 'US:MSFT': 520, 'US:NVDA': 185, 'US:VOO': 615 };
            const quotes = (url.searchParams.get('symbols') ?? '')
              .split(',')
              .filter(Boolean)
              .map((symbol) => {
                const base = bases[symbol];
                if (base === undefined) return { symbol, error: true };
                const price = Math.round(base * (1 + (Math.random() - 0.5) * 0.004) * 100) / 100;
                const previousClose = Math.round(base * (1 + (symbol.length % 5 - 2) * 0.004) * 100) / 100;
                return { symbol, ticker: symbol, price, previousClose, currency: 'INR', marketTime: Math.floor(now / 1000) };
              });
            return send({ quotes });
          }
          case '/drafts':
            return send({ drafts });
          case '/quotes':
            return send({ quotes: mockQuotes((url.searchParams.get('keys') ?? '').split(',')), at: now });
          case '/auth/status':
            // MOCK_ANALYTICS_ONLY=1 shows the analytics-token state: live data, no broker login.
            if (process.env.MOCK_ANALYTICS_ONLY === '1') {
              return send({ configured: true, authenticated: false, marketData: true, analytics: true, token: null, loginUrl: '/api/auth/upstox/login', marginBroker: 'upstox' });
            }
            return send({
              configured: true,
              authenticated: true,
              marketData: true,
              analytics: false,
              token: { user_name: 'Demo (mock data)', issued_at: now, expires_at: now + 3_600_000 },
              loginUrl: null,
              // MOCK_ZERODHA=0 shows the app with Zerodha not configured.
              ...(process.env.MOCK_ZERODHA === '0'
                ? { marginBroker: 'upstox' }
                : {
                    marginBroker: 'zerodha',
                    zerodha: {
                      configured: true,
                      authenticated: true,
                      token: { user_name: 'Demo (mock data)', issued_at: now, expires_at: now + 3_600_000 },
                      loginUrl: '/api/auth/zerodha/login',
                    },
                  }),
            });
          case '/zerodha/pnl/history':
            // No uploads in the demo: the history view shows its empty state and upload panel.
            return send({ days: [], autoSince: null, autoDays: 0, coverage: {}, uploads: [], unmatched: {}, expired: {}, multipliers: {}, statements: [] });
          case '/zerodha/pnl':
            return send(mockZerodhaPnl(now));
          case '/symbols':
            return send(SYMBOLS);
          case '/spot': {
            const symbol = url.searchParams.get('symbol') ?? '';
            const us = US_PRICES[symbol];
            if (symbol.startsWith('US:')) {
              if (!us) return send({ error: 'Failed to fetch spot price' }, 502);
              return send({ symbol, ticker: symbol.slice(3), price: us.price, previousClose: us.prev, currency: 'USD', marketTime: Math.floor(now / 1000) });
            }
            return send(fixture('spot'));
          }
          case '/option-chain':
            return send(freshChain());
          case '/us/option-chain':
            if (process.env.MOCK_US_CHAIN_FAIL === '1') return send({ error: 'Failed to fetch US option chain', detail: 'mock failure' }, 502);
            return send(mockUsChain(url.searchParams.get('symbol') ?? 'US:SPY', url.searchParams.get('expiry')));
          case '/margin':
            return send({ required_margin: 152340.5, final_margin: 148210.25 });
          case '/report/max-oi':
            return send(fixture('maxoi'));
          case '/report/fii-dii':
            return send({ data: fixture('fiidii') });
          case '/report/global':
            return send(fixture('global'));
          case '/report/news':
            return send({ items: fixture('news') });
          default:
            return send({ error: `Not found: ${route}` }, 404);
        }
      });
    },
  };
}

/** A small Zerodha account for the P&L Report page: F&O positions (one closed today) and holdings. */
function mockZerodhaPnl(now: number) {
  const wiggle = (v: number) => Math.round(v * (1 + (Math.random() - 0.5) * 0.002) * 100) / 100;
  const pos = (symbol: string, exchange: string, product: string, quantity: number, average: number, close: number, realised: number) => {
    const last = quantity === 0 ? close : wiggle(close);
    const unrealised = Math.round((last - average) * quantity * 100) / 100;
    const m2m = Math.round(((last - close) * quantity + realised * 0.4) * 100) / 100;
    return { symbol, exchange, segment: exchange === 'MCX' ? 'commodity' : exchange === 'NFO' ? 'fo' : 'equity', product, quantity, buyQty: Math.max(quantity, 0), buyAvg: average, sellQty: Math.max(-quantity, 0), sellAvg: average, average, last, pnl: Math.round((realised + unrealised) * 100) / 100, realised, unrealised, m2m };
  };
  const positions = [
    pos('NIFTY25N2524500CE', 'NFO', 'NRML', -75, 182.4, 141.3, 0),
    pos('NIFTY25N2523800PE', 'NFO', 'NRML', -75, 96.1, 118.6, 0),
    pos('BANKNIFTY25NOVFUT', 'NFO', 'NRML', 30, 51840, 52115, 0),
    pos('NIFTY25D0224000PE', 'NFO', 'NRML', 0, 64.2, 58.9, -2185),
    pos('RELIANCE', 'NSE', 'MIS', 0, 2954, 2961.5, 1240),
    pos('SBIN', 'NSE', 'MIS', 0, 812.4, 809.1, -660),
    pos('TATASTEEL', 'NSE', 'CNC', 200, 148.6, 151.2, 0),
    pos('GOLD25DECFUT', 'MCX', 'NRML', 1, 76420, 76880, 0),
    pos('CRUDEOIL25DEC5600CE', 'MCX', 'NRML', -100, 182, 151.5, 0),
    pos('SILVERM25NOVFUT', 'MCX', 'NRML', 0, 91240, 90810, -2150),
  ];
  const hold = (symbol: string, quantity: number, average: number, close: number) => {
    const last = wiggle(close * 1.004);
    return { symbol, exchange: 'NSE', quantity, average, last, invested: Math.round(average * quantity * 100) / 100, current: Math.round(last * quantity * 100) / 100, pnl: Math.round((last - average) * quantity * 100) / 100, dayChange: Math.round((last - close) * quantity * 100) / 100, dayChangePct: Math.round(((last - close) / close) * 10000) / 100 };
  };
  const holdings = [hold('HDFCBANK', 120, 1512.3, 1688.2), hold('INFY', 80, 1611, 1534.6), hold('TCS', 25, 3420, 3912.4), hold('ITC', 400, 402.5, 458.9)];
  const sum = <T,>(rows: T[], f: (r: T) => number) => Math.round(rows.reduce((s, r) => s + f(r), 0) * 100) / 100;
  return {
    positions,
    holdings: holdings.sort((a, b) => b.current - a.current),
    funds: {
      equity: { available: 184_350.4, used: 312_880.25, openingBalance: 497_230.65, collateral: 0 },
      commodity: { available: 41_920, used: 118_080, openingBalance: 160_000, collateral: 0 },
    },
    totals: {
      positions: { pnl: sum(positions, (p) => p.pnl), realised: sum(positions, (p) => p.realised), unrealised: sum(positions, (p) => p.unrealised), m2m: sum(positions, (p) => p.m2m) },
      holdings: { invested: sum(holdings, (h) => h.invested), current: sum(holdings, (h) => h.current), pnl: sum(holdings, (h) => h.pnl), dayChange: sum(holdings, (h) => h.dayChange) },
    },
    at: now,
  };
}
