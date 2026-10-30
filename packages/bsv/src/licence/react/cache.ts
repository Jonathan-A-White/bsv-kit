// The last 'held' answer, so an open inside the grace still reads licensed with the door down or slow.
// Lifted from Lampas's services/licenceCache.ts. The storage is any localStorage-shaped object; the app's own is the default.

/** What this layer needs of a Storage (localStorage has it). */
export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** 24 hours: how long a 'held' answer is trusted when the door cannot be reached. */
export const DEFAULT_LICENCE_GRACE_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_LICENCE_STORAGE_KEY = 'bsv-kit.licence';

/** The browser's localStorage when there is one (a lookup that survives a locked-down or absent one), else none. */
export function defaultStorage(): KeyValueStorage | undefined {
  try {
    return (globalThis as { localStorage?: KeyValueStorage }).localStorage ?? undefined;
  } catch {
    return undefined;
  }
}

interface Held {
  publicKeyHex: string;
  /** Epoch ms of the check that said held. */
  at: number;
  /** The issuer key (lowercase hex) that signed the mint, when the check said. */
  issuer?: string;
}

export interface LicenceCache {
  /** Keeps a 'held' answer for this key. */
  remember(publicKeyHex: string, now: number, issuer?: string): void;
  /** Drops the kept answer: none and revoked end a licence at once. */
  forget(): void;
  /** True when this key was found holding a licence within the grace. */
  withinGrace(publicKeyHex: string, now: number): boolean;
  /** Who signed the mint of the licence this key was last found holding, if the check said. */
  issuer(publicKeyHex: string): string | undefined;
}

export function licenceCache(storage: KeyValueStorage | undefined, key: string, graceMs: number): LicenceCache {
  const read = (): Held | null => {
    try {
      return JSON.parse(storage?.getItem(key) ?? 'null') as Held | null;
    } catch {
      return null;
    }
  };
  return {
    remember(publicKeyHex, now, issuer) {
      const held: Held = { publicKeyHex, at: now, ...(issuer ? { issuer } : {}) };
      try {
        storage?.setItem(key, JSON.stringify(held));
      } catch {
        // storage full or refused: the answer is just not kept
      }
    },
    forget() {
      try {
        storage?.removeItem(key);
      } catch {
        // nothing to forget
      }
    },
    withinGrace(publicKeyHex, now) {
      const held = read();
      return !!held && held.publicKeyHex === publicKeyHex && now - held.at >= 0 && now - held.at <= graceMs;
    },
    issuer(publicKeyHex) {
      const held = read();
      return held && held.publicKeyHex === publicKeyHex && typeof held.issuer === 'string' ? held.issuer : undefined;
    },
  };
}
