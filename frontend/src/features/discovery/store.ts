import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import { assetUrl, errorMessage } from '../../api/client';
import { csvProvider, parseOptionsCsv, type CsvDataset } from '../../domain/backtest/csv';
import { addDays } from '../../domain/backtest/rules';
import { BacktestCancelled } from '../../domain/backtest/runner';
import type { Day, HistoricalProvider } from '../../domain/backtest/types';
import { defaultSpace, STRUCTURES } from '../../domain/discovery/candidates';
import { hydrate, runDiscovery, type DiscoveryProgress } from '../../domain/discovery/run';
import type { Candidate, DiscoveryRun, DiscoverySettings, StrategyResult } from '../../domain/discovery/types';
import { upstoxProvider } from '../backtest/upstoxProvider';
import { idbDelete, idbGet, idbPut } from './idb';

export type Market = 'IN' | 'US';
export type SourceKind = 'upstox' | 'sample' | 'csv';
export type PeriodKind = DiscoverySettings['period']['kind'];

/** Bundled real SPY quotes (see public/sample-data/README.md). */
export const SPY_SAMPLE = { name: 'spy-options-dolthub.csv', path: 'sample-data/spy-options-dolthub.csv' };

export const today = (): Day => new Date().toISOString().slice(0, 10);

/** First and last day of a preset period, ending yesterday (today's expiry hasn't settled). */
export function periodRange(kind: PeriodKind, custom?: { from: Day; to: Day }): { from: Day; to: Day } {
  const to = addDays(today(), -1);
  if (kind === 'custom' && custom) return custom;
  const years = kind === '1y' ? 1 : kind === '3y' ? 3 : kind === '5y' ? 5 : kind === '10y' ? 10 : 3;
  return { from: `${Number(to.slice(0, 4)) - years}${to.slice(4)}`, to };
}

export function defaultSettings(market: Market): DiscoverySettings {
  return {
    market,
    symbol: market === 'IN' ? 'NIFTY' : 'US:SPY',
    period: { kind: '3y', ...periodRange('3y') },
    categories: { yearly: defaultSpace('yearly'), monthly: defaultSpace('monthly'), weekly: defaultSpace('weekly') },
    structures: STRUCTURES.map((s) => s.id),
    wingPct: market === 'IN' ? 2 : 3,
    asymmetric: true,
    targetPcts: [50, 75],
    stopMultiples: [2, 3],
    legStopMultiples: [2],
    maxHoldDays: [],
    minTrades: 5,
    lots: 1,
    lotSize: market === 'IN' ? 75 : 100,
    // Same defaults as the backtester: India ₹20 an order + ~0.05% charges; US $0.65 a contract.
    costs: market === 'IN' ? { perOrder: 20, perLot: 0, chargesPct: 0.05, slippagePct: 0.5 } : { perOrder: 0, perLot: 0.65, chargesPct: 0, slippagePct: 1 },
  };
}

export interface RunMeta {
  id: string;
  createdAt: number;
  market: Market;
  symbol: string;
  source: string;
  sourceId: DiscoveryRun['sourceId'];
  period: { from: Day; to: Day };
  tested: number;
  found: number;
}

export interface SavedStrategy {
  id: string;
  savedAt: number;
  runId: string;
  market: Market;
  symbol: string;
  source: string;
  sourceId: DiscoveryRun['sourceId'];
  priceNote?: string;
  strategy: StrategyResult;
}

/** A strategy on its way into the Strategy Builder (picked up there once the chain loads). */
export interface ImportRequest {
  market: Market;
  symbol: string;
  candidate: Candidate;
}

interface Job {
  status: 'idle' | 'loading' | 'running' | 'done' | 'cancelled' | 'error';
  progress: DiscoveryProgress | null;
  error: string | null;
  market: Market | null;
}

interface State {
  view: 'builder' | 'discovery';
  settings: Record<Market, DiscoverySettings>;
  source: Record<Market, SourceKind>;
  runIndex: RunMeta[];
  savedIndex: { id: string; name: string; params: string; savedAt: number; market: Market; symbol: string }[];

  csv: Partial<Record<Market, { name: string; data: CsvDataset }>>;
  job: Job;
  run: DiscoveryRun | null;
  /** Full backtests fetched again for strategies a run kept only metrics of, by `${runId}|${candidateId}`. */
  hydrated: Record<string, StrategyResult>;
  compare: string[];
  pendingImport: ImportRequest | null;

  setView: (v: State['view']) => void;
  setSettings: (m: Market, patch: Partial<DiscoverySettings>) => void;
  resetSettings: (m: Market) => void;
  setSource: (m: Market, s: SourceKind) => void;
  loadCsv: (m: Market, name: string, text: () => Promise<string>) => Promise<void>;
  start: (m: Market) => Promise<void>;
  cancel: () => void;
  openRun: (id: string) => Promise<void>;
  deleteRun: (id: string) => Promise<void>;
  toggleCompare: (candidateId: string) => void;
  clearCompare: () => void;
  ensureFull: (r: StrategyResult) => Promise<StrategyResult>;
  saveStrategy: (r: StrategyResult) => Promise<void>;
  loadSaved: (id: string) => Promise<SavedStrategy | undefined>;
  deleteSaved: (id: string) => Promise<void>;
  requestImport: (req: ImportRequest) => void;
  clearImport: () => void;
}

let controller: AbortController | null = null;

/** The provider a market's chosen source stands for, or the reason there isn't one yet. */
export async function providerFor(m: Market, s: Pick<State, 'source' | 'csv' | 'loadCsv'>, symbol: string): Promise<HistoricalProvider> {
  const kind = s.source[m];
  if (kind === 'upstox') return upstoxProvider(symbol);
  if (kind === 'sample') {
    if (s.csv[m]?.name !== SPY_SAMPLE.name) {
      await s.loadCsv(m, SPY_SAMPLE.name, async () => {
        const res = await fetch(assetUrl(SPY_SAMPLE.path));
        if (!res.ok) throw new Error(`Could not load the SPY sample (${res.status})`);
        return res.text();
      });
    }
    const got = useDiscovery.getState().csv[m];
    if (!got) throw new Error('The SPY sample did not load.');
    return csvProvider(got.data, got.name);
  }
  const csv = s.csv[m];
  if (!csv) throw new Error('Import a CSV of historical option prices first.');
  return csvProvider(csv.data, csv.name);
}

export const useDiscovery = create<State>()(
  persist(
    (set, get) => ({
      view: 'builder',
      settings: { IN: defaultSettings('IN'), US: defaultSettings('US') },
      source: { IN: 'upstox', US: 'sample' },
      runIndex: [],
      savedIndex: [],
      csv: {},
      job: { status: 'idle', progress: null, error: null, market: null },
      run: null,
      hydrated: {},
      compare: [],
      pendingImport: null,

      setView: (view) => set({ view }),
      setSettings: (m, patch) => set((s) => ({ settings: { ...s.settings, [m]: { ...s.settings[m], ...patch } } })),
      resetSettings: (m) => set((s) => ({ settings: { ...s.settings, [m]: defaultSettings(m) } })),
      setSource: (m, kind) => set((s) => ({ source: { ...s.source, [m]: kind } })),
      loadCsv: async (m, name, text) => {
        const data = parseOptionsCsv(await text());
        set((s) => ({ csv: { ...s.csv, [m]: { name, data } } }));
      },

      start: async (m) => {
        if (get().job.status === 'running' || get().job.status === 'loading') return;
        controller = new AbortController();
        const signal = controller.signal;
        set({ job: { status: 'loading', progress: null, error: null, market: m }, compare: [] });
        try {
          const st = get();
          const s = st.settings[m];
          // Preset periods roll forward to yesterday each time they run.
          const settings: DiscoverySettings = { ...s, period: s.period.kind === 'custom' ? s.period : { kind: s.period.kind, ...periodRange(s.period.kind) } };
          const provider = await providerFor(m, st, settings.symbol);
          // A CSV names its own underlying; results carry that, not the picker's.
          if (provider.id === 'csv' && m === 'US') settings.symbol = st.csv[m]?.name === SPY_SAMPLE.name ? 'US:SPY' : settings.symbol;
          set({ job: { status: 'running', progress: null, error: null, market: m } });
          let last = 0;
          const run = await runDiscovery({
            provider,
            settings,
            signal,
            onProgress: (p) => {
              // Progress repaints at most every 150 ms.
              if (Date.now() - last > 150 || p.current === null) {
                last = Date.now();
                set({ job: { status: 'running', progress: p, error: null, market: m } });
              }
            },
          });
          const meta: RunMeta = {
            id: run.id,
            createdAt: run.createdAt,
            market: m,
            symbol: settings.symbol,
            source: run.source,
            sourceId: run.sourceId,
            period: { from: settings.period.from, to: settings.period.to },
            tested: run.tested,
            found: run.results.length,
          };
          set((s2) => ({ run, job: { status: 'done', progress: null, error: null, market: m }, runIndex: [meta, ...s2.runIndex].slice(0, 20) }));
          try {
            await idbPut('runs', run.id, run);
            // Older runs past the index's 20 are removed from storage too.
            const keep = new Set(get().runIndex.map((r) => r.id));
            for (const old of st.runIndex) if (!keep.has(old.id)) await idbDelete('runs', old.id);
          } catch (e) {
            set((s2) => ({ job: { ...s2.job, error: `Results are shown but couldn’t be saved: ${errorMessage(e)}` } }));
          }
        } catch (e) {
          if (e instanceof BacktestCancelled) set({ job: { status: 'cancelled', progress: null, error: null, market: m } });
          else set({ job: { status: 'error', progress: null, error: errorMessage(e), market: m } });
        } finally {
          controller = null;
        }
      },
      cancel: () => controller?.abort(),

      openRun: async (id) => {
        if (get().run?.id === id) return;
        const run = await idbGet<DiscoveryRun>('runs', id);
        if (!run) {
          set((s) => ({ runIndex: s.runIndex.filter((r) => r.id !== id) }));
          throw new Error('That run is no longer stored in this browser.');
        }
        set({ run, compare: [] });
      },
      deleteRun: async (id) => {
        await idbDelete('runs', id);
        set((s) => ({ runIndex: s.runIndex.filter((r) => r.id !== id), run: s.run?.id === id ? null : s.run }));
      },

      toggleCompare: (cid) =>
        set((s) => ({ compare: s.compare.includes(cid) ? s.compare.filter((x) => x !== cid) : s.compare.length >= 10 ? s.compare : [...s.compare, cid] })),
      clearCompare: () => set({ compare: [] }),

      ensureFull: async (r) => {
        if (r.result) return r;
        const run = get().run;
        if (!run) throw new Error('No discovery run is open.');
        const key = `${run.id}|${r.candidate.id}`;
        const have = get().hydrated[key];
        if (have) return have;
        const m = run.settings.market;
        const st = get();
        if (run.sourceId === 'csv' && st.csv[m] === undefined && st.source[m] !== 'sample') {
          throw new Error('This run used an imported CSV. Import the same file again to view this strategy’s trades.');
        }
        const provider = await providerFor(m, run.sourceId === 'csv' && run.source.includes(SPY_SAMPLE.name) ? { ...st, source: { ...st.source, [m]: 'sample' } } : st, run.settings.symbol);
        const full = await hydrate(provider, run, r);
        set((s) => ({ hydrated: { ...s.hydrated, [key]: full } }));
        return full;
      },

      saveStrategy: async (r) => {
        const run = get().run;
        if (!run) return;
        const full = await get().ensureFull(r);
        const id = `${run.id}|${r.candidate.id}`;
        const entry: SavedStrategy = {
          id,
          savedAt: Date.now(),
          runId: run.id,
          market: run.settings.market,
          symbol: run.settings.symbol,
          source: run.source,
          sourceId: run.sourceId,
          priceNote: run.priceNote,
          strategy: full,
        };
        await idbPut('saved', id, entry);
        set((s) => ({
          savedIndex: [
            { id, name: r.candidate.name, params: r.candidate.params, savedAt: entry.savedAt, market: entry.market, symbol: entry.symbol },
            ...s.savedIndex.filter((x) => x.id !== id),
          ].slice(0, 100),
        }));
      },
      loadSaved: (id) => idbGet<SavedStrategy>('saved', id),
      deleteSaved: async (id) => {
        await idbDelete('saved', id);
        set((s) => ({ savedIndex: s.savedIndex.filter((x) => x.id !== id) }));
      },

      requestImport: (req) => {
        // The builder's backtest panel opens on arrival, with the strategy's rules in it.
        try {
          localStorage.setItem('option-builder-backtest-open', '1');
        } catch {
          /* ignore */
        }
        set({ pendingImport: req, view: 'builder' });
      },
      clearImport: () => set({ pendingImport: null }),
    }),
    {
      name: 'option-builder-discovery',
      version: 1,
      storage: createJSONStorage(() => localStorage),
      partialize: ({ view, settings, source, runIndex, savedIndex }) => ({ view, settings, source, runIndex, savedIndex }),
      merge: (persisted, current) => {
        const p = persisted as Partial<State> | undefined;
        if (!p) return current;
        const fill = (m: Market) => {
          const d = defaultSettings(m);
          const s = p.settings?.[m];
          return s ? { ...d, ...s, categories: { ...d.categories, ...s.categories }, costs: { ...d.costs, ...s.costs } } : d;
        };
        return { ...current, ...p, settings: { IN: fill('IN'), US: fill('US') } };
      },
    },
  ),
);
