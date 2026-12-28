import { afterEach, describe, expect, it, vi } from 'vitest';
import { door } from 'bsv-kit/bsv';
import { grist } from '../src/index.js';
import { fetchMill } from '../src/mill.js';
import { BASE, MILL, PHONE_KEY, fakeBackend, stalledBody } from './support/backend.js';

const INPUT = { schemaVersion: '1.1', requestType: 'sweep' };
const SEND = { app: 'cairn', kind: 'sweep', v: '1.1', input: INPUT };

function setup() {
  const backend = fakeBackend();
  const d = new door.Door({ baseUrl: BASE, key: PHONE_KEY, fetch: backend.fetch });
  return { backend, d };
}

describe('createMill: the gate', () => {
  it('with isAllowed false, send throws NotAllowed and the fake Postern receives nothing; with true, the same call reaches it', async () => {
    const { backend, d } = setup();
    let allowed = false;
    const mill = grist.createMill({ door: d, key: PHONE_KEY, isAllowed: () => allowed });
    await expect(mill.send(SEND)).rejects.toBeInstanceOf(grist.NotAllowed);
    expect(backend.seen).toEqual([]);
    allowed = true;
    const sent = await mill.send(SEND);
    expect(sent.mill).toBe(MILL.publicKeyHex);
    expect(backend.seen.some((s) => s.method === 'POST' && s.path === '/messages')).toBe(true);
  });

  it('the error carries a reason, "checking" or "unlicensed", and one plain line for the screen', async () => {
    const { backend, d } = setup();
    let state: 'checking' | 'unlicensed' | 'licensed' = 'checking';
    const mill = grist.createMill({ door: d, key: PHONE_KEY, licence: () => state });
    const checking = await mill.send(SEND).catch((e: unknown) => e);
    expect(checking).toBeInstanceOf(grist.NotAllowed);
    expect((checking as grist.NotAllowed).reason).toBe('checking');
    expect((checking as grist.NotAllowed).message).toMatch(/checking/i);
    state = 'unlicensed';
    const unlicensed = (await mill.send(SEND).catch((e: unknown) => e)) as grist.NotAllowed;
    expect(unlicensed.reason).toBe('unlicensed');
    expect(unlicensed.message).not.toBe((checking as grist.NotAllowed).message);
    expect(unlicensed.name).toBe('NotAllowed');
    expect(backend.seen).toEqual([]);
    state = 'licensed';
    await mill.send(SEND);
    expect(backend.seen.length).toBeGreaterThan(0);
  });

  it('a boolean isAllowed that is false is "unlicensed"', async () => {
    const { d } = setup();
    const mill = grist.createMill({ door: d, key: PHONE_KEY, isAllowed: () => false });
    const err = (await mill.send(SEND).catch((e: unknown) => e)) as grist.NotAllowed;
    expect(err.reason).toBe('unlicensed');
  });

  it('read and wait are gated too, and pass through when allowed', async () => {
    const { backend, d } = setup();
    let allowed = true;
    const mill = grist.createMill({ door: d, key: PHONE_KEY, isAllowed: () => allowed });
    const sent = await mill.send(SEND);
    backend.reply({ re: sent.txid, status: 'answered', answer: { ok: 1 }, grind: { app: 'cairn', kind: 'sweep', v: '1.1' } });
    const before = backend.seen.length;
    allowed = false;
    await expect(mill.read(sent.txid, { since: 0, mill: sent.mill })).rejects.toBeInstanceOf(grist.NotAllowed);
    await expect(mill.wait(sent.txid, { mill: sent.mill })).rejects.toBeInstanceOf(grist.NotAllowed);
    expect(backend.seen.length).toBe(before);
    allowed = true;
    const page = await mill.read(sent.txid, { since: 0, mill: sent.mill });
    expect(page.answer?.status).toBe('answered');
    const answer = await mill.wait(sent.txid, { mill: sent.mill, intervalMs: 1 });
    expect(answer.re).toBe(sent.txid);
  });

  it('a wait is gated at every page: it stops with NotAllowed when the licence goes while it polls', async () => {
    const { d } = setup();
    let checks = 0;
    const mill = grist.createMill({ door: d, key: PHONE_KEY, isAllowed: () => ++checks <= 3 });
    const sent = await mill.send(SEND); // check 1
    await expect(mill.wait(sent.txid, { mill: sent.mill, intervalMs: 1 })).rejects.toBeInstanceOf(grist.NotAllowed); // no answer: pages until check 4
  });
});

describe('createMill: wait starts from the grist (mw-026yqg.5)', () => {
  it('reads from the grist\'s seq, not from 0, however many older answers the key holds', async () => {
    const { backend, d } = setup();
    const mill = grist.createMill({ door: d, key: PHONE_KEY, isAllowed: () => true });
    const sent = await mill.send(SEND);
    const sentSeq = 51;
    backend.records = [
      ...Array.from({ length: 50 }, (_, i) => ({ seq: i + 1, txid: `direct:${String(i + 1).padStart(64, '0')}`, class: 'message', to: 'x', from: 'y', ct: 'z' })),
      { seq: sentSeq, txid: sent.txid, class: 'grist', to: sent.mill, from: 'y', ct: 'z' },
    ];
    backend.reply({ re: sent.txid, status: 'answered', answer: { ok: 1 }, grind: { app: 'cairn', kind: 'sweep', v: '1.1' } });
    const answer = await mill.wait(sent.txid, { mill: sent.mill, intervalMs: 1 });
    expect(answer.re).toBe(sent.txid);
    const reads = backend.seen.filter((s) => s.path.startsWith('/messages?since=')).map((s) => s.path);
    expect(reads).toEqual([`/messages?since=${sentSeq}`]);
  });

  it('takes the seq from the caller when it has it, and looks nothing up', async () => {
    const { backend, d } = setup();
    const mill = grist.createMill({ door: d, key: PHONE_KEY, isAllowed: () => true });
    const sent = await mill.send(SEND);
    backend.reply({ re: sent.txid, status: 'answered', answer: { ok: 1 }, grind: { app: 'cairn', kind: 'sweep', v: '1.1' } });
    await mill.wait(sent.txid, { mill: sent.mill, intervalMs: 1, seq: 0 });
    expect(backend.seen.some((s) => s.path.startsWith('/messages?txid='))).toBe(false);
  });
});

describe('fetchMill: a /me body that never finishes (mw-k8ndoj1)', () => {
  afterEach(() => vi.useRealTimers());

  it('is an ApiTimeoutError after the limit, with nothing sent', async () => {
    vi.useFakeTimers();
    const backend = fakeBackend();
    let signal: AbortSignal | undefined;
    const fetchImpl = ((input: string | URL, init?: RequestInit) => {
      if (!String(input).endsWith('/api/me')) return backend.fetch(input, init);
      signal = init?.signal ?? undefined;
      return Promise.resolve(stalledBody(init));
    }) as typeof fetch;
    const d = new door.Door({ baseUrl: BASE, key: PHONE_KEY, fetch: fetchImpl });
    let outcome: unknown = 'pending';
    void fetchMill(d).then(
      (v) => (outcome = v),
      (e: unknown) => (outcome = e),
    );
    await vi.advanceTimersByTimeAsync(door.API_TIMEOUT_MS - 1);
    expect(outcome).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toBeInstanceOf(door.ApiTimeoutError);
    expect((outcome as InstanceType<typeof door.ApiTimeoutError>).sent).toBe(false);
    expect(signal?.aborted).toBe(true);
  });
});

describe('fetchMill: a /me that fails (mw-dav23jp)', () => {
  it('throws with the status and aborts the request whose body it never reads', async () => {
    const backend = fakeBackend();
    let signal: AbortSignal | undefined;
    const fetchImpl = ((input: string | URL, init?: RequestInit) => {
      if (!String(input).endsWith('/api/me')) return backend.fetch(input, init);
      signal = init?.signal ?? undefined;
      return Promise.resolve(stalledBody(init, 500));
    }) as typeof fetch;
    const d = new door.Door({ baseUrl: BASE, key: PHONE_KEY, fetch: fetchImpl });
    await expect(fetchMill(d)).rejects.toThrow('500 to /api/me');
    expect(signal?.aborted).toBe(true);
  });
});

describe('fetchMill: a /me body that breaks part way (mw-l4ru9j1)', () => {
  it('is a BackendUnreachableError, with the cause kept', async () => {
    const backend = fakeBackend();
    const broken = new TypeError('terminated');
    const fetchImpl = ((input: string | URL, init?: RequestInit) => {
      if (!String(input).endsWith('/api/me')) return backend.fetch(input, init);
      return Promise.resolve(new Response(new ReadableStream({ start: (c) => c.error(broken) }), { status: 200 }));
    }) as typeof fetch;
    const d = new door.Door({ baseUrl: BASE, key: PHONE_KEY, fetch: fetchImpl });
    const error = await fetchMill(d).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(door.BackendUnreachableError);
    expect((error as Error).cause).toBe(broken);
  });
});
