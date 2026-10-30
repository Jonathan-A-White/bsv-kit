// @vitest-environment jsdom
// The React layer over the licence reader (mw-mr4xgrw.1): LicenceProvider, useLicence, useAiAllowed.
import { PrivateKey } from '@bsv/sdk';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { licence } from '../src/index.js';
import { LicenceProvider, useAiAllowed, useLicence } from '../src/react.js';

type Status = licence.LicenceStatus;
const KEY = '02' + 'ab'.repeat(32);
const HOUR = 60 * 60 * 1000;
const NOW = Date.parse('2026-10-30T12:00:00Z');
const CACHE_KEY = 'bsv-kit.licence';

const held: Status = { state: 'held', outpoint: { txid: 'a'.repeat(64), vout: 0 }, collection: 'c', checkedAt: '2026-10-30T12:00:00Z' };
const none: Status = { state: 'none', checkedAt: '2026-10-30T12:00:00Z' };
const revoked: Status = { state: 'revoked', outpoint: { txid: 'a'.repeat(64), vout: 0 }, collection: 'c', issuer: 'ff', checkedAt: '2026-10-30T12:00:00Z' };
const indexing: Status = { state: 'indexing', txid: 'b'.repeat(64), broadcastAt: '2026-10-30T11:59:00Z', checkedAt: '2026-10-30T12:00:00Z' };

function Probe() {
  const state = useLicence();
  const ai = useAiAllowed();
  return (
    <p data-testid="probe">
      {state} ai:{String(ai)}
    </p>
  );
}

// The kit is typed without the DOM lib; the jsdom this test runs in supplies these.
const dom = globalThis as unknown as {
  localStorage: { getItem(k: string): string | null; setItem(k: string, v: string): void; clear(): void };
  document: { dispatchEvent(e: unknown): boolean };
  Event: new (type: string) => unknown;
};
const localStorage = dom.localStorage;
const read = () => (screen.getByTestId('probe') as unknown as { textContent: string }).textContent;
const cache = (agoMs: number, publicKeyHex = KEY) =>
  localStorage.setItem(CACHE_KEY, JSON.stringify({ publicKeyHex, at: NOW - agoMs }));

/** Renders the provider over a fake door; resolves what the first check settles to. */
async function open(check: (key: string) => Promise<Status>, extra: Record<string, unknown> = {}) {
  render(
    <LicenceProvider publicKeyHex={KEY} check={check} now={() => NOW} {...extra}>
      <Probe />
    </LicenceProvider>,
  );
}
const settle = () => act(async () => {});

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('LicenceProvider over a fake door', () => {
  it('reads licensed when the door says held, and keeps the answer', async () => {
    await open(async () => held);
    await settle();
    expect(read()).toBe('licensed ai:true');
    expect(JSON.parse(localStorage.getItem(CACHE_KEY) ?? 'null')).toMatchObject({ publicKeyHex: KEY, at: NOW });
  });

  it('reads unlicensed when the door says none, and forgets a kept answer', async () => {
    cache(HOUR);
    await open(async () => none);
    await settle();
    expect(read()).toBe('unlicensed ai:false');
    expect(localStorage.getItem(CACHE_KEY)).toBeNull();
  });

  it('reads unlicensed when the licence was revoked', async () => {
    await open(async () => revoked);
    await settle();
    expect(read()).toBe('unlicensed ai:false');
  });

  it('reads licensed from a 24 h old kept answer with the door down', async () => {
    cache(24 * HOUR);
    await open(async () => Promise.reject(new Error('door down')));
    // licensed at once, before the check has answered, and still after it failed
    expect(read()).toBe('licensed ai:true');
    await settle();
    expect(read()).toBe('licensed ai:true');
  });

  it('reads checking, then unlicensed, from a 25 h old kept answer with the door down', async () => {
    cache(25 * HOUR);
    await open(async () => Promise.reject(new Error('door down')));
    expect(read()).toBe('checking ai:false');
    await settle();
    expect(read()).toBe('unlicensed ai:false');
  });

  it('ignores a kept answer for another key', async () => {
    cache(HOUR, '03' + 'cd'.repeat(32));
    await open(async () => Promise.reject(new Error('door down')));
    expect(read()).toBe('checking ai:false');
    await settle();
    expect(read()).toBe('unlicensed ai:false');
  });

  it('reads unlicensed when there is no kept answer and the door is down', async () => {
    await open(async () => Promise.reject(new Error('door down')));
    expect(read()).toBe('checking ai:false');
    await settle();
    expect(read()).toBe('unlicensed ai:false');
  });

  it('keeps checking while a mint is still being indexed, and asks again', async () => {
    vi.useFakeTimers();
    const answers: Status[] = [indexing, held];
    const check = vi.fn(async () => answers.shift() ?? held);
    await open(check, { retryMs: 5_000 });
    await settle();
    expect(read()).toBe('checking ai:false');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(check).toHaveBeenCalledTimes(2);
    expect(read()).toBe('licensed ai:true');
  });

  it('asks again when the page comes back into view', async () => {
    const check = vi.fn(async () => held);
    await open(check);
    await settle();
    expect(check).toHaveBeenCalledTimes(1);
    await act(async () => {
      dom.document.dispatchEvent(new dom.Event('visibilitychange'));
    });
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('takes its storage and grace from props', async () => {
    const items = new Map<string, string>();
    const storage = {
      getItem: (k: string) => items.get(k) ?? null,
      setItem: (k: string, v: string) => void items.set(k, v),
      removeItem: (k: string) => void items.delete(k),
    };
    items.set('mine', JSON.stringify({ publicKeyHex: KEY, at: NOW - 2 * HOUR }));
    await open(async () => Promise.reject(new Error('door down')), { storage, storageKey: 'mine', graceMs: HOUR });
    expect(read()).toBe('checking ai:false');
    await settle();
    expect(read()).toBe('unlicensed ai:false');
  });

  it('asks licenceStatus itself when given an issuer and a collection', async () => {
    const reader = {
      getAddressHistory: vi.fn(async () => []),
      getTransactionHex: vi.fn(async () => {
        throw new Error('no transactions');
      }),
    };
    const real = PrivateKey.fromRandom().toPublicKey().toString();
    render(
      <LicenceProvider publicKeyHex={real} issuers={[real]} collection="c" reader={reader} now={() => NOW}>
        <Probe />
      </LicenceProvider>,
    );
    await settle();
    expect(reader.getAddressHistory).toHaveBeenCalled();
    expect(read()).toBe('unlicensed ai:false');
  });
});

describe('useAiAllowed', () => {
  it('is false while the check is out, and true only once licensed', async () => {
    let answer: (s: Status) => void = () => {};
    await open(() => new Promise<Status>((resolve) => (answer = resolve)));
    expect(read()).toBe('checking ai:false');
    await act(async () => answer(held));
    expect(read()).toBe('licensed ai:true');
  });

  it('is false with no provider: no answer is no', () => {
    render(<Probe />);
    expect(read()).toBe('unlicensed ai:false');
  });
});
