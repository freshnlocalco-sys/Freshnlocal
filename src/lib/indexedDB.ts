/**
 * A small key/value cache in IndexedDB, used to show the last known catalogue
 * instantly while the live one loads.
 *
 * EVERY OPERATION IS BOUNDED IN TIME. The pages await hydrateFromIDB() before
 * they request products, and useProducts awaits the cache write before it shows
 * products it has just fetched. An IndexedDB call that never settles therefore
 * froze the shop on its loading placeholders indefinitely. That happens for
 * real when a database delete or version change is blocked by another open tab
 * (reproduced on www.freshnlocal.co, 28 Nov 2026), and some private-browsing
 * modes behave the same way.
 *
 * So each call gives up after OP_TIMEOUT_MS and behaves as a cache miss: get()
 * resolves null, set() and delete() resolve without writing. The cache is an
 * optimisation, never a dependency. Once opening the database has timed out or
 * failed, later calls skip it immediately instead of waiting again.
 */

const DB_NAME = 'FreshNLocalDB';
const STORE = 'cache';
const OPEN_TIMEOUT_MS = 2000;
const OP_TIMEOUT_MS = 2000;

/** Resolve with `fallback` if `work` has not settled within `ms`. */
function withTimeout<T>(work: Promise<T>, ms: number, fallback: T, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>(resolve => {
    timer = setTimeout(() => {
      console.warn(`[IDB] ${label} did not finish within ${ms} ms; continuing without the local cache.`);
      resolve(fallback);
    }, ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

export class IndexedDBHelper {
  private dbPromise: Promise<IDBDatabase | null> | null = null;

  /** The open database, or null when it is unavailable, failed or too slow. */
  private open(): Promise<IDBDatabase | null> {
    if (this.dbPromise) return this.dbPromise;

    const opening = new Promise<IDBDatabase | null>(resolve => {
      if (typeof window === 'undefined' || !window.indexedDB) {
        resolve(null);
        return;
      }
      let request: IDBOpenDBRequest;
      try {
        request = indexedDB.open(DB_NAME, 1);
      } catch {
        resolve(null);
        return;
      }

      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE)) {
          db.createObjectStore(STORE);
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        // Let another tab's upgrade or delete proceed instead of blocking it.
        db.onversionchange = () => db.close();
        resolve(db);
      };
      request.onerror = () => resolve(null);
      // onblocked is deliberately not treated as failure: the open may still
      // succeed once the other tab lets go. The timeout covers the case where
      // it never does.
    });

    this.dbPromise = withTimeout(opening, OPEN_TIMEOUT_MS, null, 'opening the cache');
    return this.dbPromise;
  }

  async get<T>(key: string): Promise<T | null> {
    const db = await this.open();
    if (!db) return null;

    const work = new Promise<T | null>(resolve => {
      try {
        const tx = db.transaction(STORE, 'readonly');
        const getReq = tx.objectStore(STORE).get(key);
        getReq.onsuccess = () => {
          const result = getReq.result;
          if (!result) {
            resolve(null);
            return;
          }
          // Check TTL if exists
          if (result.ttl && (Date.now() - result.timestamp) > result.ttl) {
            resolve(null); // Expired cache
            return;
          }
          resolve(result.value as T);
        };
        getReq.onerror = () => resolve(null);
        tx.onabort = () => resolve(null);
      } catch {
        resolve(null); // e.g. the connection was closed by onversionchange
      }
    });
    return withTimeout(work, OP_TIMEOUT_MS, null, `reading "${key}"`);
  }

  async set<T>(key: string, value: T, ttl?: number): Promise<void> {
    const db = await this.open();
    if (!db) return;

    const work = new Promise<void>(resolve => {
      try {
        const tx = db.transaction(STORE, 'readwrite');
        tx.objectStore(STORE).put({ value, timestamp: Date.now(), ttl }, key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => {
          console.warn(`Failed to set IndexedDB key "${key}":`, tx.error);
          resolve();
        };
        tx.onabort = () => resolve();
      } catch (err) {
        console.warn(`Failed to set IndexedDB key "${key}":`, err);
        resolve();
      }
    });
    return withTimeout(work, OP_TIMEOUT_MS, undefined, `writing "${key}"`);
  }

  async delete(key: string): Promise<void> {
    const db = await this.open();
    if (!db) return;

    const work = new Promise<void>(resolve => {
      try {
        const tx = db.transaction(STORE, 'readwrite');
        tx.objectStore(STORE).delete(key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => {
          console.warn(`Failed to delete IndexedDB key "${key}":`, tx.error);
          resolve();
        };
        tx.onabort = () => resolve();
      } catch (err) {
        console.warn(`Failed to delete IndexedDB key "${key}":`, err);
        resolve();
      }
    });
    return withTimeout(work, OP_TIMEOUT_MS, undefined, `deleting "${key}"`);
  }
}

export const idb = new IndexedDBHelper();
