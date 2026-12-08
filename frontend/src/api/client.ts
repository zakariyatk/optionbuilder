import type { OiHistory } from '../domain/oi';
import { binanceCandles, binancePair, binanceQuote } from '../lib/binance';
import type {
  AiAnalysis,
  AiStatus,
  AuthStatus,
  BrokerMargin,
  Draft,
  DraftLeg,
  FiiDiiRow,
  FutureContract,
  GlobalMarkets,
  HistorySeries,
  MaxOiReport,
  NewDraft,
  NewsItem,
  OptionChain,
  Portfolio,
  PortfolioTxn,
  Quotes,
  Session,
  SpotQuote,
  SymbolsResponse,
  UsSearchResult,
  WatchQuote,
  ZerodhaPnl,
  PnlHistory,
  PnlUploadResult,
} from './types';

/** App root without the trailing slash, e.g. "/optionbuilder". */
export const APP_BASE = import.meta.env.BASE_URL.replace(/\/$/, '');

export const apiUrl = (path: string) => `${APP_BASE}${path}`;
export const assetUrl = (path: string) => `${APP_BASE}/${path.replace(/^\//, '')}`;

/** Opened in a new tab: Upstox's OAuth consent screen, which redirects back to the backend. */
export const UPSTOX_LOGIN_URL = apiUrl('/api/auth/upstox/login');

/** Opened in a new tab: Zerodha's Kite login, for broker margin (market data stays on Upstox). */
export const ZERODHA_LOGIN_URL = apiUrl('/api/auth/zerodha/login');

/** Thrown when the app session is missing or expired — the shell reacts by showing the login gate. */
export class LoginRequiredError extends Error {
  constructor() {
    super('LOGIN_REQUIRED');
    this.name = 'LoginRequiredError';
  }
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  readonly detail: string | undefined;

  constructor(status: number, code?: string, detail?: string) {
    super(code ? (detail ? `${code}: ${detail}` : code) : `Request failed (${status})`);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.detail = detail;
  }

  /** The broker token is missing or expired — the user needs to reconnect Upstox, not retry. */
  get needsBrokerLogin(): boolean {
    return this.code === 'NOT_AUTHENTICATED' || this.detail === 'NOT_AUTHENTICATED';
  }
}

const loginListeners = new Set<() => void>();

/** Subscribe to "session expired" — fired by any request that comes back LOGIN_REQUIRED. */
export function onLoginRequired(fn: () => void): () => void {
  loginListeners.add(fn);
  return () => loginListeners.delete(fn);
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(apiUrl(path), {
      credentials: 'same-origin',
      ...init,
      headers: {
        Accept: 'application/json',
        // Lets the backend reject cross-site form posts: a plain HTML form cannot set this header.
        'X-Requested-With': 'OptionBuilder',
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
        ...init?.headers,
      },
    });
  } catch {
    throw new ApiError(0, 'NETWORK', 'Cannot reach the server. Check your connection.');
  }

  const body = (await res.json().catch(() => ({}))) as { error?: string; detail?: string };

  if (res.status === 401 && body.error === 'LOGIN_REQUIRED') {
    loginListeners.forEach((fn) => fn());
    throw new LoginRequiredError();
  }
  if (!res.ok) {
    throw new ApiError(res.status, body.error, body.detail);
  }
  return body as T;
}

const get = <T>(path: string) => request<T>(path);
const post = <T>(path: string, payload: unknown) =>
  request<T>(path, { method: 'POST', body: JSON.stringify(payload) });

/** A backtest candle from the server: [unix seconds, open, high, low, close, exchange day]. */
export type BacktestRow = [number, number, number, number, number, string];

export const api = {
  session: () => get<Session>('/api/session'),
  login: (password: string) => post<{ ok: true }>('/api/login', { password }),
  loginSupabase: (accessToken: string) => post<{ ok: true }>('/api/login/supabase', { access_token: accessToken }),
  logout: () => post<{ ok: true }>('/api/logout', {}),

  authStatus: () => get<AuthStatus>('/api/auth/status'),
  disconnectBroker: () => post<{ ok: true }>('/api/auth/logout', {}),

  symbols: () => get<SymbolsResponse>('/api/symbols'),
  /** OHLCV candles from Upstox: [unix seconds, open, high, low, close, volume], oldest first. */
  /** `since` (unix ms) asks for only the newest bars where the source can serve that (Binance); others send all. */
  candles: (symbol: string, tf: string, since?: number) =>
    // Gold comes live from Binance (PAXG), straight from the browser.
    binancePair(symbol)
      ? binanceCandles(symbol, tf, since)
      : get<{ symbol: string; tf: string; candles: [number, number, number, number, number, number][] }>(
          `/api/candles?symbol=${encodeURIComponent(symbol)}&tf=${encodeURIComponent(tf)}`,
        ),
  /** AI Trade: whether the server can call Claude, and today's usage. */
  aiStatus: () => get<AiStatus>('/api/ai/status'),
  /** AI Trade: Claude reviews a chart brief on the server (Claude API key). */
  aiAnalyse: (body: { symbol: string; tf: string; brief: string }) => post<AiAnalysis>('/api/ai/analyse', body),
  /** Per-minute OI per strike for one expiry, for the Open Interest page's time window. */
  oiIntraday: (symbol: string, expiry: string, min: number, max: number) =>
    get<OiHistory>(`/api/oi-intraday?${new URLSearchParams({ symbol, expiry, min: String(min), max: String(max) })}`),
  watch: async (symbols: string[]): Promise<{ quotes: WatchQuote[] }> => {
    // Binance-priced symbols (gold) are quoted live from Binance; the rest from the backend, in the order asked.
    const rest = symbols.filter((s) => !binancePair(s));
    const [server, live] = await Promise.all([
      rest.length ? get<{ quotes: WatchQuote[] }>(`/api/watch?symbols=${encodeURIComponent(rest.join(','))}`) : { quotes: [] },
      Promise.all(
        symbols
          .filter((s) => binancePair(s))
          .map((s): Promise<WatchQuote> => binanceQuote(s).catch(() => ({ symbol: s, error: true }))),
      ),
    ]);
    const by = new Map([...server.quotes, ...live].map((q) => [q.symbol, q]));
    return { quotes: symbols.map((s) => by.get(s) ?? { symbol: s, error: true }) };
  },
  spot: (symbol: string) =>
    binancePair(symbol) ? binanceQuote(symbol) : get<SpotQuote>(`/api/spot?symbol=${encodeURIComponent(symbol)}`),
  optionChain: (symbol: string, expiry?: string) => {
    const q = new URLSearchParams({ symbol });
    if (expiry) q.set('expiry', expiry);
    return get<OptionChain>(`/api/option-chain?${q}`);
  },
  /** US listed options from Yahoo (delayed), for US:<ticker> symbols. */
  usOptionChain: (symbol: string, expiry?: string) => {
    const q = new URLSearchParams({ symbol });
    if (expiry) q.set('expiry', expiry);
    return get<OptionChain>(`/api/us/option-chain?${q}`);
  },
  margin: (legs: { instrumentKey: string; quantity: number; action: 'BUY' | 'SELL' }[]) =>
    post<BrokerMargin>('/api/margin', { legs }),

  quotes: (keys: string[]) => get<Quotes>(`/api/quotes?keys=${encodeURIComponent(keys.join(','))}`),

  /** Live P&L from the Zerodha account: positions and holdings. */
  zerodhaPnl: () => get<ZerodhaPnl>('/api/zerodha/pnl'),
  /** Realised P&L per day: auto-saved days plus uploaded Console tradebooks. */
  pnlHistory: () => get<PnlHistory>('/api/zerodha/pnl/history'),
  /** A Console tradebook (csv) or P&L statement (xlsx as base64, or csv). */
  uploadTradebook: (name: string, file: { csv: string } | { xlsx: string }) => post<PnlUploadResult>('/api/zerodha/pnl/upload', { name, ...file }),
  clearTradebooks: () => post<{ ok: true }>('/api/zerodha/pnl/uploads/clear', {}),
  drafts: () => get<{ drafts: Draft[] }>('/api/drafts'),
  createDraft: (draft: NewDraft) => post<{ draft: Draft }>('/api/drafts', draft),
  renameDraft: (id: string, name: string) => post<{ draft: Draft }>('/api/drafts/update', { id, name }),
  closeDraft: (id: string, exitPremiums: number[], exitSpot: number | null) =>
    post<{ draft: Draft }>('/api/drafts/update', { id, close: { exitPremiums, exitSpot } }),
  /** Saves the netted legs after a fill, with the fill itself for the trade record. */
  adjustDraft: (id: string, legs: DraftLeg[], trade: DraftLeg & { realized: number }, spot: number | null) =>
    post<{ draft: Draft }>('/api/drafts/update', { id, adjust: { legs, trade, spot } }),
  reopenDraft: (id: string) => post<{ draft: Draft }>('/api/drafts/update', { id, reopen: true }),
  deleteDraft: (id: string) => post<{ ok: true }>('/api/drafts/delete', { id }),

  portfolios: () => get<{ portfolios: Portfolio[] }>('/api/portfolios'),
  createPortfolio: (name: string) => post<{ portfolio: Portfolio }>('/api/portfolios', { name }),
  renamePortfolio: (id: string, name: string) => post<{ portfolio: Portfolio }>('/api/portfolios/update', { id, name }),
  /** Saves the whole transaction list — the server keeps no derived state. */
  savePortfolioTxns: (id: string, transactions: PortfolioTxn[]) =>
    post<{ portfolio: Portfolio }>('/api/portfolios/update', { id, transactions }),
  deletePortfolio: (id: string) => post<{ ok: true }>('/api/portfolios/delete', { id }),
  /** Daily closes (Yahoo) for stocks and benchmark keys such as NIFTY, SP500, QQQ, USDINR. */
  history: (symbols: string[], range = '5y') =>
    get<{ series: Record<string, HistorySeries> }>(`/api/history?symbols=${encodeURIComponent(symbols.join(','))}&range=${range}`),
  /** US stocks and ETFs matching a name or ticker (Yahoo). */
  searchUs: (q: string) => get<{ results: UsSearchResult[] }>(`/api/search?q=${encodeURIComponent(q)}`),
  /** Every NSE stock and ETF matching a symbol or company name. Same result shape as searchUs, symbols without a prefix. */
  searchIndia: (q: string) => get<{ results: UsSearchResult[] }>(`/api/search?market=in&q=${encodeURIComponent(q)}`),
  /** Sector of each holding (NSE industry, or Yahoo's sector for US stocks); null when unknown. */
  sectors: (symbols: string[]) =>
    get<{ sectors: Record<string, string | null> }>(`/api/sectors?symbols=${encodeURIComponent(symbols.join(','))}`),
  futures: (symbol: string) =>
    get<{ symbol: string; contracts: FutureContract[] }>(`/api/futures?symbol=${encodeURIComponent(symbol)}`),

  /** Backtester (Upstox Plus): expired expiries, their contracts, and traded candles as [t, o, h, l, c, day]. */
  backtestExpiries: (symbol: string) => get<{ source: 'upstox' | 'demo'; expiries: string[] }>(`/api/backtest/expiries?symbol=${encodeURIComponent(symbol)}`),
  backtestContracts: (symbol: string, expiry: string) =>
    get<{ contracts: { key: string; type: 'CE' | 'PE' | 'FUT'; strike: number; expiry: string; lotSize: number | null; name: string }[] }>(
      `/api/backtest/contracts?${new URLSearchParams({ symbol, expiry })}`,
    ),
  backtestUnderlying: (symbol: string, from: string, to: string, interval: string) =>
    get<{ bars: BacktestRow[] }>(`/api/backtest/underlying?${new URLSearchParams({ symbol, from, to, interval })}`),
  backtestCandles: (symbol: string, keys: string[], from: string, to: string, interval: string) =>
    get<{ bars: Record<string, BacktestRow[]> }>(`/api/backtest/candles?${new URLSearchParams({ symbol, keys: keys.join(','), from, to, interval })}`),

  maxOi: (symbol: string) => get<MaxOiReport>(`/api/report/max-oi?symbol=${encodeURIComponent(symbol)}`),
  fiiDii: () => get<{ data: FiiDiiRow[] }>('/api/report/fii-dii'),
  globalMarkets: () => get<GlobalMarkets>('/api/report/global'),
  news: () => get<{ items: NewsItem[] }>('/api/report/news'),
};

export function errorMessage(e: unknown): string {
  if (e instanceof ApiError && e.needsBrokerLogin) return 'Upstox session expired — reconnect to load live data.';
  if (e instanceof ApiError && e.code === 'UPSTOX_PLUS_REQUIRED') return 'Upstox serves expired option contracts on the Upstox Plus plan only. Upgrade the connected Upstox account, or import historical prices as a CSV.';
  if (e instanceof Error) return e.message;
  return String(e);
}
