import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import type { BacktestConfig } from '../../domain/backtest/types';

/** Settings that don't depend on the strategy: kept between visits, one set per market. */
export type StoredSettings = Omit<BacktestConfig, 'entryDaysBefore' | 'expiryFilter' | 'excluded' | 'capital'> & {
  /** Null = follow the strategy (its days to expiry / its expiry type / its margin). */
  entryDaysBefore: number | null;
  expiryFilter: BacktestConfig['expiryFilter'] | null;
  capital: number | null;
};

function defaults(market: 'IN' | 'US'): StoredSettings {
  const year = new Date().getFullYear();
  return {
    startYear: year - 1,
    endYear: year,
    interval: 'day',
    entryDaysBefore: null,
    expiryFilter: null,
    strikeMode: 'pct',
    oneAtATime: true,
    capital: null,
    exits: {
      target: { on: false, amount: market === 'IN' ? 5000 : 500 },
      stop: { on: false, amount: market === 'IN' ? 5000 : 500 },
      time: { on: false, daysBefore: 1 },
      premium: { on: false, legStopOn: true, legStopPct: 100, legTargetOn: false, legTargetPct: 50, scope: 'leg' },
    },
    // India: ₹20 an order, ~0.05% STT, exchange and GST on premium; US: $0.65 a contract.
    costs: market === 'IN' ? { perOrder: 20, perLot: 0, chargesPct: 0.05, slippagePct: 0.5 } : { perOrder: 0, perLot: 0.65, chargesPct: 0, slippagePct: 1 },
  };
}

interface Store {
  settings: StoredSettings;
  set: (patch: Partial<StoredSettings>) => void;
  reset: () => void;
}

function createSettings(market: 'IN' | 'US') {
  return create<Store>()(
    persist(
      (set) => ({
        settings: defaults(market),
        set: (patch) => set((s) => ({ settings: { ...s.settings, ...patch } })),
        reset: () => set({ settings: defaults(market) }),
      }),
      {
        name: `option-builder-backtest-${market}`,
        version: 1,
        storage: createJSONStorage(() => localStorage),
        // A stored set from an older shape keeps its values and gains any new fields.
        merge: (persisted, current) => {
          const p = (persisted as Partial<Store> | undefined)?.settings;
          return p ? { ...current, settings: { ...current.settings, ...p, exits: { ...current.settings.exits, ...p.exits }, costs: { ...current.settings.costs, ...p.costs } } } : current;
        },
      },
    ),
  );
}

export const useBacktestSettingsIN = createSettings('IN');
export const useBacktestSettingsUS = createSettings('US');
