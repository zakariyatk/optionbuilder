#!/usr/bin/env node
/**
 * Downloads end-of-day US option quotes from DoltHub's free public databases
 * into the backtester's CSV format (Builder → Backtesting → Import CSV).
 *
 *   node scripts/fetch-dolthub-options.mjs SPY 2024-06-01 2026-12-31 spy-options.csv
 *
 * Sources (CC BY-SA 4.0, https://www.dolthub.com/repositories/post-no-preference):
 *   post-no-preference/options  option_chain: end-of-day bid / ask per contract
 *   post-no-preference/stocks   ohlcv: the underlying's daily close
 *
 * The option price written is the mid of the end-of-day bid and ask (a real
 * quote, not a trade and not a model value), in a column named `mid` so the
 * app labels results as quote-based. The database samples about 19 strikes on
 * 3 expiries per day, and which strikes changes from day to day, so a
 * contract is often missing on some days of its life: the backtester flags
 * those days rather than filling them in.
 *
 * Each fetched day is cached in .dolthub-cache/ (git-ignored), so an
 * interrupted run picks up where it stopped.
 *
 * Needs network access to www.dolthub.com. Node 18+, no dependencies.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [symbol = 'SPY', from = '2024-06-01', to = new Date().toISOString().slice(0, 10), out = `${symbol.toLowerCase()}-options-dolthub.csv`] = process.argv.slice(2);
if (!/^[A-Z.]{1,10}$/.test(symbol) || !/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
  console.error('Usage: node scripts/fetch-dolthub-options.mjs SYMBOL FROM(YYYY-MM-DD) TO(YYYY-MM-DD) [out.csv]');
  process.exit(1);
}

const API = 'https://www.dolthub.com/api/v1alpha1/post-no-preference';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function sql(db, q) {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const res = await fetch(`${API}/${db}/master?${new URLSearchParams({ q })}`, { signal: AbortSignal.timeout(90_000) });
      const body = await res.json();
      if (body.query_execution_status === 'Success') return body.rows ?? [];
      throw new Error(body.query_execution_message || `HTTP ${res.status}`);
    } catch (e) {
      if (attempt === 4) throw e;
      await sleep(2000 * 2 ** attempt);
    }
  }
}

// Weekdays in the range; holidays drop out because they have no close. Both tables are keyed by
// date first, so one-date lookups are fast where range scans time out on DoltHub's API.
const weekdays = [];
for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86_400_000) {
  const wd = new Date(t).getUTCDay();
  if (wd !== 0 && wd !== 6) weekdays.push(new Date(t).toISOString().slice(0, 10));
}
console.log(`${symbol}: checking ${weekdays.length} weekdays, ${from} to ${to}`);

const CACHE = '.dolthub-cache';
mkdirSync(CACHE, { recursive: true });
const rows = [];
let done = 0;
let tradingDays = 0;
let withOptions = 0;
const queue = [...weekdays];
async function worker() {
  for (let d = queue.shift(); d; d = queue.shift()) {
    const file = join(CACHE, `${symbol}-${d}.json`);
    let day;
    if (existsSync(file)) day = JSON.parse(readFileSync(file, 'utf8'));
    else {
      const [close] = await sql('stocks', `SELECT close FROM ohlcv WHERE date='${d}' AND act_symbol='${symbol}'`);
      const got = close ? await sql('options', `SELECT expiration, strike, call_put, bid, ask FROM option_chain WHERE date='${d}' AND act_symbol='${symbol}'`) : [];
      day = { close: close ? close.close : null, got };
      writeFileSync(file, JSON.stringify(day));
    }
    if (++done % 50 === 0) console.log(`  ${done}/${weekdays.length} days, ${rows.length} quotes`);
    if (day.close === null) continue;
    tradingDays++;
    const spot = Number(day.close);
    const got = day.got;
    if (got.length) withOptions++;
    for (const r of got) {
      const bid = Number(r.bid);
      const ask = Number(r.ask);
      // Both sides quoted, and not crossed; otherwise there is no fair mid to use.
      if (!(ask > 0) || !(bid >= 0) || bid > ask) continue;
      rows.push([d, r.expiration, r.call_put === 'Call' ? 'CE' : 'PE', Number(r.strike), Math.round(((bid + ask) / 2) * 1000) / 1000, bid, ask, spot]);
    }
  }
}
await Promise.all(Array.from({ length: 4 }, worker));

rows.sort((a, b) => (a[0] + a[1] + a[2]).localeCompare(b[0] + b[1] + b[2]) || a[3] - b[3]);
const csv = ['date,expiry,type,strike,mid,bid,ask,underlying', ...rows.map((r) => r.join(','))].join('\n') + '\n';
writeFileSync(out, csv);
console.log(`Wrote ${rows.length} quotes to ${out}: ${tradingDays} trading days, ${withOptions} with options data. Data: DoltHub post-no-preference, CC BY-SA 4.0.`);
