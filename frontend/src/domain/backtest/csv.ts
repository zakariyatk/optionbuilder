import { DaySurface, type ChainQuote } from './surface';
import type { Bar, BarInterval, Day, HistContract, HistoricalProvider } from './types';

/**
 * Historical option prices from a CSV the user imports — for markets with no
 * connected source of expired-contract prices (the US), or to backtest on a
 * vendor's data. One row per contract per bar:
 *
 *   date, expiry, type, strike, close, underlying [, open, high, low, lot_size]
 *
 * date: YYYY-MM-DD, optionally with a time (YYYY-MM-DD HH:MM); expiry: YYYY-MM-DD;
 * type: CE / PE / C / P / CALL / PUT / FUT; close: the contract's traded close
 * (or a `mid` column instead: the mid of the bid / ask quote, and results say so);
 * underlying: the underlying's close on that bar. Header names are matched
 * loosely (quote_date, expiration, option_type, last, spot, …).
 */

const ALIASES: Record<string, string[]> = {
  date: ['date', 'quote_date', 'quotedate', 'datetime', 'timestamp', 'time', 'trade_date', 'tradedate'],
  expiry: ['expiry', 'expiration', 'expiry_date', 'expire_date', 'expiration_date', 'exdate'],
  type: ['type', 'option_type', 'optiontype', 'right', 'cp', 'call_put', 'put_call', 'instrument_type'],
  strike: ['strike', 'strike_price', 'strikeprice'],
  close: ['close', 'last', 'ltp', 'price', 'settle', 'settlement', 'close_price', 'last_price'],
  mid: ['mid', 'mid_price', 'midpoint', 'mark'],
  underlying: ['underlying', 'spot', 'underlying_price', 'underlying_last', 'underlying_close', 'underlyingprice', 'index_close'],
  open: ['open', 'open_price'],
  high: ['high', 'high_price'],
  low: ['low', 'low_price'],
  lotSize: ['lot_size', 'lotsize', 'multiplier', 'contract_size'],
};

const REQUIRED = ['date', 'expiry', 'type', 'strike', 'close', 'underlying'] as const;

function splitLine(line: string): string[] {
  if (!line.includes('"')) return line.split(',');
  const out: string[] = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (q && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else q = !q;
    } else if (ch === ',' && !q) {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

/** YYYY-MM-DD[ T]HH:MM[:SS] / YYYY/MM/DD / DD-MM-YYYY → { d, t } (t: unix seconds, naive time read as UTC). */
export function parseCsvDate(raw: string): { d: Day; t: number } | null {
  const s = raw.trim();
  let m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  let y: number, mo: number, da: number;
  let hh = 0,
    mm = 0,
    ss = 0;
  if (m) {
    [y, mo, da] = [Number(m[1]), Number(m[2]), Number(m[3])];
    if (m[4]) [hh, mm, ss] = [Number(m[4]), Number(m[5]), Number(m[6] ?? 0)];
  } else {
    m = s.match(/^(\d{1,2})-(\d{1,2})-(\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
    if (!m) return null;
    [da, mo, y] = [Number(m[1]), Number(m[2]), Number(m[3])];
    if (m[4]) [hh, mm, ss] = [Number(m[4]), Number(m[5]), Number(m[6] ?? 0)];
  }
  if (mo < 1 || mo > 12 || da < 1 || da > 31) return null;
  const d = `${y}-${String(mo).padStart(2, '0')}-${String(da).padStart(2, '0')}`;
  return { d, t: Date.UTC(y, mo - 1, da, hh, mm, ss) / 1000 };
}

function normType(raw: string): HistContract['type'] | null {
  const s = raw.trim().toUpperCase();
  if (s === 'CE' || s === 'C' || s === 'CALL') return 'CE';
  if (s === 'PE' || s === 'P' || s === 'PUT') return 'PE';
  if (s === 'FUT' || s === 'FUTURE' || s === 'F') return 'FUT';
  return null;
}

export interface CsvDataset {
  underlying: Bar[];
  contracts: Map<Day, HistContract[]>;
  bars: Map<string, Bar[]>;
  rows: number;
  rejected: number;
  intraday: boolean;
  from: Day | null;
  to: Day | null;
  /** 'mid' when prices came from a bid / ask mid column rather than traded closes. */
  priceKind: 'trade' | 'mid';
}

/** Parses the whole file once into indexed series; the provider then answers from memory. */
export function parseOptionsCsv(text: string): CsvDataset {
  let start = 0;
  const nextLine = () => {
    if (start >= text.length) return null;
    let end = text.indexOf('\n', start);
    if (end < 0) end = text.length;
    const line = text.slice(start, end).replace(/\r$/, '');
    start = end + 1;
    return line;
  };
  let header = nextLine();
  while (header !== null && !header.trim()) header = nextLine();
  if (header === null) throw new Error('The file is empty.');
  const cols = splitLine(header.replace(/^\uFEFF/, '')).map((c) => c.trim().toLowerCase().replace(/[\s.]+/g, '_'));
  const idx: Record<string, number> = {};
  for (const [field, names] of Object.entries(ALIASES)) {
    const i = cols.findIndex((c) => names.includes(c));
    if (i >= 0) idx[field] = i;
  }
  // A quote mid stands in for the close only when there is no close column.
  const priceKind: CsvDataset['priceKind'] = idx.close === undefined && idx.mid !== undefined ? 'mid' : 'trade';
  if (priceKind === 'mid') idx.close = idx.mid;
  const missing = REQUIRED.filter((f) => idx[f] === undefined);
  if (missing.length) throw new Error(`Missing column${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}. Expected date, expiry, type, strike, close (or mid), underlying.`);

  const under = new Map<number, Bar>();
  const contracts = new Map<string, HistContract>();
  const bars = new Map<string, Bar[]>();
  let rows = 0;
  let rejected = 0;
  let intraday = false;
  const num = (cells: string[], f: string) => (idx[f] === undefined ? NaN : Number(cells[idx[f]]?.trim()));

  for (let line = nextLine(); line !== null; line = nextLine()) {
    if (!line.trim()) continue;
    const cells = splitLine(line);
    const when = parseCsvDate(cells[idx.date] ?? '');
    const exp = parseCsvDate(cells[idx.expiry] ?? '');
    const type = normType(cells[idx.type] ?? '');
    const strike = type === 'FUT' ? 0 : num(cells, 'strike');
    const close = num(cells, 'close');
    const spot = num(cells, 'underlying');
    if (!when || !exp || !type || !Number.isFinite(strike) || !(close >= 0) || !(spot > 0)) {
      rejected++;
      continue;
    }
    rows++;
    if (when.t % 86400 !== 0) intraday = true;
    if (!under.has(when.t)) under.set(when.t, { t: when.t, d: when.d, o: spot, h: spot, l: spot, c: spot });
    const key = `${exp.d}|${type}|${strike}`;
    if (!contracts.has(key)) {
      const lot = num(cells, 'lotSize');
      contracts.set(key, { key, type, strike, expiry: exp.d, lotSize: lot > 0 ? lot : null, name: `${type === 'FUT' ? 'FUT' : `${strike} ${type}`} ${exp.d}` });
    }
    const o = num(cells, 'open');
    const h = num(cells, 'high');
    const l = num(cells, 'low');
    let list = bars.get(key);
    if (!list) bars.set(key, (list = []));
    list.push({ t: when.t, d: when.d, o: o >= 0 ? o : close, h: h >= 0 ? h : close, l: l >= 0 ? l : close, c: close });
  }
  if (!rows) throw new Error('No usable rows: check the date, expiry, type, strike, close and underlying columns.');

  for (const list of bars.values()) list.sort((a, b) => a.t - b.t);
  const byExpiry = new Map<Day, HistContract[]>();
  for (const c of contracts.values()) {
    const list = byExpiry.get(c.expiry) ?? [];
    list.push(c);
    byExpiry.set(c.expiry, list);
  }
  const underlying = [...under.values()].sort((a, b) => a.t - b.t);
  return { underlying, contracts: byExpiry, bars, rows, rejected, intraday, from: underlying[0]?.d ?? null, to: underlying[underlying.length - 1]?.d ?? null, priceKind };
}

/**
 * Each day's quoted option chain (end-of-day data only), for valuing a contract on a day it has no quote
 * of its own. Built on first use and kept on the dataset.
 */
const surfaces = new WeakMap<CsvDataset, { chains: Map<Day, Map<Day, ChainQuote[]>>; spot: Map<Day, number>; cache: Map<Day, DaySurface> }>();

function surfaceFor(data: CsvDataset, day: Day): DaySurface | null {
  let s = surfaces.get(data);
  if (!s) {
    const chains = new Map<Day, Map<Day, ChainQuote[]>>();
    for (const list of data.contracts.values()) {
      for (const c of list) {
        if (c.type === 'FUT') continue;
        for (const b of data.bars.get(c.key) ?? []) {
          let chain = chains.get(b.d);
          if (!chain) chains.set(b.d, (chain = new Map()));
          let quotes = chain.get(c.expiry);
          if (!quotes) chain.set(c.expiry, (quotes = []));
          quotes.push({ type: c.type, strike: c.strike, price: b.c });
        }
      }
    }
    s = { chains, spot: new Map(data.underlying.map((b) => [b.d, b.c])), cache: new Map() };
    surfaces.set(data, s);
  }
  let surface = s.cache.get(day);
  if (!surface) {
    const chain = s.chains.get(day);
    const spot = s.spot.get(day);
    if (!chain || !spot) return null;
    surface = new DaySurface(day, spot, chain);
    s.cache.set(day, surface);
  }
  return surface.usable ? surface : null;
}

/**
 * A contract's bars from `from` to `to`: its own quotes, and (end-of-day data) an estimate from that day's
 * quoted chain on each trading day it has none, marked `est`. Without these the backtest would carry its
 * last quote forward unchanged, and a position quoted once at entry would show no risk until expiry.
 */
export function contractBars(data: CsvDataset, key: string, from: Day, to: Day): Bar[] {
  const own = (data.bars.get(key) ?? []).filter((b) => b.d >= from && b.d <= to);
  const [expiry, type, strikeRaw] = key.split('|');
  if (data.intraday || (type !== 'CE' && type !== 'PE')) return own;
  const strike = Number(strikeRaw);
  const quoted = new Set(own.map((b) => b.d));
  const out = own.slice();
  for (const u of data.underlying) {
    if (u.d < from || u.d > to || u.d > expiry || quoted.has(u.d)) continue;
    const v = surfaceFor(data, u.d)?.value(type, strike, expiry);
    if (v === null || v === undefined) continue;
    const p = Math.round(v * 1e4) / 1e4;
    out.push({ t: u.t, d: u.d, o: p, h: p, l: p, c: p, est: true });
  }
  return out.sort((a, b) => a.t - b.t);
}

export function csvProvider(data: CsvDataset, fileName: string): HistoricalProvider {
  const interval: BarInterval = data.intraday ? '30minute' : 'day';
  const inRange = (b: Bar, from: Day, to: Day) => b.d >= from && b.d <= to;
  return {
    id: 'csv',
    label: `Imported CSV: ${fileName}`,
    intervals: [interval],
    priceNote: data.priceKind === 'mid' ? 'end-of-day bid/ask mid quotes' : undefined,
    quotedOn: async (expiry, day) =>
      new Set((data.contracts.get(expiry) ?? []).filter((c) => (data.bars.get(c.key) ?? []).some((b) => b.d === day)).map((c) => c.key)),
    expiries: async (from, to) => [...data.contracts.keys()].filter((d) => d >= from && d <= to).sort(),
    underlying: async (from, to) => data.underlying.filter((b) => inRange(b, from, to)),
    contracts: async (expiry) => data.contracts.get(expiry) ?? [],
    bars: async (keys, from, to) => Object.fromEntries(keys.map((k) => [k, contractBars(data, k, from, to)])),
  };
}
