import { createHash } from 'node:crypto';
import { PrivateKey, PublicKey, Signature } from '@bsv/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { door } from '../src/index.js';
import fixture from './fixtures/postern-door.json' with { type: 'json' };

const { Door, ApiTimeoutError, BackendUnreachableError, RefusedError, NoLicenceError, LEGACY, API_TIMEOUT_MS, NONCE_SHAPE, isPermanentRefusal, withTimeout } = door;

const fromHex = (h: string): Uint8Array => new Uint8Array(Buffer.from(h, 'hex'));
const KEY = fromHex(fixture.keyHex);
const BASE = 'https://backend.example';

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const challenge = (nonce = fixture.nonce): Response => json({ nonce });
const refusal = (reason?: string): Response => json({ error: 'refused', ...(reason ? { reason } : {}) }, 401);
const isChallenge = (url: string | URL): boolean => String(url).endsWith('/api/challenge');
const hangs = (): Promise<Response> => new Promise<Response>(() => {});

type Fetch = typeof fetch;
const asFetch = (f: unknown): Fetch => f as Fetch;
const callsOf = (f: { mock: { calls: unknown[][] } }): [string | URL, RequestInit | undefined][] => f.mock.calls as [string | URL, RequestInit | undefined][];

const bodyOf = (c: { body?: string; bodyHex?: string }): string | Uint8Array | undefined =>
  c.bodyHex !== undefined ? fromHex(c.bodyHex) : c.body;

describe('Door.fetch: the signed header', () => {
  // Vectors made by Postern's own apiFetch (src/services/apiAuth.ts, Postern2): scripts/postern-door-fixture.ts.
  for (const c of fixture.cases) {
    it(`is, byte for byte, the header Postern makes for the same key, nonce and request: ${c.name}`, async () => {
      const fetchImpl = vi.fn(async (url: string | URL) => (isChallenge(url) ? challenge() : json({})));
      const d = new Door({ baseUrl: BASE, key: KEY, fetch: asFetch(fetchImpl) });
      await d.fetch(c.path, c.method === 'GET' ? undefined : { method: c.method, body: bodyOf(c) });
      const sent = callsOf(fetchImpl).map(([url, init]) => ({
        url: String(url),
        method: init?.method ?? 'GET',
        authorization: new Headers(init?.headers).get('Authorization'),
      }));
      // The fixture's urls are Postern's, whose api base is "/api"; here the base is the backend's.
      expect(sent.map((r) => ({ ...r, url: r.url.replace(BASE, '') }))).toEqual(c.requests);
      expect(sent[1].authorization).toBe(c.authorization);
      expect(sent[1].authorization?.startsWith('Postern2 ')).toBe(true);
    });
  }

  it('carries a signature the backend can verify over the v2 message, for a GET and a POST with a body', async () => {
    const key = PrivateKey.fromRandom();
    const seen: { authorization: string; method: string; url: string }[] = [];
    const fetchImpl = vi.fn(async (url: string | URL, init?: RequestInit) => {
      if (isChallenge(url)) return challenge();
      seen.push({ authorization: new Headers(init?.headers).get('Authorization') ?? '', method: init?.method ?? 'GET', url: String(url) });
      return json({});
    });
    const d = new Door({ baseUrl: BASE, key: new Uint8Array(Buffer.from(key.toHex(), 'hex')), fetch: asFetch(fetchImpl) });
    await d.fetch('/x?a=1&b=%20');
    await d.fetch('/y', { method: 'post', body: '{"k":"v"}' });
    const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
    const expected = [
      ['GET', '/api/x?a=1&b=%20', sha('')],
      ['POST', '/api/y', sha('{"k":"v"}')],
    ];
    seen.forEach((s, i) => {
      const [, pub, nonce, sig] = s.authorization.match(/^Postern2 ([0-9a-f]+):([0-9a-f]+):([0-9a-f]+)$/)!;
      expect(pub).toBe(key.toPublicKey().toString());
      const [method, target, bodyHash] = expected[i];
      const message = `postern-v2\n${method}\n${target}\n${bodyHash}\n${nonce}`;
      expect(PublicKey.fromString(pub).verify(message, Signature.fromDER(sig, 'hex'))).toBe(true);
      // A v1 proof (the nonce alone) is not what is signed.
      expect(PublicKey.fromString(pub).verify(nonce, Signature.fromDER(sig, 'hex'))).toBe(false);
    });
  });

  it('never sends the v1 scheme, on a first try or a retry', async () => {
    let challenges = 0;
    const auths: string[] = [];
    const fetchImpl = vi.fn(async (url: string | URL, init?: RequestInit) => {
      if (isChallenge(url)) return challenge(String(++challenges).repeat(64));
      auths.push(new Headers(init?.headers).get('Authorization') ?? '');
      return auths.length === 1 ? refusal('nonce') : json({});
    });
    await new Door({ baseUrl: BASE, key: KEY, fetch: asFetch(fetchImpl) }).fetch('/a', { method: 'POST', body: 'x' });
    expect(auths).toHaveLength(2);
    for (const a of auths) expect(a.startsWith('Postern2 ')).toBe(true);
  });

  it('signs the same body hash on the retry, with a fresh nonce', async () => {
    let challenges = 0;
    const auths: string[] = [];
    const fetchImpl = vi.fn(async (url: string | URL, init?: RequestInit) => {
      if (isChallenge(url)) return challenge(String(++challenges).repeat(64));
      auths.push(new Headers(init?.headers).get('Authorization') ?? '');
      return auths.length === 1 ? refusal('nonce') : json({});
    });
    await new Door({ baseUrl: BASE, key: KEY, fetch: asFetch(fetchImpl) }).fetch('/a', { method: 'POST', body: 'x' });
    const pub = PublicKey.fromString(fixture.publicKeyHex);
    auths.forEach((a, i) => {
      const [, , nonce, sig] = a.match(/^Postern2 ([0-9a-f]+):([0-9a-f]+):([0-9a-f]+)$/)!;
      expect(nonce).toBe(String(i + 1).repeat(64));
      const message = `postern-v2\nPOST\n/api/a\n${createHash('sha256').update('x').digest('hex')}\n${nonce}`;
      expect(pub.verify(message, Signature.fromDER(sig, 'hex'))).toBe(true);
    });
  });

  it('refuses a body of a kind it cannot sign, before anything is sent', async () => {
    const fetchImpl = vi.fn(async () => json({}));
    const d = new Door({ baseUrl: BASE, key: KEY, fetch: asFetch(fetchImpl) });
    await expect(d.fetch('/a', { method: 'POST', body: new URLSearchParams({ a: '1' }) })).rejects.toThrow('cannot be signed');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('signs a fresh nonce for every call, and keeps the caller\'s own headers and method', async () => {
    let challenges = 0;
    const calls: RequestInit[] = [];
    const fetchImpl = vi.fn(async (url: string | URL, init?: RequestInit) => {
      if (isChallenge(url)) return challenge(String(++challenges).repeat(64));
      calls.push(init ?? {});
      return json({});
    });
    const d = new Door({ baseUrl: BASE, key: KEY, fetch: asFetch(fetchImpl) });
    await d.fetch('/a', { method: 'POST', body: 'x', headers: { 'X-Mine': '1' } });
    await d.fetch('/b');
    expect(challenges).toBe(2);
    const h = new Headers(calls[0].headers);
    expect(h.get('X-Mine')).toBe('1');
    expect(calls[0].method).toBe('POST');
    expect(calls[0].body).toBe('x');
    expect(new Headers(calls[0].headers).get('Authorization')).not.toBe(new Headers(calls[1].headers).get('Authorization'));
  });

  it('with no key, sends no challenge request and no Authorization header', async () => {
    const urls: string[] = [];
    let auth = true;
    const fetchImpl = vi.fn(async (url: string | URL, init?: RequestInit) => {
      urls.push(String(url));
      auth = new Headers(init?.headers).has('Authorization');
      return json({});
    });
    await new Door({ baseUrl: BASE, fetch: asFetch(fetchImpl) }).fetch('/view');
    expect(urls).toEqual([`${BASE}/api/view`]);
    expect(auth).toBe(false);
  });

  it('takes an empty base url for same-origin calls', async () => {
    const urls: string[] = [];
    const fetchImpl = vi.fn(async (url: string | URL) => {
      urls.push(String(url));
      return isChallenge(url) ? challenge() : json({});
    });
    await new Door({ baseUrl: '', key: KEY, fetch: asFetch(fetchImpl) }).fetch('/me');
    expect(urls).toEqual(['/api/challenge', '/api/me']);
  });

  it('ignores a trailing slash on the base url', async () => {
    const urls: string[] = [];
    const fetchImpl = vi.fn(async (url: string | URL) => {
      urls.push(String(url));
      return json({});
    });
    await new Door({ baseUrl: `${BASE}/`, fetch: asFetch(fetchImpl) }).fetch('/view');
    expect(urls).toEqual([`${BASE}/api/view`]);
  });

  it('refuses to sign anything but a plain hex nonce, and sends nothing else', async () => {
    const forged = `hands-approve/v1\n${'2d'.repeat(32)}\n1790000000\n`;
    const urls: string[] = [];
    const fetchImpl = vi.fn(async (url: string | URL) => {
      urls.push(String(url));
      return json({ nonce: forged });
    });
    await expect(new Door({ baseUrl: BASE, key: KEY, fetch: asFetch(fetchImpl) }).fetch('/messages')).rejects.toThrow('not a nonce');
    expect(urls).toEqual([`${BASE}/api/challenge`]);
    expect(NONCE_SHAPE.test(fixture.nonce)).toBe(true);
  });
});

describe('Door.fetch: refusals', () => {
  it('retries a nonce refusal once with a fresh challenge and returns the second answer', async () => {
    let challenges = 0;
    const auths: (string | null)[] = [];
    const fetchImpl = vi.fn(async (url: string | URL, init?: RequestInit) => {
      if (isChallenge(url)) return challenge(String(++challenges).repeat(64));
      auths.push(new Headers(init?.headers).get('Authorization'));
      return auths.length === 1 ? refusal('nonce') : json({ ok: true });
    });
    const response = await new Door({ baseUrl: BASE, key: KEY, fetch: asFetch(fetchImpl) }).fetch('/blobs', { method: 'POST', body: 'x' });
    expect(response.status).toBe(200);
    expect(challenges).toBe(2);
    expect(auths).toHaveLength(2);
    expect(auths[0]).not.toBe(auths[1]);
  });

  it('a second nonce refusal surfaces as a RefusedError (401) without the word Licence', async () => {
    const fetchImpl = vi.fn(async (url: string | URL) => (isChallenge(url) ? challenge() : refusal('nonce')));
    const err = await new Door({ baseUrl: BASE, key: KEY, fetch: asFetch(fetchImpl) }).fetch('/messages', { method: 'POST' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RefusedError);
    expect((err as InstanceType<typeof RefusedError>).status).toBe(401);
    expect((err as Error).message).not.toContain('Licence');
    expect(fetchImpl.mock.calls.filter(([u]) => !isChallenge(u))).toHaveLength(2);
    expect(isPermanentRefusal(err)).toBe(true);
  });

  it('says "Licence required" for no_licence, for an old backend naming no reason, and with no key; no retry', async () => {
    for (const reason of ['no_licence', undefined]) {
      const fetchImpl = vi.fn(async (url: string | URL) => (isChallenge(url) ? challenge() : refusal(reason)));
      const err = await new Door({ baseUrl: BASE, key: KEY, fetch: asFetch(fetchImpl) }).fetch('/me').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(RefusedError);
      expect((err as Error).message).toBe('Licence required');
      expect(fetchImpl.mock.calls.filter(([u]) => isChallenge(u))).toHaveLength(1);
    }
    const keyless = vi.fn(async () => refusal('nonce'));
    await expect(new Door({ baseUrl: BASE, fetch: asFetch(keyless) }).fetch('/me')).rejects.toThrow('Licence required');
    expect(keyless).toHaveBeenCalledTimes(1);
  });

  it('says a rejected proof was rejected, not that a licence is needed', async () => {
    const fetchImpl = vi.fn(async (url: string | URL) => (isChallenge(url) ? challenge() : refusal('signature')));
    const err = await new Door({ baseUrl: BASE, key: KEY, fetch: asFetch(fetchImpl) }).fetch('/me').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RefusedError);
    expect((err as Error).message).not.toContain('Licence');
  });

  it('returns a non-401 answer unchanged', async () => {
    const response = await new Door({ baseUrl: BASE, fetch: asFetch(async () => new Response('', { status: 502 })) }).fetch('/view');
    expect(response.status).toBe(502);
  });

  it('classifies permanent refusals: 4xx except 408 and 429', () => {
    expect(isPermanentRefusal(new RefusedError('x', 403))).toBe(true);
    expect(isPermanentRefusal(new RefusedError('x', 408))).toBe(false);
    expect(isPermanentRefusal(new RefusedError('x', 429))).toBe(false);
    expect(isPermanentRefusal(new RefusedError('x', 500))).toBe(false);
    expect(isPermanentRefusal(new Error('x'))).toBe(false);
  });
});

describe('Door.fetch: an unreachable backend', () => {
  it('a challenge the backend answers badly is a BackendUnreachableError naming the status', async () => {
    const fetchImpl = vi.fn(async () => new Response('', { status: 503 }));
    const err = await new Door({ baseUrl: BASE, key: KEY, fetch: asFetch(fetchImpl) }).fetch('/me').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BackendUnreachableError);
    expect((err as Error).message).toContain('503');
    expect((err as Error).message).not.toContain('Licence');
  });

  it('a connection that fails is a BackendUnreachableError too, with the cause kept', async () => {
    const cause = new TypeError('fetch failed');
    const fetchImpl = vi.fn(async () => {
      throw cause;
    });
    const err = await new Door({ baseUrl: BASE, key: KEY, fetch: asFetch(fetchImpl) }).fetch('/me').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BackendUnreachableError);
    expect((err as Error).cause).toBe(cause);
  });
});

describe('Door.fetch: timeouts', () => {
  afterEach(() => vi.useRealTimers());

  async function failureOf(work: Promise<unknown>, ms: number): Promise<unknown> {
    const caught = work.then(
      () => undefined,
      (err: unknown) => err,
    );
    await vi.advanceTimersByTimeAsync(ms);
    return caught;
  }
  const hangsUntilAborted = (_url: string | URL, init?: RequestInit): Promise<Response> =>
    new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
    });

  it('defaults to thirty seconds', () => {
    expect(API_TIMEOUT_MS).toBe(30_000);
  });

  it('a challenge that never answers is an ApiTimeoutError, before anything was sent', async () => {
    vi.useFakeTimers();
    const d = new Door({ baseUrl: BASE, key: KEY, fetch: asFetch(hangs) });
    const err = await failureOf(d.fetch('/messages', { method: 'POST' }), API_TIMEOUT_MS);
    expect(err).toBeInstanceOf(ApiTimeoutError);
    expect((err as InstanceType<typeof ApiTimeoutError>).sent).toBe(false);
  });

  it('a POST that never answers is an ApiTimeoutError after it was sent; a GET has sent nothing', async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn(async (url: string | URL) => (isChallenge(url) ? challenge() : hangs()));
    const d = new Door({ baseUrl: BASE, key: KEY, fetch: asFetch(fetchImpl) });
    const post = await failureOf(d.fetch('/messages', { method: 'POST' }), API_TIMEOUT_MS);
    expect((post as InstanceType<typeof ApiTimeoutError>).sent).toBe(true);
    const get = await failureOf(d.fetch('/view'), API_TIMEOUT_MS);
    expect((get as InstanceType<typeof ApiTimeoutError>).sent).toBe(false);
  });

  it('times out after the configured period, not before', async () => {
    vi.useFakeTimers();
    const d = new Door({ baseUrl: BASE, fetch: asFetch(hangs), timeoutMs: 1_000 });
    let outcome: unknown;
    void d.fetch('/view').catch((e: unknown) => (outcome = e));
    await vi.advanceTimersByTimeAsync(999);
    expect(outcome).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toBeInstanceOf(ApiTimeoutError);
  });

  it('aborts the fetch it gave up on, and a browser-style AbortError does not win the race', async () => {
    vi.useFakeTimers();
    let seen: AbortSignal | undefined;
    const fetchImpl = vi.fn((url: string | URL, init?: RequestInit) => {
      seen = init?.signal ?? undefined;
      return hangsUntilAborted(url, init);
    });
    const err = await failureOf(new Door({ baseUrl: BASE, fetch: asFetch(fetchImpl) }).fetch('/view'), API_TIMEOUT_MS);
    expect(err).toBeInstanceOf(ApiTimeoutError);
    expect(seen?.aborted).toBe(true);
  });

  it("a caller's own abort still rejects with the abort, not a timeout", async () => {
    vi.useFakeTimers();
    const caller = new AbortController();
    const d = new Door({ baseUrl: BASE, fetch: asFetch(hangsUntilAborted) });
    const caught = d.fetch('/events', { signal: caller.signal }).then(
      () => undefined,
      (e: unknown) => e,
    );
    await vi.advanceTimersByTimeAsync(0);
    caller.abort();
    const err = await caught;
    expect(err).not.toBeInstanceOf(ApiTimeoutError);
    expect(err).not.toBeInstanceOf(BackendUnreachableError);
    expect((err as Error).name).toBe('AbortError');
  });
});

describe('Door.me', () => {
  const me = { pubkey: 'p', mayor: 'm', network: 'mainnet', features: ['direct', 'me'], collections: [{ name: 'c', app: 'a' }, { name: 'd' }] };
  const meFetch = (answer: () => Response) => vi.fn(async (url: string | URL) => (isChallenge(url) ? challenge() : answer()));

  it('returns the parsed body of a signed GET /api/me', async () => {
    const fetchImpl = meFetch(() => json(me));
    const got = await new Door({ baseUrl: BASE, key: KEY, fetch: asFetch(fetchImpl) }).me();
    expect(got).toEqual(me);
    const [url, init] = callsOf(fetchImpl)[1];
    expect(String(url)).toBe(`${BASE}/api/me`);
    const [, , nonce, sig] = new Headers(init?.headers).get('Authorization')!.match(/^Postern2 ([0-9a-f]+):([0-9a-f]+):([0-9a-f]+)$/)!;
    const message = `postern-v2\nGET\n/api/me\n${createHash('sha256').update('').digest('hex')}\n${nonce}`;
    expect(PublicKey.fromString(fixture.publicKeyHex).verify(message, Signature.fromDER(sig, 'hex'))).toBe(true);
  });

  it('fills the gaps Postern fills, and drops what is not a string or a collection', async () => {
    const got = await new Door({ baseUrl: BASE, key: KEY, fetch: asFetch(meFetch(() => json({ features: ['me', 3], collections: [1, { name: '' }, { name: 'x', app: 5 }] }))) }).me();
    expect(got).toEqual({ pubkey: '', mayor: '', network: 'testnet', features: ['me'], collections: [{ name: 'x' }] });
  });

  it('is LEGACY for a backend that predates /api/me (404 or 405)', async () => {
    for (const status of [404, 405]) {
      expect(await new Door({ baseUrl: BASE, key: KEY, fetch: asFetch(meFetch(() => new Response('', { status }))) }).me()).toEqual(LEGACY);
    }
  });

  it('throws NoLicenceError for a 401 that says no licence is held', async () => {
    const d = new Door({ baseUrl: BASE, key: KEY, fetch: asFetch(meFetch(() => refusal('no_licence'))) });
    await expect(d.me()).rejects.toBeInstanceOf(NoLicenceError);
  });

  it('throws for any other failing status, naming it', async () => {
    const d = new Door({ baseUrl: BASE, key: KEY, fetch: asFetch(meFetch(() => new Response('', { status: 500 }))) });
    await expect(d.me()).rejects.toThrow('500');
  });
});

// A response whose headers have arrived and whose body never does; like a real fetch's, the body errors when the request is aborted.
const stalled = (init: RequestInit | undefined, status = 200): Response =>
  new Response(
    new ReadableStream({
      start(c) {
        init?.signal?.addEventListener('abort', () => c.error(new DOMException('aborted', 'AbortError')), { once: true });
      },
    }),
    { status, headers: { 'Content-Type': 'application/json' } },
  );

describe('the time limit covers a JSON body that never finishes (mw-k8ndoj1)', () => {
  afterEach(() => vi.useRealTimers());

  /** What `work` has done once `ms` have passed: 'pending', its value, or its error. */
  async function after(work: Promise<unknown>, ms: number): Promise<() => unknown> {
    let outcome: unknown = 'pending';
    void work.then(
      (v) => (outcome = v),
      (e: unknown) => (outcome = e),
    );
    await vi.advanceTimersByTimeAsync(ms);
    return () => outcome;
  }
  const expectTimeout = (outcome: unknown): void => {
    expect(outcome).toBeInstanceOf(ApiTimeoutError);
    expect((outcome as InstanceType<typeof ApiTimeoutError>).sent).toBe(false);
  };
  const signed = (fetchImpl: unknown, timeoutMs?: number) => new Door({ baseUrl: BASE, key: KEY, fetch: asFetch(fetchImpl), timeoutMs });

  it('me(): a stalled /me body is an ApiTimeoutError after the limit, not before', async () => {
    vi.useFakeTimers();
    const d = signed(async (url: string, init?: RequestInit) => (isChallenge(url) ? challenge() : stalled(init)));
    const outcome = await after(d.me(), API_TIMEOUT_MS - 1);
    expect(outcome()).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    expectTimeout(outcome());
  });

  it("a stalled challenge body is an ApiTimeoutError on the door's own timeoutMs, before anything was sent", async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => stalled(init));
    const outcome = await after(signed(fetchImpl, 1_000).fetch('/messages', { method: 'POST', body: 'x' }), 1_000);
    expectTimeout(outcome());
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('a stalled 401 body is an ApiTimeoutError, not "Licence required", and nothing counts as sent even for a POST', async () => {
    vi.useFakeTimers();
    const d = signed(async (url: string, init?: RequestInit) => (isChallenge(url) ? challenge() : stalled(init, 401)), 1_000);
    const outcome = await after(d.fetch('/messages', { method: 'POST', body: 'x' }), 1_000);
    expectTimeout(outcome());
  });

  it("the retry's 401 body has the same limit", async () => {
    vi.useFakeTimers();
    let tries = 0;
    const d = signed(async (url: string, init?: RequestInit) => {
      if (isChallenge(url)) return challenge();
      return ++tries === 1 ? refusal('nonce') : stalled(init, 401);
    }, 1_000);
    const outcome = await after(d.fetch('/a'), 1_000);
    expectTimeout(outcome());
    expect(tries).toBe(2);
  });

  it('a body that finishes within the limit reads as today', async () => {
    vi.useFakeTimers();
    const late = (body: unknown, status = 200): Response =>
      new Response(
        new ReadableStream({
          start(c) {
            setTimeout(() => {
              c.enqueue(new TextEncoder().encode(JSON.stringify(body)));
              c.close();
            }, 999);
          },
        }),
        { status },
      );
    const d = signed(async (url: string) => (isChallenge(url) ? late({ nonce: fixture.nonce }) : late({ pubkey: 'p' })), 1_000);
    const outcome = await after(d.me(), 2_000);
    expect(outcome()).toMatchObject({ pubkey: 'p' });
    const refused = signed(async (url: string) => (isChallenge(url) ? challenge() : late({ reason: 'other' }, 401)), 1_000);
    const no = await after(refused.fetch('/a'), 1_000);
    expect((no() as Error).message).toMatch(/proof of who it is/);
  });

  it('a streamed response returned by door.fetch is not cut: the timer still stops at the headers', async () => {
    vi.useFakeTimers();
    let source!: ReadableStreamDefaultController<Uint8Array>;
    let seen: AbortSignal | undefined;
    const fetchImpl = async (_url: string, init?: RequestInit): Promise<Response> => {
      seen = init?.signal ?? undefined;
      return new Response(new ReadableStream<Uint8Array>({ start: (c) => void (source = c) }));
    };
    const response = await new Door({ baseUrl: BASE, fetch: asFetch(fetchImpl), timeoutMs: 1_000 }).fetch('/events');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(seen?.aborted).toBe(false);
    source.enqueue(new TextEncoder().encode('late'));
    source.close();
    expect(await response.text()).toBe('late');
  });
});

describe('a body given up on aborts its request (mw-g8zpoe7)', () => {
  afterEach(() => vi.useRealTimers());

  /** A signed door whose requests matching `stallOn` answer `status` with headers and no body; `signals` are theirs. */
  function stallingDoor(stallOn: (url: string) => boolean, status = 200) {
    const signals: (AbortSignal | undefined)[] = [];
    const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
      if (!stallOn(String(url))) return challenge();
      signals.push(init?.signal ?? undefined);
      return stalled(init, status);
    };
    return { d: new Door({ baseUrl: BASE, key: KEY, fetch: asFetch(fetchImpl), timeoutMs: 1_000 }), signals };
  }
  async function outcomeAfter(work: Promise<unknown>, ms: number): Promise<() => unknown> {
    let outcome: unknown = 'pending';
    void work.then(
      (v) => (outcome = v),
      (e: unknown) => (outcome = e),
    );
    await vi.advanceTimersByTimeAsync(ms);
    return () => outcome;
  }
  const aborted = (signals: (AbortSignal | undefined)[]) => signals.map((s) => s?.aborted);

  for (const [what, stallOn, status, limit] of [
    ['a challenge', isChallenge, 200, 1_000],
    ['a 401', (url: string) => !isChallenge(url), 401, 1_000],
    ['me()', (url: string) => !isChallenge(url), 200, API_TIMEOUT_MS],
  ] as const) {
    it(`${what} whose body stalls is an ApiTimeoutError, and its request is aborted`, async () => {
      vi.useFakeTimers();
      const { d, signals } = stallingDoor(stallOn, status);
      const outcome = await outcomeAfter(what === 'me()' ? d.me() : d.fetch('/a'), limit - 1);
      expect(outcome()).toBe('pending');
      expect(aborted(signals)).toEqual([false]);
      await vi.advanceTimersByTimeAsync(1);
      expect(outcome()).toBeInstanceOf(ApiTimeoutError);
      expect((outcome() as InstanceType<typeof ApiTimeoutError>).sent).toBe(false);
      expect(aborted(signals)).toEqual([true]);
    });
  }

  it("the caller's own abort during a stalled 401 body rejects with the AbortError, not \"Licence required\" (mw-uazuuob)", async () => {
    vi.useFakeTimers();
    const { d, signals } = stallingDoor((url) => !isChallenge(url), 401);
    const caller = new AbortController();
    const outcome = await outcomeAfter(d.fetch('/a', { signal: caller.signal }), 500);
    expect(outcome()).toBe('pending');
    caller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(outcome()).not.toBeInstanceOf(RefusedError);
    expect((outcome() as Error).name).toBe('AbortError');
    expect(aborted(signals)).toEqual([true]);
  });

  it("the caller's own abort during the retry's stalled 401 body rejects with the AbortError too (mw-uazuuob)", async () => {
    vi.useFakeTimers();
    let tries = 0;
    const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
      if (isChallenge(url)) return challenge();
      return ++tries === 1 ? refusal('nonce') : stalled(init, 401);
    };
    const caller = new AbortController();
    const d = new Door({ baseUrl: BASE, key: KEY, fetch: asFetch(fetchImpl), timeoutMs: 1_000 });
    const outcome = await outcomeAfter(d.fetch('/a', { signal: caller.signal }), 500);
    expect(tries).toBe(2);
    expect(outcome()).toBe('pending');
    caller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(outcome()).not.toBeInstanceOf(RefusedError);
    expect((outcome() as Error).name).toBe('AbortError');
  });

  it("a streamed response of a signed door is not aborted after the limit, and the caller's own signal still aborts it", async () => {
    vi.useFakeTimers();
    const { d, signals } = stallingDoor((url) => !isChallenge(url));
    const caller = new AbortController();
    const response = await d.fetch('/events', { signal: caller.signal });
    const text = await outcomeAfter(response.text(), 60_000);
    expect(text()).toBe('pending');
    expect(aborted(signals)).toEqual([false]);
    caller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect((text() as Error).name).toBe('AbortError');
    expect(aborted(signals)).toEqual([true]);
  });
});

describe('a failing status whose body is never read aborts its request (mw-dav23jp)', () => {
  /** A signed door whose requests matching `failOn` answer `status` with headers and no body; `signals` are theirs. */
  function failingDoor(failOn: (url: string) => boolean, status: number) {
    const signals: (AbortSignal | undefined)[] = [];
    const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
      if (!failOn(String(url))) return challenge();
      signals.push(init?.signal ?? undefined);
      return stalled(init, status);
    };
    return { d: new Door({ baseUrl: BASE, key: KEY, fetch: asFetch(fetchImpl) }), signals };
  }

  it('a challenge that answers 500 is a BackendUnreachableError, and its request is aborted', async () => {
    const { d, signals } = failingDoor(isChallenge, 500);
    await expect(d.fetch('/a')).rejects.toThrow(BackendUnreachableError);
    expect(signals.map((s) => s?.aborted)).toEqual([true]);
  });

  it('me(): a /me that answers 500 throws, and its request is aborted', async () => {
    const { d, signals } = failingDoor((url) => !isChallenge(url), 500);
    await expect(d.me()).rejects.toThrow('500');
    expect(signals.map((s) => s?.aborted)).toEqual([true]);
  });

  for (const status of [404, 405]) {
    it(`me(): a /me that answers ${status} is LEGACY, and its request is aborted`, async () => {
      const { d, signals } = failingDoor((url) => !isChallenge(url), status);
      await expect(d.me()).resolves.toEqual(LEGACY);
      expect(signals.map((s) => s?.aborted)).toEqual([true]);
    });
  }
});

describe("the caller's abort reaches the sign-in challenge (mw-w3jqiys)", () => {
  afterEach(() => vi.useRealTimers());

  const abortError = (): DOMException => new DOMException('aborted', 'AbortError');
  type Stall = 'no answer' | 'a body that stalls';

  /** A signed door whose challenge number `stallAt` stalls as `stall` says; every signed request is refused for its nonce.
   * Like a real fetch, a signal already aborted sends nothing. `count` is how many of each request went out. */
  function doorStallingAt(stallAt: number, stall: Stall) {
    const count = { challenges: 0, signed: 0 };
    const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
      if (init?.signal?.aborted) throw abortError();
      if (!isChallenge(url)) {
        count.signed++;
        return refusal('nonce');
      }
      if (++count.challenges !== stallAt) return challenge();
      if (stall === 'a body that stalls') return stalled(init);
      return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(abortError()), { once: true }));
    };
    return { d: new Door({ baseUrl: BASE, key: KEY, fetch: asFetch(fetchImpl), timeoutMs: 1_000 }), count };
  }

  for (const [when, stallAt, stall] of [
    ['while the challenge has no answer', 1, 'no answer'],
    ["while the challenge's body stalls", 1, 'a body that stalls'],
    ['while the second challenge, after a refused nonce, has no answer', 2, 'no answer'],
    ["while the second challenge's body stalls", 2, 'a body that stalls'],
  ] as const) {
    it(`an abort ${when} rejects with the AbortError at once, and no further signed request is sent`, async () => {
      vi.useFakeTimers();
      const { d, count } = doorStallingAt(stallAt, stall);
      const caller = new AbortController();
      let outcome: unknown = 'pending';
      void d.fetch('/a', { method: 'POST', body: 'x', signal: caller.signal }).then(
        (v) => (outcome = v),
        (e: unknown) => (outcome = e),
      );
      await vi.advanceTimersByTimeAsync(500);
      expect(outcome).toBe('pending');
      expect(count).toEqual({ challenges: stallAt, signed: stallAt - 1 });
      caller.abort();
      await vi.advanceTimersByTimeAsync(0);
      expect(outcome).not.toBeInstanceOf(ApiTimeoutError);
      expect((outcome as Error).name).toBe('AbortError');
      expect(count).toEqual({ challenges: stallAt, signed: stallAt - 1 });
    });
  }

  it('a signal aborted before the call rejects with the AbortError and sends no signed request', async () => {
    const { d, count } = doorStallingAt(0, 'no answer');
    await expect(d.fetch('/a', { method: 'POST', body: 'x', signal: AbortSignal.abort() })).rejects.toMatchObject({ name: 'AbortError' });
    expect(count).toEqual({ challenges: 0, signed: 0 });
  });
});

describe('a connection that breaks in the middle of a body (mw-l4ru9j1)', () => {
  const broken = new TypeError('terminated');

  /** Headers and a first piece, then the connection breaks: the stream errors, as fetch's does. */
  function breaks(status = 200): Response {
    let sent = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) return controller.error(broken);
        sent = true;
        controller.enqueue(new TextEncoder().encode('{"'));
      },
    });
    return new Response(body, { status, headers: { 'Content-Type': 'application/json' } });
  }
  const signed = (answer: (url: string) => Response) => new Door({ baseUrl: BASE, key: KEY, fetch: asFetch(async (url: string) => answer(url)) });

  for (const [what, work] of [
    ["the challenge's", () => signed(() => breaks()).fetch('/a')],
    ["a 401's", () => signed((url) => (isChallenge(url) ? challenge() : breaks(401))).fetch('/messages', { method: 'POST', body: 'x' })],
    ["me()'s", () => signed((url) => (isChallenge(url) ? challenge() : breaks())).me()],
  ] as const) {
    it(`${what} body breaking is a BackendUnreachableError, with the cause kept, never "Licence required"`, async () => {
      const error = await work().then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(BackendUnreachableError);
      expect((error as Error).message).toBe('The backend could not be reached. Try again in a moment.');
      expect((error as Error).cause).toBe(broken);
    });
  }

  it('a 401 whose body is whole but not JSON still says "Licence required"', async () => {
    const d = signed((url) => (isChallenge(url) ? challenge() : new Response('<html>no</html>', { status: 401 })));
    await expect(d.fetch('/a')).rejects.toMatchObject({ name: 'RefusedError', message: 'Licence required', status: 401 });
  });

  it('after the request went out, the read is an ApiTimeoutError whose sent is true: its outcome is not known', async () => {
    const error = await withTimeout(Promise.reject(broken), true).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiTimeoutError);
    expect((error as InstanceType<typeof ApiTimeoutError>).sent).toBe(true);
  });

  it('passes an AbortError through unchanged', async () => {
    const abort = new DOMException('aborted', 'AbortError');
    await expect(withTimeout(Promise.reject(abort), false)).rejects.toBe(abort);
    await expect(withTimeout(Promise.reject(abort), true)).rejects.toBe(abort);
  });
});

describe("one long-lived signal gathers no listeners (mw-6onhpbu)", () => {
  /** A signed door on a fetch that behaves as the real one does with a signal: already aborted, it sends nothing and
   * rejects with the reason; aborted later, it errors the unfinished body with the reason. `/events` streams a body
   * that never ends; `signals` are those of the requests sent, challenges too. */
  function signalDoor(challengeStatus: () => number = () => 200) {
    const signals: AbortSignal[] = [];
    const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
      const signal = init?.signal as AbortSignal;
      if (signal.aborted) throw signal.reason;
      signals.push(signal);
      if (isChallenge(url)) return challengeStatus() === 200 ? challenge() : json({}, challengeStatus());
      if (!String(url).endsWith('/events')) return json({ ok: true });
      return new Response(new ReadableStream({ start: (c) => signal.addEventListener('abort', () => c.error(signal.reason), { once: true }) }));
    };
    return { d: new Door({ baseUrl: BASE, key: KEY, fetch: asFetch(fetchImpl) }), signals };
  }

  it("50 calls, each answered and read, never call the caller's addEventListener", async () => {
    const caller = new AbortController();
    const added = vi.spyOn(caller.signal, 'addEventListener');
    const { d, signals } = signalDoor();
    for (let i = 0; i < 50; i++) await (await d.fetch('/a', { signal: caller.signal })).json();
    expect(signals).toHaveLength(100);
    expect(added).toHaveBeenCalledTimes(0);
  });

  for (const how of ['with AbortSignal.any', 'with no AbortSignal.any (the fallback)']) {
    describe(how, () => {
      const any = Object.getOwnPropertyDescriptor(AbortSignal, 'any')!;
      beforeEach(() => {
        if (how !== 'with AbortSignal.any') Object.defineProperty(AbortSignal, 'any', { ...any, value: undefined });
      });
      afterEach(() => void Object.defineProperty(AbortSignal, 'any', any));

      it("the caller's abort after the headers errors the streamed body, with the caller's reason", async () => {
        const caller = new AbortController();
        const { d, signals } = signalDoor();
        const response = await d.fetch('/events', { signal: caller.signal });
        const text = response.text().catch((e: unknown) => e);
        const reason = new Error('the page was left');
        caller.abort(reason);
        expect(await text).toBe(reason);
        expect(signals.at(-1)?.reason).toBe(reason);
      });

      it('a signal already aborted rejects with an AbortError, and nothing is sent', async () => {
        const { d, signals } = signalDoor();
        await expect(d.fetch('/a', { signal: AbortSignal.abort() })).rejects.toMatchObject({ name: 'AbortError' });
        expect(signals).toEqual([]);
      });

      it("aborting one request's own controller leaves the caller's signal and the next request alone", async () => {
        const caller = new AbortController();
        let status = 500;
        const { d, signals } = signalDoor(() => status);
        // A challenge that fails is aborted by the door itself.
        await expect(d.fetch('/a', { signal: caller.signal })).rejects.toBeInstanceOf(BackendUnreachableError);
        expect(signals.map((s) => s.aborted)).toEqual([true]);
        expect(caller.signal.aborted).toBe(false);
        status = 200;
        await expect((await d.fetch('/a', { signal: caller.signal })).json()).resolves.toEqual({ ok: true });
        expect(signals.map((s) => s.aborted)).toEqual([true, false, false]);
      });
    });
  }
});
