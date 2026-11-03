import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import type { AesKey } from '../src/vault/wrap.js';
import { afterEach, describe, expect, it } from 'vitest';
import { vault } from '../src/index.js';

const { createKeySession, indexedDbSessionStore, defaultSessionStore, SESSION_MS } = vault;

type Factory = vault.IdbFactory;
const fresh = (): Factory => new IDBFactory() as unknown as Factory;

const KEY = new Uint8Array(Array.from({ length: 32 }, (_, i) => i + 1));

afterEach(() => {
  // A fresh database for each test.
  (globalThis as unknown as { indexedDB: unknown }).indexedDB = new IDBFactory();
});

function sessionOver(factory: Factory, clock: { now: number }) {
  return createKeySession({ store: indexedDbSessionStore({ factory }), now: () => clock.now });
}

describe('the IndexedDB session store', () => {
  it('gives the key back to a new session over the same store within the day', async () => {
    const factory = fresh();
    const clock = { now: 1_000_000 };
    await sessionOver(factory, clock).setKey(KEY);
    clock.now += SESSION_MS - 1;
    const relaunched = sessionOver(factory, clock);
    expect(relaunched.getKey()).toBeNull();
    expect(await relaunched.resume()).toBe(true);
    expect(relaunched.getKey()).toEqual(KEY);
  });

  it('gives null after expiresAt and clears the row', async () => {
    const factory = fresh();
    const clock = { now: 1_000_000 };
    await sessionOver(factory, clock).setKey(KEY);
    clock.now += SESSION_MS;
    const store = indexedDbSessionStore({ factory });
    const later = createKeySession({ store, now: () => clock.now });
    expect(await later.resume()).toBe(false);
    expect(await store.get()).toBeNull();
  });

  it('forgets the key when the session is locked', async () => {
    const factory = fresh();
    const clock = { now: 1_000_000 };
    const session = sessionOver(factory, clock);
    await session.setKey(KEY);
    await session.lock();
    expect(await sessionOver(factory, clock).resume()).toBe(false);
    expect(await indexedDbSessionStore({ factory }).get()).toBeNull();
  });

  it('clear() on the store forgets the row', async () => {
    const factory = fresh();
    const store = indexedDbSessionStore({ factory });
    await createKeySession({ store }).setKey(KEY);
    expect(await store.get()).not.toBeNull();
    await store.clear();
    expect(await store.get()).toBeNull();
  });

  it('never keeps the key readable: the ciphertext hides the bytes and the device key is not extractable', async () => {
    const factory = fresh();
    const store = indexedDbSessionStore({ factory });
    await createKeySession({ store }).setKey(KEY);
    const row = (await store.get())!;
    const bytes = Array.from(new Uint8Array(row.ciphertext)).join(',');
    expect(bytes).not.toContain(Array.from(KEY).join(','));
    expect(row.deviceKey.extractable).toBe(false);
    await expect(crypto.subtle.exportKey('raw', row.deviceKey as AesKey)).rejects.toThrow();
    // Nothing in the row is a string that carries the key.
    const hex = Array.from(KEY, (b) => b.toString(16).padStart(2, '0')).join('');
    expect(JSON.stringify({ iv: Array.from(row.iv), expiresAt: row.expiresAt })).not.toContain(hex);
  });
});

describe('createKeySession with no store', () => {
  it('uses IndexedDB when it exists: a second session resumes the key', async () => {
    const clock = { now: 1_000_000 };
    await createKeySession({ now: () => clock.now }).setKey(KEY);
    const relaunched = createKeySession({ now: () => clock.now + 60_000 });
    expect(await relaunched.resume()).toBe(true);
    expect(relaunched.getKey()).toEqual(KEY);
  });

  it('is memory-only when there is no indexedDB', async () => {
    delete (globalThis as unknown as { indexedDB?: unknown }).indexedDB;
    expect(defaultSessionStore()).toBeUndefined();
    const session = createKeySession();
    await session.setKey(KEY);
    expect(session.getKey()).toEqual(KEY);
    expect(await createKeySession().resume()).toBe(false);
  });

  it('is memory-only when the app opts out with store: null', async () => {
    await createKeySession({ store: null }).setKey(KEY);
    expect(await createKeySession().resume()).toBe(false);
  });

  it('falls back to memory, without throwing, when IndexedDB cannot keep a CryptoKey', async () => {
    // A browser whose object stores refuse the structured clone of a CryptoKey: put throws DataCloneError.
    const refusing = {
      open: () => {
        const db = new Proxy({}, {
          get: (_t, prop) => {
            if (prop === 'transaction') {
              return () => {
                throw new DOMException('cannot clone a CryptoKey', 'DataCloneError');
              };
            }
            return undefined;
          },
        });
        const fake = { result: db, error: null, onsuccess: null as null | (() => void), onerror: null, onupgradeneeded: null };
        queueMicrotask(() => fake.onsuccess?.());
        return fake;
      },
    } as unknown as Factory;
    const store = indexedDbSessionStore({ factory: refusing });
    const session = createKeySession({ store });
    await expect(session.setKey(KEY)).resolves.toBeUndefined();
    expect(session.getKey()).toEqual(KEY);
    expect(await session.resume()).toBe(true);
  });

  it('falls back to memory when IndexedDB will not open', async () => {
    const broken = {
      open: () => {
        throw new Error('blocked');
      },
    } as unknown as Factory;
    const session = createKeySession({ store: indexedDbSessionStore({ factory: broken }) });
    await expect(session.setKey(KEY)).resolves.toBeUndefined();
    expect(session.getKey()).toEqual(KEY);
    expect(await session.resume()).toBe(true);
  });
});
