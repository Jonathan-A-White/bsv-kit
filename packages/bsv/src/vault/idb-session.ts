// The IndexedDB SessionStore: where the day's wrapped key is kept across relaunches. IndexedDB
// (unlike a string store) stores a CryptoKey by structured clone, so the non-extractable device key
// is kept without ever being readable. Lifted from Postern's sessionRepo (one row, 'daily').
// The libraries have no DOM typings and reach for no page global: the factory is found on globalThis, and the few
// IndexedDB shapes used are declared here.
import type { PersistedSession, SessionStore } from './session.js';

interface IdbRequest<T> {
  result: T;
  error: unknown;
  onsuccess: (() => void) | null;
  onerror: (() => void) | null;
}
interface IdbOpenRequest extends IdbRequest<IdbDatabase> {
  onupgradeneeded: (() => void) | null;
}
interface IdbTransaction {
  objectStore(name: string): IdbObjectStore;
  oncomplete: (() => void) | null;
  onerror: (() => void) | null;
  onabort: (() => void) | null;
  error: unknown;
}
interface IdbObjectStore {
  put(value: unknown, key: string): IdbRequest<unknown>;
  get(key: string): IdbRequest<unknown>;
  delete(key: string): IdbRequest<unknown>;
}
interface IdbDatabase {
  createObjectStore(name: string): unknown;
  transaction(name: string, mode: 'readonly' | 'readwrite'): IdbTransaction;
  close(): void;
  onversionchange: (() => void) | null;
}
/** The part of IDBFactory the store uses. */
export interface IdbFactory {
  open(name: string, version?: number): IdbOpenRequest;
}

export interface IndexedDbSessionStoreOptions {
  /** The IDBFactory. Defaults to the page's `indexedDB`. */
  factory?: IdbFactory;
  /** The database's name. Defaults to 'bsv-kit-session'. */
  name?: string;
}

const STORE = 'session';
const ROW = 'daily';

/** The page's IndexedDB, or undefined when there is none (a test run, a locked-down browser). */
function pageFactory(): IdbFactory | undefined {
  return (globalThis as { indexedDB?: IdbFactory }).indexedDB ?? undefined;
}

/** A SessionStore over IndexedDB: one row, the key wrapped with a non-extractable device key. Opens the database on first use; every method rejects when IndexedDB is unavailable or refuses a CryptoKey, which createKeySession turns into a memory-only session. */
export function indexedDbSessionStore(options: IndexedDbSessionStoreOptions = {}): SessionStore {
  const name = options.name ?? 'bsv-kit-session';
  let opened: Promise<IdbDatabase> | null = null;

  function open(): Promise<IdbDatabase> {
    if (opened) return opened;
    const attempt = new Promise<IdbDatabase>((resolve, reject) => {
      const factory = options.factory ?? pageFactory();
      if (!factory) throw new Error('no IndexedDB');
      const request = factory.open(name, 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore(STORE);
      };
      request.onsuccess = () => {
        const db = request.result;
        // Another tab upgrading the database: let go, and open afresh next time.
        db.onversionchange = () => {
          db.close();
          opened = null;
        };
        resolve(db);
      };
      request.onerror = () => reject(request.error ?? new Error('IndexedDB would not open'));
    });
    opened = attempt;
    attempt.catch(() => {
      if (opened === attempt) opened = null;
    });
    return attempt;
  }

  async function run<T>(mode: 'readonly' | 'readwrite', act: (store: IdbObjectStore) => IdbRequest<T>): Promise<T> {
    const db = await open();
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const request = act(tx.objectStore(STORE));
      let result: T;
      request.onsuccess = () => {
        result = request.result;
        if (mode === 'readonly') resolve(result);
      };
      request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
      // A write is kept only once its transaction has committed.
      if (mode === 'readwrite') tx.oncomplete = () => resolve(result);
    });
  }

  return {
    async save(row: PersistedSession): Promise<void> {
      await run('readwrite', (s) => s.put(row, ROW));
    },
    async get(): Promise<PersistedSession | null> {
      const row = await run('readonly', (s) => s.get(ROW));
      return (row as PersistedSession | undefined) ?? null;
    },
    async clear(): Promise<void> {
      await run('readwrite', (s) => s.delete(ROW));
    },
  };
}

/** The store createKeySession uses when given none: IndexedDB when the browser has it, else undefined (memory only). */
export function defaultSessionStore(): SessionStore | undefined {
  return pageFactory() ? indexedDbSessionStore() : undefined;
}
