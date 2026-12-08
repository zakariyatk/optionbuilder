import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { ChevronDown, Compass, Play, Square, Trash2, Upload } from 'lucide-react';
import { errorMessage } from '../../api/client';
import { Button, Card, Notice, selectClass } from '../../components/ui';
import { buildCandidates, CATEGORIES, STRUCTURES } from '../../domain/discovery/candidates';
import type { Category, DiscoverySettings, StrategyResult, StructureId } from '../../domain/discovery/types';
import { useMarket } from '../builder/market';
import { CompareView } from './CompareView';
import { PremiumView } from './PremiumView';
import { StrategyDetail } from './StrategyDetail';
import { defaultSettings, periodRange, SPY_SAMPLE, useDiscovery, type Market, type SavedStrategy } from './store';
import { fmtDay, pct, pnlColor } from './format';
import { ScoreBadge } from './ui';

type Tab = Category | 'all' | 'compare' | 'saved' | 'premium';
type SortKey = 'score' | 'net' | 'roi' | 'annual' | 'win' | 'pf' | 'dd' | 'trades';
const SORTS: { id: SortKey; label: string; get: (r: StrategyResult) => number }[] = [
  { id: 'score', label: 'Score', get: (r) => r.score.total ?? -1 },
  { id: 'net', label: 'Net P&L', get: (r) => r.metrics.netTotal },
  { id: 'roi', label: 'ROI', get: (r) => r.metrics.roiPct },
  { id: 'annual', label: 'Annualised', get: (r) => r.metrics.annualisedPct ?? -Infinity },
  { id: 'win', label: 'Win rate', get: (r) => r.metrics.winRatePct },
  { id: 'pf', label: 'Profit factor', get: (r) => r.metrics.profitFactor ?? (r.metrics.netTotal > 0 ? 1e9 : 0) },
  { id: 'dd', label: 'Smallest drawdown', get: (r) => r.metrics.maxDrawdown },
  { id: 'trades', label: 'Trades', get: (r) => r.metrics.totalTrades },
];
const PAGE = 24;
const INDIA_UNDERLYINGS = ['NIFTY', 'BANKNIFTY', 'FINNIFTY', 'MIDCPNIFTY', 'SENSEX'];
const PERIODS: { id: DiscoverySettings['period']['kind']; label: string }[] = [
  { id: '1y', label: '1Y' },
  { id: '3y', label: '3Y' },
  { id: '5y', label: '5Y' },
  { id: '10y', label: '10Y' },
  { id: 'custom', label: 'Custom' },
];

const field = 'flex flex-col gap-1 text-xs text-[var(--text-secondary)]';
const input =
  'w-full rounded-md border border-[var(--border)] bg-transparent px-2 py-1.5 text-sm text-[var(--text-primary)] tabular outline-none hover:border-[var(--border-strong)] focus-visible:border-[var(--focus)] disabled:opacity-40 pointer-coarse:min-h-11';

/**
 * New Discovery: tests a grid of option-selling strategies on historical
 * premiums and ranks them, by expiry cycle. Lives beside the Strategy Builder
 * and hands any strategy over to it.
 */
export function DiscoveryPage({ marketSwitch }: { marketSwitch: ReactNode }) {
  const mk = useMarket();
  const market: Market = mk.id;
  const st = useDiscovery();
  const settings = st.settings[market];
  const set = (patch: Partial<DiscoverySettings>) => st.setSettings(market, patch);
  const source = st.source[market];
  const job = st.job;
  const busy = job.status === 'loading' || job.status === 'running';
  const run = st.run?.settings.market === market ? st.run : null;
  const runs = st.runIndex.filter((r) => r.market === market);

  const [tab, setTab] = useState<Tab>('monthly');
  const [openId, setOpenId] = useState<string | null>(null);
  const [saved, setSaved] = useState<SavedStrategy | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  const [csvError, setCsvError] = useState<string | null>(null);
  const [spaceOpen, setSpaceOpen] = useState(false);

  // The latest stored run of this market opens with the page.
  const latest = runs[0]?.id;
  useEffect(() => {
    if (!run && latest && !busy) st.openRun(latest).catch((e) => setOpenError(errorMessage(e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per market / stored run
  }, [market, latest]);

  // Land on the first category with results.
  const firstCat = run ? CATEGORIES.find((c) => run.results.some((r) => r.candidate.category === c.id))?.id : undefined;
  useEffect(() => {
    if (firstCat) setTab((t) => (t === 'yearly' || t === 'monthly' || t === 'weekly' ? (run!.results.some((r) => r.candidate.category === t) ? t : firstCat) : t));
    setOpenId(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- on a new run
  }, [run?.id]);

  const count = useMemo(() => {
    try {
      return buildCandidates(settings).length;
    } catch {
      return 0;
    }
  }, [settings]);
  const range = settings.period.kind === 'custom' ? settings.period : periodRange(settings.period.kind);

  const csv = st.csv[market];
  const onCsv = async (file: File | undefined) => {
    if (!file) return;
    setCsvError(null);
    try {
      await st.loadCsv(market, file.name, () => file.text());
      st.setSource(market, 'csv');
    } catch (e) {
      setCsvError(errorMessage(e));
    }
  };

  const byId = useMemo(() => new Map((run?.results ?? []).map((r) => [r.candidate.id, r])), [run]);
  const rankOf = useMemo(() => {
    const m = new Map<string, number>();
    for (const c of CATEGORIES) {
      let i = 0;
      for (const r of run?.results ?? []) if (r.candidate.category === c.id && r.score.total !== null) m.set(r.candidate.id, ++i);
    }
    return m;
  }, [run]);
  const comparing = st.compare.map((id) => byId.get(id)).filter((r): r is StrategyResult => !!r);
  const open = openId ? byId.get(openId) : undefined;

  const showList = (id: string) => {
    setSaved(null);
    setOpenId(id);
    window.scrollTo({ top: 0 });
  };

  return (
    <div className="flex flex-col gap-3">
      <Card className="flex flex-col gap-3 p-3">
        <div className="flex flex-wrap items-center gap-2">
          <Compass size={18} aria-hidden="true" className="text-[var(--accent)]" />
          <h1 className="text-base font-semibold">New Discovery</h1>
          <span className="hidden text-xs text-[var(--text-muted)] sm:inline">Option-selling strategies tested on historical premiums</span>
          <div className="ml-auto">{marketSwitch}</div>
        </div>

        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          <label className={field}>
            Data
            <select className={selectClass} value={source} disabled={busy} onChange={(e) => st.setSource(market, e.target.value as typeof source)}>
              {market === 'IN' ? <option value="upstox">Upstox expired contracts</option> : <option value="sample">SPY sample (DoltHub quotes)</option>}
              <option value="csv">{csv && csv.name !== SPY_SAMPLE.name ? `CSV: ${csv.name}` : 'Import a CSV…'}</option>
            </select>
          </label>
          <label className={field}>
            Underlying
            {market === 'IN' ? (
              <select className={selectClass} value={settings.symbol} disabled={busy || source === 'csv'} onChange={(e) => set({ symbol: e.target.value })}>
                {[...new Set([...INDIA_UNDERLYINGS, settings.symbol])].map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            ) : (
              <input className={input} value={source === 'sample' ? 'SPY' : mk.display(settings.symbol)} disabled={busy || source === 'sample'} onChange={(e) => set({ symbol: `US:${e.target.value.toUpperCase().replace(/^US:/, '')}` })} aria-describedby="disc-sym-hint" />
            )}
          </label>
          <div className={`${field} col-span-2`}>
            Period
            <div className="flex flex-wrap items-center gap-2">
              <div role="group" aria-label="Period" className="inline-flex rounded-lg bg-[var(--surface-sunken)] p-0.5 text-xs font-semibold">
                {PERIODS.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    disabled={busy}
                    aria-pressed={settings.period.kind === p.id}
                    onClick={() => set({ period: p.id === 'custom' ? { kind: 'custom', from: range.from, to: range.to } : { kind: p.id, ...periodRange(p.id) } })}
                    className={`rounded-md px-2.5 py-1 pointer-coarse:min-h-9 ${settings.period.kind === p.id ? 'bg-[var(--surface-raised)] text-[var(--text-primary)] shadow-[0_1px_2px_#0000001f]' : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'}`}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
              {settings.period.kind === 'custom' ? (
                <span className="flex items-center gap-1">
                  <input type="date" aria-label="From" className={`${input} w-auto`} value={settings.period.from} max={settings.period.to} onChange={(e) => e.target.value && set({ period: { ...settings.period, from: e.target.value } })} />
                  <span>to</span>
                  <input type="date" aria-label="To" className={`${input} w-auto`} value={settings.period.to} min={settings.period.from} onChange={(e) => e.target.value && set({ period: { ...settings.period, to: e.target.value } })} />
                </span>
              ) : (
                <span className="tabular text-[var(--text-muted)]">
                  {fmtDay(range.from)} – {fmtDay(range.to)}
                </span>
              )}
            </div>
          </div>
        </div>

        {source === 'csv' && (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <label className="inline-flex cursor-pointer items-center gap-1.5 rounded border border-[var(--border)] px-2.5 py-1 font-medium hover:border-[var(--border-strong)] pointer-coarse:min-h-11">
              <Upload size={14} aria-hidden="true" />
              {csv && csv.name !== SPY_SAMPLE.name ? 'Replace CSV' : 'Import CSV'}
              <input type="file" accept=".csv,text/csv" className="sr-only" disabled={busy} onChange={(e) => void onCsv(e.target.files?.[0])} />
            </label>
            {csv && csv.name !== SPY_SAMPLE.name ? (
              <span className="text-[var(--text-muted)]">
                {csv.name}: {csv.data.rows.toLocaleString()} rows, {csv.data.from} to {csv.data.to}
                {csv.data.rejected > 0 && `, ${csv.data.rejected} rows rejected`}
              </span>
            ) : (
              <span className="text-[var(--text-muted)]">Same format as the backtester’s CSV import: historical prices of the underlying and its options.</span>
            )}
            {csvError && <span className="text-[var(--critical)]">{csvError}</span>}
          </div>
        )}
        {market === 'US' && source === 'sample' && (
          <p className="text-[11px] text-[var(--text-muted)]" id="disc-sym-hint">
            Real end-of-day SPY option quotes (bid/ask mid) bundled with the app. DoltHub lists SPY expiries only about 11 days out and a few months ahead, so Weekly entries under 11 days and Yearly cycles will show as missing data.
          </p>
        )}

        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs">
          <span className="font-medium">Expiry types</span>
          {CATEGORIES.map((c) => (
            <label key={c.id} className="flex items-center gap-1.5">
              <input
                type="checkbox"
                disabled={busy}
                checked={settings.categories[c.id].on}
                onChange={(e) => set({ categories: { ...settings.categories, [c.id]: { ...settings.categories[c.id], on: e.target.checked } } })}
              />
              {c.label}
            </label>
          ))}
          <button type="button" className="inline-flex items-center gap-1 text-[var(--series-blue)] hover:underline" aria-expanded={spaceOpen} onClick={() => setSpaceOpen((o) => !o)}>
            Search space
            <ChevronDown size={14} aria-hidden="true" className={spaceOpen ? 'rotate-180' : ''} />
          </button>
        </div>
        {spaceOpen && <SearchSpace settings={settings} set={set} disabled={busy} onReset={() => st.resetSettings(market)} />}

        <div className="flex flex-wrap items-center gap-2">
          {busy ? (
            <>
              <Button variant="danger" onClick={st.cancel}>
                <Square size={14} aria-hidden="true" />
                Stop
              </Button>
              <div className="flex min-w-48 flex-1 items-center gap-2 text-xs text-[var(--text-secondary)]" role="status">
                <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-[var(--surface-sunken)]">
                  <div className="h-full bg-[var(--accent)] transition-[width]" style={{ width: `${job.progress?.total ? (job.progress.done / job.progress.total) * 100 : 3}%` }} />
                </div>
                <span className="tabular whitespace-nowrap">
                  {job.status === 'loading' || !job.progress
                    ? 'Loading data…'
                    : `${job.progress.done.toLocaleString()} / ${job.progress.total.toLocaleString()} tested · ${job.progress.found.toLocaleString()} traded`}
                </span>
              </div>
            </>
          ) : (
            <Button variant="primary" onClick={() => void st.start(market)} disabled={count === 0 || (source === 'csv' && !csv)}>
              <Play size={14} aria-hidden="true" />
              Discover strategies
            </Button>
          )}
          {!busy && <span className="text-xs text-[var(--text-muted)] tabular">{count.toLocaleString()} strategies to test</span>}
          {job.progress?.current && busy && <span className="w-full truncate text-[11px] text-[var(--text-muted)]">{job.progress.current}</span>}
        </div>
        {job.status === 'error' && job.error && <Notice tone="critical">{job.error}</Notice>}
        {job.status === 'done' && job.error && <Notice tone="warning">{job.error}</Notice>}
        {job.status === 'cancelled' && <Notice tone="info">Stopped. The previous results are still shown.</Notice>}
        {openError && <Notice tone="warning">{openError}</Notice>}

        {runs.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 border-t border-[var(--border)] pt-2 text-xs">
            <label className="flex items-center gap-2">
              <span className="text-[var(--text-secondary)]">Saved runs</span>
              <select
                className={`${selectClass} text-xs`}
                value={run?.id ?? ''}
                disabled={busy}
                onChange={(e) => {
                  setOpenError(null);
                  st.openRun(e.target.value).catch((err) => setOpenError(errorMessage(err)));
                }}
              >
                {!run && <option value="">Choose a run…</option>}
                {runs.map((r) => (
                  <option key={r.id} value={r.id}>
                    {new Date(r.createdAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })} · {mk.display(r.symbol)} · {r.period.from.slice(0, 4)}–{r.period.to.slice(0, 4)} · {r.found} traded of {r.tested}
                  </option>
                ))}
              </select>
            </label>
            {run && (
              <Button variant="ghost" size="xs" disabled={busy} onClick={() => void st.deleteRun(run.id)}>
                <Trash2 size={12} aria-hidden="true" />
                Delete run
              </Button>
            )}
          </div>
        )}
      </Card>

      {run && (
        <>
          {run.sourceId === 'demo' ? (
            <Notice tone="warning">
              <strong>Demo data.</strong> {run.source}. These results come from synthetic prices to show how Discovery works — connect Upstox (or import a CSV) for real historical premiums.
            </Notice>
          ) : (
            <Notice tone="info">
              {mk.display(run.settings.symbol)} · {run.source}
              {run.priceNote ? ` (${run.priceNote})` : ''} · {fmtDay(run.settings.period.from)} – {fmtDay(run.settings.period.to)} · {run.tested.toLocaleString()} strategies tested in {(run.durationMs / 1000).toFixed(1)} s. Every result uses real historical prices; nothing is estimated with a pricing model.
            </Notice>
          )}
          <Coverage run={run} />
        </>
      )}

      {run && (
        <div role="tablist" aria-label="Results" className="flex flex-wrap gap-1 border-b border-[var(--border)]">
          {(
            [
              ...CATEGORIES.filter((c) => run.settings.categories[c.id].on).map((c) => ({ id: c.id as Tab, label: c.label, n: run.results.filter((r) => r.candidate.category === c.id && r.score.total !== null).length })),
              { id: 'all' as Tab, label: 'All', n: run.results.filter((r) => r.score.total !== null).length },
              { id: 'compare' as Tab, label: 'Compare', n: comparing.length },
              { id: 'saved' as Tab, label: 'Saved', n: st.savedIndex.filter((s) => s.market === market).length },
              { id: 'premium' as Tab, label: 'Premium & market', n: null },
            ] as { id: Tab; label: string; n: number | null }[]
          ).map((t) => (
            <button
              key={t.id}
              role="tab"
              type="button"
              aria-selected={tab === t.id && !open && !saved}
              onClick={() => {
                setTab(t.id);
                setOpenId(null);
                setSaved(null);
              }}
              className={`-mb-px border-b-2 px-3 py-2 text-xs font-semibold pointer-coarse:min-h-11 ${tab === t.id && !open && !saved ? 'border-[var(--accent)] text-[var(--text-primary)]' : 'border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]'}`}
            >
              {t.label}
              {t.n !== null && <span className="ml-1 font-normal text-[var(--text-muted)] tabular">{t.n}</span>}
            </button>
          ))}
        </div>
      )}

      {!run && !busy && (
        <Card className="p-4 text-sm text-[var(--text-secondary)]">
          Choose the data, underlying, period and expiry types, then <strong>Discover strategies</strong>. Each strategy — strangles, straddles, OTM calls and puts, iron condors and credit spreads at several distances, entry days, profit targets and stops — is
          backtested on every expiry in the period with historical premiums, then ranked on return, drawdown, consistency and win rate together.
        </Card>
      )}

      {saved ? (
        <StrategyDetail
          r={saved.strategy}
          rank={null}
          savedView
          onBack={() => setSaved(null)}
          run={{ id: saved.runId, settings: { ...defaultSettings(saved.market), symbol: saved.symbol }, source: saved.source, sourceId: saved.sourceId, priceNote: saved.priceNote, rv: run?.rv ?? {} }}
        />
      ) : open && run ? (
        <StrategyDetail r={open} run={run} rank={rankOf.get(open.candidate.id) ?? null} onBack={() => setOpenId(null)} />
      ) : run && tab === 'compare' ? (
        <CompareView results={comparing} onOpen={showList} />
      ) : tab === 'saved' ? (
        <SavedList market={market} onOpen={(s) => setSaved(s)} />
      ) : run && tab === 'premium' ? (
        <PremiumView run={run} />
      ) : run ? (
        <StrategyList key={tab} results={tab === 'all' ? run.results : run.results.filter((r) => r.candidate.category === tab)} rankOf={rankOf} onOpen={showList} showCategory={tab === 'all'} />
      ) : null}
    </div>
  );
}

function Coverage({ run }: { run: NonNullable<ReturnType<typeof useDiscovery.getState>['run']> }) {
  const [open, setOpen] = useState(false);
  const missing = run.noData.reduce((a, n) => a + n.count, 0);
  return (
    <div className="rounded-lg border border-[var(--border)] text-xs">
      <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-left pointer-coarse:min-h-11">
        <span className="font-semibold">Data coverage</span>
        {run.coverage.map((c) => (
          <span key={c.category} className="tabular text-[var(--text-secondary)]">
            {CATEGORIES.find((x) => x.id === c.category)?.label}: {c.expiries} expir{c.expiries === 1 ? 'y' : 'ies'}
          </span>
        ))}
        {missing > 0 && <span style={{ color: 'var(--warning)' }}>{missing.toLocaleString()} strategies had no usable data</span>}
        <ChevronDown size={14} aria-hidden="true" className={`ml-auto ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <div className="flex flex-col gap-2 border-t border-[var(--border)] p-3 text-[var(--text-secondary)]">
          <ul>
            {run.coverage.map((c) => (
              <li key={c.category}>
                <strong>{CATEGORIES.find((x) => x.id === c.category)?.label}</strong>: {c.expiries} expiries with data
                {c.from && ` from ${fmtDay(c.from)} to ${fmtDay(c.to!)}`}.
              </li>
            ))}
          </ul>
          {run.noData.length > 0 && (
            <div>
              <div className="font-medium text-[var(--text-primary)]">Not tested for lack of historical prices (no trade at all)</div>
              <ul className="list-disc pl-4">
                {run.noData.slice(0, 12).map((n) => (
                  <li key={`${n.category}|${n.reason}`}>
                    {CATEGORIES.find((x) => x.id === n.category)?.label}: <span className="tabular">{n.count}</span> strategies — {n.reason}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <p className="text-[var(--text-muted)]">
            An expiry is traded only when every leg has a real historical price on the entry day and the strike is at the tested distance; otherwise it’s skipped and counted, never filled with an estimate. Strategies under the minimum number of trades
            are listed but not ranked.
          </p>
        </div>
      )}
    </div>
  );
}

function StrategyList({ results, rankOf, onOpen, showCategory }: { results: StrategyResult[]; rankOf: Map<string, number>; onOpen: (id: string) => void; showCategory: boolean }) {
  const { compare, toggleCompare } = useDiscovery();
  const [sort, setSort] = useState<SortKey>('score');
  const [structure, setStructure] = useState<StructureId | ''>('');
  const [unranked, setUnranked] = useState(false);
  const [shown, setShown] = useState(PAGE);
  const list = useMemo(() => {
    const get = SORTS.find((s) => s.id === sort)!.get;
    return results
      .filter((r) => (unranked || r.score.total !== null) && (!structure || r.candidate.structure === structure))
      .sort((a, b) => get(b) - get(a) || (b.score.total ?? -1) - (a.score.total ?? -1));
  }, [results, sort, structure, unranked]);
  const hidden = results.filter((r) => r.score.total === null).length;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-3 text-xs">
        <label className="flex items-center gap-1.5">
          Sort by
          <select className={`${selectClass} text-xs`} value={sort} onChange={(e) => setSort(e.target.value as SortKey)}>
            {SORTS.map((s) => (
              <option key={s.id} value={s.id}>
                {s.label}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-1.5">
          Structure
          <select className={`${selectClass} text-xs`} value={structure} onChange={(e) => setStructure(e.target.value as StructureId | '')}>
            <option value="">All</option>
            {STRUCTURES.map((s) => (
              <option key={s.id} value={s.id}>
                {s.label}
              </option>
            ))}
          </select>
        </label>
        {hidden > 0 && (
          <label className="flex items-center gap-1.5">
            <input type="checkbox" checked={unranked} onChange={(e) => setUnranked(e.target.checked)} />
            Include {hidden} with too few trades
          </label>
        )}
        <span className="ml-auto text-[var(--text-muted)]">
          {compare.length}/10 picked to compare
        </span>
      </div>
      {list.length === 0 && (
        <Card className="p-4 text-sm text-[var(--text-secondary)]">
          No strategy here traded often enough to rank. See <strong>Data coverage</strong> above for what the data allowed{hidden > 0 ? ', or include the unranked ones' : ''}.
        </Card>
      )}
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {list.slice(0, shown).map((r) => (
          <StrategyCard key={r.candidate.id} r={r} rank={rankOf.get(r.candidate.id) ?? null} picked={compare.includes(r.candidate.id)} full={compare.length >= 10} onPick={() => toggleCompare(r.candidate.id)} onOpen={() => onOpen(r.candidate.id)} showCategory={showCategory} />
        ))}
      </div>
      {list.length > shown && (
        <Button className="self-center" onClick={() => setShown((s) => s + PAGE)}>
          Show more ({list.length - shown} left)
        </Button>
      )}
    </div>
  );
}

function StrategyCard({ r, rank, picked, full, onPick, onOpen, showCategory }: { r: StrategyResult; rank: number | null; picked: boolean; full: boolean; onPick: () => void; onOpen: () => void; showCategory: boolean }) {
  const mk = useMarket();
  const m = r.metrics;
  const c = r.candidate;
  return (
    <Card className={`flex flex-col gap-2 p-3 ${picked ? 'ring-2 ring-[var(--accent)]' : ''}`}>
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-semibold">
            {rank !== null && <span className="mr-1 text-[var(--text-muted)] tabular">#{rank}</span>}
            {showCategory ? c.name : c.name.replace(/^(Yearly|Monthly|Weekly) /, '')}
          </div>
          <div className="truncate text-[11px] text-[var(--text-secondary)]" title={c.params}>
            {c.params}
          </div>
        </div>
        <ScoreBadge score={r.score.total} />
      </div>
      <dl className="grid grid-cols-3 gap-x-3 gap-y-1.5 text-xs">
        <Item label="Net P&L">
          <span style={{ color: pnlColor(m.netTotal) }}>{mk.signedMoney(m.netTotal)}</span>
        </Item>
        <Item label="ROI">{pct(m.roiPct, 0)}</Item>
        <Item label="Win rate">{m.winRatePct.toFixed(0)}%</Item>
        <Item label="Trades">{m.totalTrades}</Item>
        <Item label="Max DD">{mk.signedMoney(m.maxDrawdown)}</Item>
        <Item label="Profit factor">{m.profitFactor === null ? (m.netTotal > 0 ? '∞' : '—') : m.profitFactor.toFixed(2)}</Item>
      </dl>
      {r.years.length > 0 && (
        <div className="flex flex-wrap gap-1" aria-label="Net P&L by year">
          {r.years.map((y) => (
            <span key={y.year} className="rounded px-1.5 py-0.5 text-[10px] tabular" style={{ background: y.net > 0 ? 'var(--good-fill)' : y.net < 0 ? 'var(--critical-fill)' : 'var(--surface-sunken)', color: pnlColor(y.net) }} title={`${y.year}: ${mk.signedMoney(y.net)}`}>
              {y.year} {y.net > 0 ? '+' : y.net < 0 ? '−' : ''}
            </span>
          ))}
        </div>
      )}
      {m.coveragePct < 80 && m.eligible > 0 && (
        <p className="text-[10px]" style={{ color: 'var(--warning)' }}>
          Data for {m.totalTrades} of {m.eligible} expiries ({m.coveragePct.toFixed(0)}%)
        </p>
      )}
      <div className="mt-auto flex items-center gap-2 pt-1">
        <Button onClick={onOpen}>View details</Button>
        <label className="ml-auto flex items-center gap-1.5 text-xs">
          <input type="checkbox" checked={picked} disabled={!picked && full} onChange={onPick} />
          Compare
        </label>
      </div>
    </Card>
  );
}

function Item({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-[10px] uppercase tracking-wide text-[var(--text-muted)]">{label}</dt>
      <dd className="truncate font-semibold tabular">{children}</dd>
    </div>
  );
}

function SavedList({ market, onOpen }: { market: Market; onOpen: (s: SavedStrategy) => void }) {
  const mk = useMarket();
  const { savedIndex, loadSaved, deleteSaved } = useDiscovery();
  const [error, setError] = useState<string | null>(null);
  const list = savedIndex.filter((s) => s.market === market);
  if (!list.length) return <Card className="p-4 text-sm text-[var(--text-secondary)]">No saved strategies yet. Open a strategy and press Save to keep it, with its full backtest, in this browser.</Card>;
  return (
    <div className="flex flex-col gap-2">
      {error && <Notice tone="critical">{error}</Notice>}
      {list.map((s) => (
        <Card key={s.id} className="flex flex-wrap items-center gap-2 p-3">
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-semibold">{s.name}</div>
            <div className="truncate text-[11px] text-[var(--text-secondary)]">
              {mk.display(s.symbol)} · {s.params} · saved {new Date(s.savedAt).toLocaleDateString()}
            </div>
          </div>
          <Button
            onClick={() =>
              loadSaved(s.id)
                .then((x) => (x ? onOpen(x) : setError('That strategy is no longer stored in this browser.')))
                .catch((e) => setError(errorMessage(e)))
            }
          >
            Open
          </Button>
          <Button variant="ghost" aria-label={`Delete ${s.name}`} onClick={() => void deleteSaved(s.id)}>
            <Trash2 size={14} aria-hidden="true" />
          </Button>
        </Card>
      ))}
    </div>
  );
}

/** Comma-separated numbers, kept as typed until the field loses focus. */
function NumList({ label, value, onChange, disabled, hint }: { label: string; value: number[]; onChange: (v: number[]) => void; disabled: boolean; hint?: string }) {
  const [text, setText] = useState(value.join(', '));
  const [prev, setPrev] = useState(value);
  if (prev !== value) {
    setPrev(value);
    setText(value.join(', '));
  }
  const commit = () => {
    const nums = [...new Set(text.split(/[\s,;]+/).map(Number).filter((n) => Number.isFinite(n) && n >= 0))];
    onChange(nums);
    setText(nums.join(', '));
  };
  return (
    <label className={field}>
      {label}
      <input className={input} value={text} disabled={disabled} onChange={(e) => setText(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === 'Enter' && commit()} />
      {hint && <span className="text-[10px] text-[var(--text-muted)]">{hint}</span>}
    </label>
  );
}

function SearchSpace({ settings, set, disabled, onReset }: { settings: DiscoverySettings; set: (p: Partial<DiscoverySettings>) => void; disabled: boolean; onReset: () => void }) {
  const mk = useMarket();
  const cat = (id: Category, patch: Partial<DiscoverySettings['categories'][Category]>) => set({ categories: { ...settings.categories, [id]: { ...settings.categories[id], ...patch } } });
  const toggleStructure = (id: StructureId) => set({ structures: settings.structures.includes(id) ? settings.structures.filter((s) => s !== id) : [...settings.structures, id] });
  return (
    <div className="flex flex-col gap-3 rounded-lg border border-[var(--border)] p-3">
      <div className="flex flex-wrap gap-x-4 gap-y-1.5 text-xs">
        <span className="font-medium">Structures</span>
        {STRUCTURES.map((s) => (
          <label key={s.id} className="flex items-center gap-1.5">
            <input type="checkbox" disabled={disabled} checked={settings.structures.includes(s.id)} onChange={() => toggleStructure(s.id)} />
            {s.label}
          </label>
        ))}
      </div>
      {CATEGORIES.filter((c) => settings.categories[c.id].on).map((c) => (
        <div key={c.id} className="grid grid-cols-2 gap-3 md:grid-cols-4">
          <div className="col-span-2 text-xs font-semibold md:col-span-4">{c.label}</div>
          <NumList label="Short strike distance, % OTM" value={settings.categories[c.id].otmPcts} disabled={disabled} onChange={(v) => cat(c.id, { otmPcts: v })} />
          <NumList label="Enter, days before expiry" value={settings.categories[c.id].entryDays} disabled={disabled} onChange={(v) => cat(c.id, { entryDays: v.filter((d) => d >= 1) })} />
          {c.id === 'yearly' && (
            <NumList label="Expiry months (1–12)" value={settings.categories.yearly.months ?? [12]} disabled={disabled} hint="12 = December" onChange={(v) => cat('yearly', { months: v.filter((m) => m >= 1 && m <= 12 && Number.isInteger(m)) })} />
          )}
        </div>
      ))}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <div className="col-span-2 text-xs font-semibold md:col-span-4">Exits and adjustments</div>
        <NumList label="Book profit at % of credit" value={settings.targetPcts} disabled={disabled} onChange={(v) => set({ targetPcts: v.filter((x) => x > 0 && x <= 100) })} />
        <NumList label="Stop at × credit (combined)" value={settings.stopMultiples} disabled={disabled} hint="2 = premium doubled" onChange={(v) => set({ stopMultiples: v.filter((x) => x > 1) })} />
        <NumList label="Per-leg stop at × its premium" value={settings.legStopMultiples} disabled={disabled} hint="Strangles and straddles" onChange={(v) => set({ legStopMultiples: v.filter((x) => x > 1) })} />
        <NumList label="Max holding, days" value={settings.maxHoldDays} disabled={disabled} onChange={(v) => set({ maxHoldDays: v.filter((x) => x >= 1) })} />
      </div>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <div className="col-span-2 text-xs font-semibold md:col-span-4">Sizing, costs and ranking</div>
        <label className={field}>
          Hedge wing, % beyond short
          <input type="number" min={0.5} step={0.5} className={input} disabled={disabled} value={settings.wingPct} onChange={(e) => set({ wingPct: Math.max(0.5, Number(e.target.value) || 0.5) })} />
        </label>
        <label className={field}>
          {mk.id === 'IN' ? 'Lots' : 'Contracts'} per leg
          <input type="number" min={1} step={1} className={input} disabled={disabled} value={settings.lots} onChange={(e) => set({ lots: Math.max(1, Math.round(Number(e.target.value) || 1)) })} />
        </label>
        <label className={field}>
          Minimum trades to rank
          <input type="number" min={1} step={1} className={input} disabled={disabled} value={settings.minTrades} onChange={(e) => set({ minTrades: Math.max(1, Math.round(Number(e.target.value) || 1)) })} />
        </label>
        <label className="flex items-center gap-2 self-end pb-2 text-xs">
          <input type="checkbox" disabled={disabled} checked={settings.asymmetric} onChange={(e) => set({ asymmetric: e.target.checked })} />
          Uneven strangles too
        </label>
        <label className={field}>
          Per order ({mk.currencySymbol})
          <input type="number" min={0} step={1} className={input} disabled={disabled} value={settings.costs.perOrder} onChange={(e) => set({ costs: { ...settings.costs, perOrder: Math.max(0, Number(e.target.value) || 0) } })} />
        </label>
        <label className={field}>
          Per {mk.unit.one} ({mk.currencySymbol})
          <input type="number" min={0} step={0.05} className={input} disabled={disabled} value={settings.costs.perLot} onChange={(e) => set({ costs: { ...settings.costs, perLot: Math.max(0, Number(e.target.value) || 0) } })} />
        </label>
        <label className={field}>
          Charges, % of premium
          <input type="number" min={0} step={0.01} className={input} disabled={disabled} value={settings.costs.chargesPct} onChange={(e) => set({ costs: { ...settings.costs, chargesPct: Math.max(0, Number(e.target.value) || 0) } })} />
        </label>
        <label className={field}>
          Slippage, % of premium
          <input type="number" min={0} step={0.1} className={input} disabled={disabled} value={settings.costs.slippagePct} onChange={(e) => set({ costs: { ...settings.costs, slippagePct: Math.max(0, Number(e.target.value) || 0) } })} />
        </label>
      </div>
      <p className="text-[11px] text-[var(--text-muted)]">
        Every combination is tested: structures × distances × entry days × exits. Larger grids take longer (each strategy is a full backtest), and the data is fetched once and shared between them.{' '}
        <button type="button" className="text-[var(--series-blue)] hover:underline" onClick={onReset} disabled={disabled}>
          Reset to defaults
        </button>
      </p>
    </div>
  );
}
