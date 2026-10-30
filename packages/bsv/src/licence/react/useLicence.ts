// What an app reads of the licence: useLicence() is 'licensed', 'unlicensed' or 'checking'. The check behind it is the one
// LicenceProvider runs (useLicenceCheck). Lifted from Lampas's gate/useLicenceCheck.ts and licenceContext.ts.
import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { licenceStatus, type LicenceOptions, type LicenceStatus } from '../licence.js';
import { DEFAULT_LICENCE_GRACE_MS, DEFAULT_LICENCE_STORAGE_KEY, defaultStorage, licenceCache, type KeyValueStorage } from './cache.js';

/** 'licensed': the chain, or a held answer inside the grace, says so. 'checking': no answer yet, or a mint still being indexed.
 * 'unlicensed': no licence, a revoked one, or no answer and no grace. */
export type LicenceState = 'licensed' | 'unlicensed' | 'checking';

export const LicenceContext = createContext<LicenceState>('unlicensed');

/** The licence state. With no LicenceProvider above it, 'unlicensed': no answer is no. */
export function useLicence(): LicenceState {
  return useContext(LicenceContext);
}

export interface LicenceCheckOptions {
  /** The key whose licence is asked about (66 hex characters, compressed). */
  publicKeyHex: string;
  /** Asks the chain about a key. Give this, or `issuers` and `collection` for the kit's own lookup. Tests pass a stub. */
  check?: (publicKeyHex: string) => Promise<LicenceStatus>;
  /** The issuer keys whose mints count (see licence.licenceStatus). Used when `check` is not given. */
  issuers?: readonly string[];
  /** The licence collection to look for. Used when `check` is not given. */
  collection?: string | readonly string[];
  /** The chain reader and transaction cache for the kit's own lookup. */
  reader?: LicenceOptions['reader'];
  txCache?: LicenceOptions['txCache'];
  /** Where the last 'held' answer is kept; defaults to localStorage. With none, nothing is kept. */
  storage?: KeyValueStorage;
  /** The key in `storage`; defaults to 'bsv-kit.licence'. */
  storageKey?: string;
  /** How long a held answer is trusted with the door down; defaults to 24 hours. */
  graceMs?: number;
  now?: () => number;
  /** The wait before asking again while a licence is still being indexed; defaults to 15 s. */
  retryMs?: number;
}

type VisibilityDocument = {
  visibilityState?: string;
  addEventListener(type: 'visibilitychange', listener: () => void): void;
  removeEventListener(type: 'visibilitychange', listener: () => void): void;
};

/** Asks the chain whether the key holds a licence and keeps the answer. A 'held' answer is remembered for the grace, so an
 * offline open or a flaky lookup does not lose the licence; none and revoked end it at once. Checks on open and on coming
 * back into view; 'indexing' (a mint still being indexed) stays 'checking' and retries. */
export function useLicenceCheck(options: LicenceCheckOptions): LicenceState {
  const {
    publicKeyHex,
    check,
    issuers,
    collection,
    reader,
    txCache,
    storage = defaultStorage(),
    storageKey = DEFAULT_LICENCE_STORAGE_KEY,
    graceMs = DEFAULT_LICENCE_GRACE_MS,
    now = Date.now,
    retryMs = 15_000,
  } = options;
  // The latest of the things an app tends to pass inline (a lambda, an array): read when a check runs, so a new one on each render does not ask the chain again.
  const latest = useRef({ check, issuers, collection, reader, txCache, now });
  latest.current = { check, issuers, collection, reader, txCache, now };
  const issuersKey = issuers?.join(',');
  const collectionKey = typeof collection === 'string' ? collection : collection?.join(',');
  const cache = useMemo(() => licenceCache(storage, storageKey, graceMs), [storage, storageKey, graceMs]);
  // A held answer still inside the grace is licensed at once; the check below then confirms or ends it.
  const [state, setState] = useState<LicenceState>(() => (cache.withinGrace(publicKeyHex, now()) ? 'licensed' : 'checking'));

  useEffect(() => {
    let live = true;
    let seq = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function run(): Promise<void> {
      const mine = ++seq;
      clearTimeout(timer);
      const { check, issuers, collection, reader, txCache, now } = latest.current;
      let status: LicenceStatus;
      try {
        if (check) status = await check(publicKeyHex);
        else if (issuers && collection) status = await licenceStatus(publicKeyHex, collection, { issuers, reader, txCache, now });
        else throw new Error('LicenceProvider needs a check, or issuers and a collection');
      } catch {
        if (!live || mine !== seq) return;
        setState(cache.withinGrace(publicKeyHex, latest.current.now()) ? 'licensed' : 'unlicensed');
        return;
      }
      if (!live || mine !== seq) return;
      if (status.state === 'held') {
        cache.remember(publicKeyHex, latest.current.now(), status.issuer?.toLowerCase());
        setState('licensed');
      } else if (status.state === 'indexing') {
        setState('checking');
        timer = setTimeout(() => void run(), retryMs);
      } else {
        cache.forget();
        setState('unlicensed');
      }
    }

    const doc = (globalThis as { document?: VisibilityDocument }).document;
    const onVisible = () => {
      if (doc?.visibilityState !== 'hidden') void run();
    };
    doc?.addEventListener('visibilitychange', onVisible);
    void run();
    return () => {
      live = false;
      clearTimeout(timer);
      doc?.removeEventListener('visibilitychange', onVisible);
    };
  }, [publicKeyHex, issuersKey, collectionKey, cache, retryMs]);

  return state;
}
