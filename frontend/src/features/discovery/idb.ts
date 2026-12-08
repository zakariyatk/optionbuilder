/**
 * A tiny IndexedDB key-value store for discovery runs and saved strategies.
 * Runs hold full backtests of their best strategies (megabytes), well past
 * what localStorage allows, so they live here instead. Everything stays in
 * this browser.
 */
const DB = 'addstock-discovery';
const STORES = ['runs', 'saved'] as const;
export type StoreName = (typeof STORES)[number];

let dbp: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  if (!dbp) {
    dbp = new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        reject(new Error('This browser has no IndexedDB, so discovery results can’t be saved.'));
        return;
      }
      const req = indexedDB.open(DB, 1);
      req.onupgradeneeded = () => {
        for (const s of STORES) if (!req.result.objectStoreNames.contains(s)) req.result.createObjectStore(s);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error('Could not open the discovery store'));
    });
    dbp.catch(() => (dbp = null));
  }
  return dbp;
}

function tx<T>(store: StoreName, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return open().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const t = db.transaction(store, mode);
        const req = fn(t.objectStore(store));
        t.oncomplete = () => resolve(req.result);
        t.onerror = () => reject(t.error ?? req.error ?? new Error('Storage failed'));
        t.onabort = () => reject(t.error ?? new Error('Storage aborted (the browser may be out of space)'));
      }),
  );
}

export const idbPut = <T>(store: StoreName, key: string, value: T) => tx(store, 'readwrite', (s) => s.put(value, key)).then(() => undefined);
export const idbGet = <T>(store: StoreName, key: string) => tx<T | undefined>(store, 'readonly', (s) => s.get(key) as IDBRequest<T | undefined>);
export const idbAll = <T>(store: StoreName) => tx<T[]>(store, 'readonly', (s) => s.getAll() as IDBRequest<T[]>);
export const idbDelete = (store: StoreName, key: string) => tx(store, 'readwrite', (s) => s.delete(key)).then(() => undefined);
