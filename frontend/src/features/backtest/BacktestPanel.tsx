import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, FlaskConical, Play, Square, Upload } from 'lucide-react';
import { assetUrl, errorMessage } from '../../api/client';
import { Button, Card, Notice } from '../../components/ui';
import { csvProvider, parseOptionsCsv, type CsvDataset } from '../../domain/backtest/csv';
import { defaultsFromStrategy, filterExpiries, legRules, ruleLabel } from '../../domain/backtest/rules';
import { BacktestCancelled, baseExpiries, runBacktest, validateConfig, type RunProgress } from '../../domain/backtest/runner';
import type { BacktestConfig, BacktestResult, Day, HistoricalProvider } from '../../domain/backtest/types';
import type { Leg } from '../../domain/types';
import { useMarket } from '../builder/market';
import { BacktestResults } from './BacktestResults';
import { useBacktestSettingsIN, useBacktestSettingsUS } from './settings';
import { upstoxProvider } from './upstoxProvider';

const OPEN_KEY = 'option-builder-backtest-open';
/** Bundled real data for the US builder: see public/sample-data/README.md. */
// DoltHub records SPY expiries from about 11 days out (see sample-data/README.md), so shorter entries find no quotes.
const SAMPLE = { name: 'spy-options-dolthub.csv', path: 'sample-data/spy-options-dolthub.csv', minDays: 11 };
const FIRST_YEAR = 2015;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const shortDay = (d: Day) => `${Number(d.slice(8, 10))} ${MONTHS[Number(d.slice(5, 7)) - 1]}`;

const field = 'flex flex-col gap-1 text-xs text-[var(--text-secondary)]';
const inputBase =
  'rounded-md border border-[var(--border)] bg-transparent px-2 py-1.5 text-sm text-[var(--text-primary)] tabular outline-none hover:border-[var(--border-strong)] focus-visible:border-[var(--focus)] disabled:opacity-40 pointer-coarse:min-h-11';
const input = `${inputBase} w-full`;

/**
 * Backtesting, below the payoff chart: takes the strategy as built, rebuilds
 * it on every chosen historical expiry from traded prices of expired
 * contracts, applies the exit rules and shows how it would have done.
 */
export function BacktestPanel({
  legs,
  symbol,
  spot,
  expiryDates,
  capital,
  strategyName,
}: {
  legs: Leg[];
  symbol: string;
  spot: number | null;
  /** The live chain's expiries: to tell which expiry in sequence each leg is on. */
  expiryDates: string[];
  /** The builder's margin / capital at risk, the default capital per trade. */
  capital: number | null;
  strategyName: string;
}) {
  const mk = useMarket();
  const us = mk.id === 'US';
  const useSettings = us ? useBacktestSettingsUS : useBacktestSettingsIN;
  const { settings, set, reset } = useSettings();

  const [open, setOpen] = useState(() => {
    try {
      return localStorage.getItem(OPEN_KEY) === '1';
    } catch {
      return false;
    }
  });
  const toggle = () => {
    setOpen((o) => {
      try {
        localStorage.setItem(OPEN_KEY, o ? '0' : '1');
      } catch {
        /* ignore */
      }
      return !o;
    });
  };

  // Rules are frozen per strategy: today's distance from spot, not a moving one as the spot ticks.
  const legsKey = JSON.stringify(legs.map((l) => [l.action, l.type, l.strike, l.lots, l.lotSize, l.expiry]));
  const [frozen, setFrozen] = useState({ key: legsKey, spot });
  if (frozen.key !== legsKey || (frozen.spot === null && spot !== null)) setFrozen({ key: legsKey, spot });
  const expiryKey = expiryDates.join();
  // eslint-disable-next-line react-hooks/exhaustive-deps -- legs are tracked by legsKey; expiries by expiryKey
  const ruleSet = useMemo(() => legRules(legs, frozen.spot, expiryDates), [frozen, expiryKey]);
  const derived = useMemo(() => defaultsFromStrategy('error' in ruleSet ? null : ruleSet.baseExpiry, expiryDates), [ruleSet, expiryDates]);

  const [source, setSource] = useState<'upstox' | 'csv'>(us ? 'csv' : 'upstox');
  const [csv, setCsv] = useState<{ data: CsvDataset; name: string } | null>(null);
  const [csvError, setCsvError] = useState<string | null>(null);
  const provider: HistoricalProvider | null = useMemo(() => {
    if (source === 'csv') return csv ? csvProvider(csv.data, csv.name) : null;
    return us ? null : upstoxProvider(symbol);
  }, [source, csv, symbol, us]);

  const [excluded, setExcluded] = useState<Day[]>([]);
  useEffect(() => setExcluded([]), [symbol, source]);

  const config: BacktestConfig = {
    ...settings,
    interval: source === 'csv' && csv ? (csv.data.intraday ? '30minute' : 'day') : settings.interval,
    entryDaysBefore: settings.entryDaysBefore ?? derived.entryDaysBefore,
    expiryFilter: settings.expiryFilter ?? derived.expiryFilter,
    capital: settings.capital ?? (capital && capital > 0 ? Math.round(capital) : us ? 10_000 : 100_000),
    excluded,
  };

  // Expiries with data, for the picker. Loaded when the panel opens.
  const [allExpiries, setAllExpiries] = useState<Day[] | null>(null);
  const [expiryError, setExpiryError] = useState<string | null>(null);
  useEffect(() => {
    setAllExpiries(null);
    setExpiryError(null);
    if (!open || !provider) return;
    let live = true;
    provider
      .expiries('2000-01-01', '2100-01-01')
      .then((e) => live && setAllExpiries(e))
      .catch((e) => live && setExpiryError(errorMessage(e)));
    return () => {
      live = false;
    };
  }, [open, provider]);

  const chosen = allExpiries ? baseExpiries(allExpiries, config) : [];
  const yearsWithData = allExpiries?.length ? [...new Set(allExpiries.map((d) => Number(d.slice(0, 4))))] : [];
  const thisYear = new Date().getFullYear();
  const yearOptions = Array.from({ length: thisYear - FIRST_YEAR + 1 }, (_, i) => thisYear - i);

  const [running, setRunning] = useState<RunProgress | null>(null);
  const [result, setResult] = useState<BacktestResult | null>(null);
  const [runError, setRunError] = useState<string | null>(null);
  const [ranWith, setRanWith] = useState<string>('');
  const abort = useRef<AbortController | null>(null);
  const configKey = JSON.stringify([config, legsKey, symbol, source, csv?.name]);
  useEffect(() => () => abort.current?.abort(), []);
  // A new underlying makes the old results meaningless.
  useEffect(() => setResult(null), [symbol]);

  const problems = 'error' in ruleSet ? [ruleSet.error] : validateConfig(config);
  const canRun = !running && !!provider && problems.length === 0 && 'rules' in ruleSet;

  const run = async () => {
    if (!canRun || !provider || !('rules' in ruleSet)) return;
    abort.current?.abort();
    const ctrl = new AbortController();
    abort.current = ctrl;
    setRunError(null);
    setRunning({ done: 0, total: 0, current: null });
    try {
      const r = await runBacktest({
        provider,
        rules: ruleSet.rules,
        config,
        symbol,
        strategyName,
        signal: ctrl.signal,
        onProgress: (p) => setRunning(p),
      });
      setResult(r);
      setRanWith(configKey);
    } catch (e) {
      if (!(e instanceof BacktestCancelled)) setRunError(errorMessage(e));
    } finally {
      if (abort.current === ctrl) setRunning(null);
    }
  };

  const [loadingSample, setLoadingSample] = useState(false);
  const loadCsv = async (name: string, text: () => Promise<string>) => {
    setCsvError(null);
    try {
      const data = parseOptionsCsv(await text());
      setCsv({ data, name });
      if (data.from) set({ startYear: Number(data.from.slice(0, 4)), endYear: Number((data.to ?? data.from).slice(0, 4)) });
    } catch (e) {
      setCsv(null);
      setCsvError(errorMessage(e));
    }
  };
  const onCsv = (file: File | undefined) => (file ? loadCsv(file.name, () => file.text()) : Promise.resolve());
  const loadSample = async () => {
    setLoadingSample(true);
    await loadCsv(SAMPLE.name, async () => {
      const res = await fetch(assetUrl(SAMPLE.path));
      if (!res.ok) throw new Error(`Could not load the sample (${res.status})`);
      return res.text();
    });
    setLoadingSample(false);
  };

  const money = (v: number) => mk.money(v);
  const num = (v: string, min = 0) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(min, n) : min;
  };

  return (
    <Card>
      <button
        type="button"
        onClick={toggle}
        aria-expanded={open}
        className="flex w-full items-center gap-2 px-3 py-2.5 text-left hover:bg-[var(--surface-raised)] pointer-coarse:min-h-12"
      >
        <FlaskConical size={16} aria-hidden="true" className="text-[var(--accent)]" />
        <span className="text-sm font-semibold">Backtesting</span>
        <span className="hidden truncate text-xs text-[var(--text-muted)] sm:inline">
          {strategyName} on {mk.display(symbol)} · historical {us ? 'options data you import' : 'NSE option prices'}
        </span>
        {result && !open && (
          <span className="ml-2 text-xs tabular" style={{ color: result.trades.reduce((a, t) => a + t.net, 0) >= 0 ? 'var(--good-text)' : 'var(--critical)' }}>
            last run {mk.signedMoney(result.trades.reduce((a, t) => a + t.net, 0))}
          </span>
        )}
        <ChevronDown size={16} aria-hidden="true" className={`ml-auto shrink-0 text-[var(--text-muted)] transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>

      {open && (
        <div className="flex flex-col gap-3 border-t border-[var(--border)] p-3">
          {'error' in ruleSet ? (
            <Notice tone="info">{ruleSet.error}</Notice>
          ) : (
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              <span className="text-[var(--text-muted)]">Rebuilt on each expiry as</span>
              {ruleSet.rules.map((r, i) => (
                <span key={i} className="rounded border border-[var(--border)] px-1.5 py-0.5 tabular" style={{ color: r.action === 'BUY' ? 'var(--good-text)' : 'var(--critical)' }}>
                  {ruleLabel(r, config.strikeMode, mk.price)}
                </span>
              ))}
            </div>
          )}

          <Section title="Data & period" summary={`${config.startYear}–${config.endYear} · ${chosen.length} expir${chosen.length === 1 ? 'y' : 'ies'} · ${config.interval === 'day' ? 'daily' : '30-min'} bars`} defaultOpen>
            {!us && (
              <div role="group" aria-label="Data source" className="inline-flex w-fit rounded-lg bg-[var(--surface-sunken)] p-0.5 text-xs font-semibold">
                {(
                  [
                    ['upstox', 'Upstox expired contracts'],
                    ['csv', 'Import CSV'],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    aria-pressed={source === id}
                    onClick={() => setSource(id)}
                    className={`rounded-md px-2.5 py-1 pointer-coarse:min-h-9 ${source === id ? 'bg-[var(--surface-raised)] text-[var(--text-primary)] shadow-[0_1px_2px_#0000001f]' : 'text-[var(--text-secondary)]'}`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}
            {us && (
              <Notice tone="info">
                Yahoo only serves today’s US option chain, and this backtester never substitutes model prices, so US backtests run on imported historical data: load the
                SPY sample below or import your own CSV.
              </Notice>
            )}
            {source === 'upstox' && !us && (
              <p className="text-[11px] text-[var(--text-muted)]">
                Traded prices of expired NSE contracts from Upstox’s Expired Instruments API — this needs an <strong>Upstox Plus</strong> plan on the connected account.
                Fetched data is cached on the server, so re-runs are fast.
              </p>
            )}
            {source === 'csv' && (
              <div className="flex flex-col gap-1.5">
                <label className="inline-flex w-fit cursor-pointer items-center gap-1.5 rounded border border-[var(--border)] px-2.5 py-1 text-xs font-medium hover:border-[var(--border-strong)] pointer-coarse:min-h-11">
                  <Upload size={13} aria-hidden="true" />
                  {csv ? `Replace ${csv.name}` : 'Choose CSV file'}
                  <input type="file" accept=".csv,text/csv" className="sr-only" onChange={(e) => void onCsv(e.target.files?.[0])} />
                </label>
                {us && (
                  <div className="flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-muted)]">
                    <Button size="xs" onClick={() => void loadSample()} disabled={loadingSample || csv?.name === SAMPLE.name}>
                      {loadingSample ? 'Loading…' : csv?.name === SAMPLE.name ? 'SPY sample loaded' : 'Load SPY sample data'}
                    </Button>
                    <span>
                      SPY end-of-day option quotes, mid-2024 onward, from{' '}
                      <a className="text-[var(--series-blue)] hover:underline" href="https://www.dolthub.com/repositories/post-no-preference/options" target="_blank" rel="noreferrer">
                        DoltHub post-no-preference/options
                      </a>{' '}
                      (CC BY-SA 4.0). Prices are bid/ask mids, and only ~19 strikes on 3 expiries are recorded each day, so legs often lack a quote mid-trade (flagged).
                      Build the strategy on SPY to use it.
                    </span>
                  </div>
                )}
                {csv && (
                  <span className="text-[11px] text-[var(--text-muted)]">
                    {csv.data.rows.toLocaleString()} rows · {csv.data.contracts.size} expiries · {csv.data.from} to {csv.data.to} · {csv.data.intraday ? 'intraday' : 'daily'} bars
                    {csv.data.rejected ? ` · ${csv.data.rejected.toLocaleString()} rows rejected (unreadable)` : ''}
                  </span>
                )}
                {csvError && <span className="text-xs text-[var(--critical)]">{csvError}</span>}
                {csv?.name === SAMPLE.name && config.entryDaysBefore < SAMPLE.minDays && (
                  <Notice tone="warning">
                    The sample only has quotes for expiries {SAMPLE.minDays} or more days away, so entering {config.entryDaysBefore}d before expiry finds no prices.{' '}
                    <button type="button" className="font-medium text-[var(--series-blue)] hover:underline" onClick={() => set({ entryDaysBefore: 14 })}>
                      Enter 14 days before expiry
                    </button>
                  </Notice>
                )}
                {csv?.name === SAMPLE.name && symbol !== 'US:SPY' && (
                  <Notice tone="warning">The sample is SPY option data, but this strategy is on {mk.display(symbol)}. Switch the builder to SPY for a meaningful backtest.</Notice>
                )}
                <p className="text-[11px] text-[var(--text-muted)]">
                  One row per contract per bar, with a header: <code>date, expiry, type, strike, close, underlying</code> (optional <code>open, high, low, lot_size</code>).
                  Dates as YYYY-MM-DD (a time may follow); type CE/PE (or C/P, CALL/PUT, FUT); close is the contract’s traded close; underlying is the underlying’s
                  close on that bar.
                </p>
              </div>
            )}

            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <label className={field}>
                Start year
                <select className={input} value={config.startYear} onChange={(e) => set({ startYear: Number(e.target.value) })}>
                  {yearOptions.map((y) => (
                    <option key={y} value={y}>
                      {y}
                      {yearsWithData.length && !yearsWithData.includes(y) ? ' (no data)' : ''}
                    </option>
                  ))}
                </select>
              </label>
              <label className={field}>
                End year
                <select className={input} value={config.endYear} onChange={(e) => set({ endYear: Number(e.target.value) })}>
                  {yearOptions.map((y) => (
                    <option key={y} value={y}>
                      {y}
                      {yearsWithData.length && !yearsWithData.includes(y) ? ' (no data)' : ''}
                    </option>
                  ))}
                </select>
              </label>
              <label className={field}>
                Bars
                <select
                  className={input}
                  value={config.interval}
                  disabled={source === 'csv'}
                  onChange={(e) => set({ interval: e.target.value as BacktestConfig['interval'] })}
                >
                  <option value="day">Daily close</option>
                  <option value="30minute">30-minute</option>
                </select>
              </label>
              <label className={field}>
                Expiries
                <select className={input} value={config.expiryFilter} onChange={(e) => set({ expiryFilter: e.target.value as BacktestConfig['expiryFilter'] })}>
                  <option value="all">All (weekly + monthly)</option>
                  <option value="monthly">Monthly only</option>
                  <option value="weekly">Weekly only</option>
                </select>
              </label>
            </div>
            <ExpiryPicker
              all={allExpiries}
              error={expiryError}
              pool={allExpiries ? filterExpiries(allExpiries, config.expiryFilter).filter((d) => d >= `${config.startYear}-01-01` && d <= `${config.endYear}-12-31`) : []}
              excluded={excluded}
              onChange={setExcluded}
            />
            {(settings.expiryMonths?.length || settings.fromDay || settings.toDay || settings.strikeTolerance) && (
              <p className="text-[11px] text-[var(--text-muted)]">
                From New Discovery:
                {settings.expiryMonths?.length ? ` only ${settings.expiryMonths.map((m) => MONTHS[m - 1]).join(', ')} expiries;` : ''}
                {settings.fromDay || settings.toDay ? ` ${settings.fromDay ?? '…'} to ${settings.toDay ?? '…'} (over the years above);` : ''}
                {settings.strikeTolerance ? ' an expiry is skipped when no strike is listed near the tested distance.' : ''}{' '}
                <button
                  type="button"
                  className="text-[var(--series-blue)] hover:underline"
                  onClick={() => set({ expiryMonths: undefined, fromDay: undefined, toDay: undefined, strikeTolerance: undefined })}
                >
                  Clear
                </button>
              </p>
            )}
          </Section>

          <Section title="Entry & strikes" summary={`enter ${config.entryDaysBefore}d before expiry · ${config.strikeMode === 'pct' ? 'same % from spot' : 'same points from spot'} · ${money(config.capital)} capital`}>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <label className={field}>
                Enter, days before expiry
                <input className={input} type="number" min={1} max={400} value={config.entryDaysBefore} onChange={(e) => set({ entryDaysBefore: num(e.target.value, 1) })} />
              </label>
              <label className={field}>
                Strike rule
                <select className={input} value={config.strikeMode} onChange={(e) => set({ strikeMode: e.target.value as BacktestConfig['strikeMode'] })}>
                  <option value="pct">Same % from spot</option>
                  <option value="points">Same points from spot</option>
                </select>
              </label>
              <label className={field}>
                Capital per trade ({mk.currencySymbol})
                <input className={input} type="number" min={1} value={config.capital} onChange={(e) => set({ capital: num(e.target.value, 1) })} />
              </label>
              <label className="flex items-center gap-2 self-end pb-2 text-xs">
                <input type="checkbox" checked={config.oneAtATime} onChange={(e) => set({ oneAtATime: e.target.checked })} />
                One trade at a time
              </label>
            </div>
            <p className="text-[11px] text-[var(--text-muted)]">
              Entry is at the close of the last trading day on or before that date (default: this strategy’s {derived.entryDaysBefore} days to expiry). Strikes are picked
              from that day’s close of the underlying; quantities use each expiry’s own lot size.{' '}
              {(settings.entryDaysBefore !== null || settings.expiryFilter !== null || settings.capital !== null) && (
                <button type="button" className="text-[var(--series-blue)] hover:underline" onClick={() => set({ entryDaysBefore: null, expiryFilter: null, capital: null })}>
                  Use the strategy’s values
                </button>
              )}
            </p>
          </Section>

          <Section title="Exit conditions" summary={exitSummary(config, money)} defaultOpen>
            <ExitRow label="A. Expiry exit" hint="Always on: whatever is still open settles at the expiry settlement price (intrinsic value from the underlying close).">
              <input type="checkbox" checked disabled aria-label="Expiry exit (always on)" />
            </ExitRow>
            <ExitRow
              label="B. Target profit"
              hint="Close everything once total P&L (before costs) reaches the target at a bar’s close: a fixed amount, or a % of the credit received at entry (credit strategies)."
            >
              <input type="checkbox" checked={config.exits.target.on} onChange={(e) => set({ exits: { ...settings.exits, target: { ...settings.exits.target, on: e.target.checked } } })} aria-label="Target profit on" />
              <ModeAmount
                sym={mk.currencySymbol}
                value={config.exits.target.amount}
                mode={config.exits.target.mode === 'creditPct' ? 'credit' : 'amount'}
                creditLabel="% of credit"
                disabled={!config.exits.target.on}
                label="Target profit"
                onChange={(amount, m) => set({ exits: { ...settings.exits, target: { ...settings.exits.target, amount, mode: m === 'credit' ? 'creditPct' : 'amount' } } })}
              />
            </ExitRow>
            <ExitRow
              label="C. Stop loss"
              hint="Close everything once total P&L (before costs) falls to −this at a bar’s close, or once the position’s premium reaches this multiple of the entry credit (2× = it costs twice the credit to close). Individual legs are checked under E."
            >
              <input type="checkbox" checked={config.exits.stop.on} onChange={(e) => set({ exits: { ...settings.exits, stop: { ...settings.exits.stop, on: e.target.checked } } })} aria-label="Stop loss on" />
              <ModeAmount
                sym={mk.currencySymbol}
                value={config.exits.stop.amount}
                mode={config.exits.stop.mode === 'creditMultiple' ? 'credit' : 'amount'}
                creditLabel="× credit"
                disabled={!config.exits.stop.on}
                label="Stop loss"
                onChange={(amount, m) => set({ exits: { ...settings.exits, stop: { ...settings.exits.stop, amount, mode: m === 'credit' ? 'creditMultiple' : 'amount' } } })}
              />
            </ExitRow>
            <ExitRow label="D. Time-based exit" hint="Close everything at the close of the last trading day on or before this many days before expiry.">
              <input type="checkbox" checked={config.exits.time.on} onChange={(e) => set({ exits: { ...settings.exits, time: { ...settings.exits.time, on: e.target.checked } } })} aria-label="Time exit on" />
              <span className="flex items-center gap-1 whitespace-nowrap text-xs">
                <input className={`${inputBase} w-20`} type="number" min={0} value={config.exits.time.daysBefore} disabled={!config.exits.time.on} onChange={(e) => set({ exits: { ...settings.exits, time: { ...settings.exits.time, daysBefore: num(e.target.value) } } })} aria-label="Days before expiry" />
                days before expiry
              </span>
            </ExitRow>
            <ExitRow label="E. Premium-based exit" hint="Per option leg, on bars it traded. Short legs: stop when premium rises by X%, target when it decays by Y%. Long legs: the reverse.">
              <input type="checkbox" checked={config.exits.premium.on} onChange={(e) => set({ exits: { ...settings.exits, premium: { ...settings.exits.premium, on: e.target.checked } } })} aria-label="Premium exit on" />
              <div className={`flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs ${config.exits.premium.on ? '' : 'opacity-45'}`}>
                <label className="flex items-center gap-1 whitespace-nowrap">
                  <input type="checkbox" disabled={!config.exits.premium.on} checked={config.exits.premium.legStopOn} onChange={(e) => set({ exits: { ...settings.exits, premium: { ...settings.exits.premium, legStopOn: e.target.checked } } })} />
                  Stop at
                  <input className={`${inputBase} w-16`} type="number" min={1} disabled={!config.exits.premium.on || !config.exits.premium.legStopOn} value={config.exits.premium.legStopPct} onChange={(e) => set({ exits: { ...settings.exits, premium: { ...settings.exits.premium, legStopPct: num(e.target.value, 1) } } })} aria-label="Leg stop percent" />% against
                </label>
                <label className="flex items-center gap-1 whitespace-nowrap">
                  <input type="checkbox" disabled={!config.exits.premium.on} checked={config.exits.premium.legTargetOn} onChange={(e) => set({ exits: { ...settings.exits, premium: { ...settings.exits.premium, legTargetOn: e.target.checked } } })} />
                  Target at
                  <input className={`${inputBase} w-16`} type="number" min={1} disabled={!config.exits.premium.on || !config.exits.premium.legTargetOn} value={config.exits.premium.legTargetPct} onChange={(e) => set({ exits: { ...settings.exits, premium: { ...settings.exits.premium, legTargetPct: num(e.target.value, 1) } } })} aria-label="Leg target percent" />% in favour
                </label>
                <label className="flex items-center gap-1 whitespace-nowrap">
                  Then close
                  <select className={`${inputBase} w-auto`} disabled={!config.exits.premium.on} value={config.exits.premium.scope} onChange={(e) => set({ exits: { ...settings.exits, premium: { ...settings.exits.premium, scope: e.target.value as 'leg' | 'all' } } })}>
                    <option value="leg">that leg only</option>
                    <option value="all">the whole strategy</option>
                  </select>
                </label>
              </div>
            </ExitRow>
            <p className="text-[11px] text-[var(--text-muted)]">
              Every check runs on a bar’s close using only data up to that bar, and fills at that close. Once a trade is fully closed nothing more is traded on that expiry.
            </p>
          </Section>

          <Section title="Costs & slippage" summary={`${money(config.costs.perOrder)}/order · ${money(config.costs.perLot)}/${mk.unit.one} · ${config.costs.chargesPct}% charges · ${config.costs.slippagePct}% slippage`}>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <label className={field}>
                Brokerage per order ({mk.currencySymbol})
                <input className={input} type="number" min={0} step="any" value={config.costs.perOrder} onChange={(e) => set({ costs: { ...settings.costs, perOrder: num(e.target.value) } })} />
              </label>
              <label className={field}>
                Fee per {mk.unit.one} ({mk.currencySymbol})
                <input className={input} type="number" min={0} step="any" value={config.costs.perLot} onChange={(e) => set({ costs: { ...settings.costs, perLot: num(e.target.value) } })} />
              </label>
              <label className={field}>
                Taxes & charges (% of premium)
                <input className={input} type="number" min={0} step="any" value={config.costs.chargesPct} onChange={(e) => set({ costs: { ...settings.costs, chargesPct: num(e.target.value) } })} />
              </label>
              <label className={field}>
                Slippage (% of price)
                <input className={input} type="number" min={0} step="any" value={config.costs.slippagePct} onChange={(e) => set({ costs: { ...settings.costs, slippagePct: num(e.target.value) } })} />
              </label>
            </div>
            <p className="text-[11px] text-[var(--text-muted)]">
              Brokerage, fees and slippage apply to every traded fill (entry and exit, per leg); settlement at expiry pays only the % charges. All of it is shown as
              “Brokerage and Charges” per trade.{' '}
              <button type="button" className="text-[var(--series-blue)] hover:underline" onClick={reset}>
                Reset all settings
              </button>
            </p>
          </Section>

          {problems.length > 0 && !('error' in ruleSet) && (
            <Notice tone="warning">
              <ul className="list-inside list-disc">
                {problems.map((p) => (
                  <li key={p}>{p}</li>
                ))}
              </ul>
            </Notice>
          )}

          <div className="flex flex-wrap items-center gap-2">
            {running ? (
              <>
                <Button variant="danger" onClick={() => abort.current?.abort()}>
                  <Square size={12} aria-hidden="true" /> Cancel
                </Button>
                <div className="flex min-w-48 flex-1 items-center gap-2 text-xs text-[var(--text-secondary)]" role="status">
                  <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-[var(--surface-sunken)]">
                    <div className="h-full bg-[var(--accent)] transition-[width]" style={{ width: `${running.total ? (running.done / running.total) * 100 : 3}%` }} />
                  </div>
                  <span className="tabular whitespace-nowrap">
                    {running.total ? `${running.done}/${running.total}` : 'Loading history…'}
                    {running.current ? ` · ${shortDay(running.current)} ${running.current.slice(0, 4)}` : ''}
                  </span>
                </div>
              </>
            ) : (
              <Button variant="primary" onClick={() => void run()} disabled={!canRun}>
                <Play size={12} aria-hidden="true" /> Run Backtest
              </Button>
            )}
            {!running && !provider && <span className="text-xs text-[var(--text-muted)]">{source === 'csv' ? 'Import a CSV of historical prices first.' : 'No data source.'}</span>}
            {!running && provider && allExpiries && (
              <span className="text-xs text-[var(--text-muted)]">
                {chosen.length} expir{chosen.length === 1 ? 'y' : 'ies'} to test
              </span>
            )}
          </div>
          {runError && <Notice tone="critical">{runError}</Notice>}

          {result && <BacktestResults result={result} stale={ranWith !== configKey} />}
        </div>
      )}
    </Card>
  );
}

function exitSummary(c: BacktestConfig, money: (v: number) => string): string {
  const on = ['expiry'];
  if (c.exits.target.on) on.push(`target ${c.exits.target.mode === 'creditPct' ? `${c.exits.target.amount}% of credit` : money(c.exits.target.amount)}`);
  if (c.exits.stop.on) on.push(`stop ${c.exits.stop.mode === 'creditMultiple' ? `${c.exits.stop.amount}× credit` : money(c.exits.stop.amount)}`);
  if (c.exits.time.on) on.push(`exit ${c.exits.time.daysBefore}d before`);
  if (c.exits.premium.on) on.push('premium');
  return on.join(' · ');
}

function Section({ title, summary, defaultOpen = false, children }: { title: string; summary: string; defaultOpen?: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="rounded-lg border border-[var(--border)]">
      <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} className="flex w-full items-center gap-2 px-3 py-2 text-left pointer-coarse:min-h-11">
        <span className="text-xs font-semibold">{title}</span>
        <span className="min-w-0 truncate text-[11px] text-[var(--text-muted)]">{summary}</span>
        <ChevronDown size={14} aria-hidden="true" className={`ml-auto shrink-0 text-[var(--text-muted)] transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && <div className="flex flex-col gap-3 border-t border-[var(--border)] p-3">{children}</div>}
    </div>
  );
}

function ExitRow({ label, hint, children }: { label: string; hint: string; children: ReactNode }) {
  return (
    <div className="grid gap-1 sm:grid-cols-[11rem_1fr] sm:items-center">
      <div className="text-xs font-medium">{label}</div>
      <div className="flex flex-wrap items-center gap-2">{children}</div>
      <div className="text-[11px] text-[var(--text-muted)] sm:col-start-2">{hint}</div>
    </div>
  );
}

/** A target / stop level: money, or relative to the entry credit. */
function ModeAmount({
  sym,
  value,
  mode,
  creditLabel,
  disabled,
  label,
  onChange,
}: {
  sym: string;
  value: number;
  mode: 'amount' | 'credit';
  creditLabel: string;
  disabled: boolean;
  label: string;
  onChange: (amount: number, mode: 'amount' | 'credit') => void;
}) {
  return (
    <span className="flex flex-wrap items-center gap-1 text-xs">
      <input
        className={`${inputBase} w-24`}
        type="number"
        min={0}
        step="any"
        value={value}
        disabled={disabled}
        aria-label={`${label} level`}
        onChange={(e) => onChange(Math.max(0, Number(e.target.value) || 0), mode)}
      />
      <select className={`${inputBase} w-auto`} value={mode} disabled={disabled} aria-label={`${label} unit`} onChange={(e) => onChange(value, e.target.value as 'amount' | 'credit')}>
        <option value="amount">{sym} amount</option>
        <option value="credit">{creditLabel}</option>
      </select>
    </span>
  );
}

function ExpiryPicker({ all, error, pool, excluded, onChange }: { all: Day[] | null; error: string | null; pool: Day[]; excluded: Day[]; onChange: (d: Day[]) => void }) {
  const [open, setOpen] = useState(false);
  if (error) return <Notice tone="critical">{error}</Notice>;
  if (!all) return <span className="text-xs text-[var(--text-muted)]">Loading the expiries that have historical data…</span>;
  if (!all.length) return <Notice tone="warning">The data source has no expired contracts for this underlying.</Notice>;
  const ex = new Set(excluded);
  const picked = pool.filter((d) => !ex.has(d)).length;
  const years = [...new Set(pool.map((d) => d.slice(0, 4)))];
  const flip = (ds: Day[], on: boolean) => {
    const next = new Set(excluded);
    for (const d of ds) {
      if (on) next.delete(d);
      else next.add(d);
    }
    onChange([...next]);
  };
  return (
    <div className="text-xs">
      <button type="button" className="text-[var(--series-blue)] hover:underline" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        {picked} of {pool.length} expiries selected · data from {all[0]} to {all[all.length - 1]} · {open ? 'hide' : 'choose expiries'}
      </button>
      {open && (
        <div className="mt-2 flex max-h-72 flex-col gap-2 overflow-y-auto rounded border border-[var(--border)] p-2">
          {years.map((y) => {
            const ds = pool.filter((d) => d.startsWith(y));
            const allOn = ds.every((d) => !ex.has(d));
            return (
              <div key={y}>
                <label className="mb-1 flex items-center gap-1.5 font-semibold">
                  <input type="checkbox" checked={allOn} onChange={(e) => flip(ds, e.target.checked)} />
                  {y} <span className="font-normal text-[var(--text-muted)]">({ds.length})</span>
                </label>
                <div className="flex flex-wrap gap-x-3 gap-y-1 pl-5">
                  {ds.map((d) => (
                    <label key={d} className="flex items-center gap-1 tabular">
                      <input type="checkbox" checked={!ex.has(d)} onChange={(e) => flip([d], e.target.checked)} />
                      {shortDay(d)}
                    </label>
                  ))}
                </div>
              </div>
            );
          })}
          {!pool.length && <span className="text-[var(--text-muted)]">No expiries of this type in the chosen years.</span>}
        </div>
      )}
    </div>
  );
}
