// The real chain reader against the requests POSTERN's own WhatsOnChainProvider made (fixtures/postern-licence.json,
// recorded by scripts/postern-licence-fixture.ts): the same URLs in the same order, the same pacing and
// lag retries, and the same answer from the licence check. The network is a fake fetch.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { licence } from '../src/index.js';
import type { ChainReader } from '../src/licence/index.js';
import { ADDRESS, PUBLIC_KEY_HEX, mintTxHex } from './support/records.js';

const { WhatsOnChainReader, ChainError, findLicence, licenceStatus, WOC_TESTNET_URL } = licence;

interface Scenario {
  name: string;
  history: { tx_hash: string; height: number }[];
  unconfirmed: { tx_hash: string; height: number }[];
  hexByTxid: Record<string, string>;
  lagOnce?: string[];
  requests: { url: string; method: string }[];
  delays: number[];
  found: { txid: string; vout: number; collection: string } | null;
}
const fixture = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'postern-licence.json'), 'utf-8')) as {
  address: string;
  baseUrl: string;
  scenarios: Scenario[];
};

/** A scripted WhatsOnChain answering the way the fixture's scenario says. */
function scriptedFetch(scenario: Scenario) {
  const requests: { url: string; method: string }[] = [];
  const lagged = new Set<string>();
  const fetchFn = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, method: init?.method ?? 'GET' });
    const path = url.slice(fixture.baseUrl.length);
    // Postern recorded the plain /history; the reader now pages /confirmed/history (licence-paging.test.ts), one page here.
    if (path === `/address/${fixture.address}/confirmed/history`) return new Response(JSON.stringify(scenario.history), { status: 200 });
    if (path === `/address/${fixture.address}/unconfirmed/history`) {
      return new Response(JSON.stringify({ address: fixture.address, script: '', result: scenario.unconfirmed, error: '' }), { status: 200 });
    }
    const hexMatch = /^\/tx\/([0-9a-f]{64})\/hex$/.exec(path);
    if (hexMatch) {
      const txid = hexMatch[1];
      if (scenario.lagOnce?.includes(txid) && !lagged.has(txid)) {
        lagged.add(txid);
        return new Response('Not Found', { status: 404 });
      }
      const hex = scenario.hexByTxid[txid];
      return hex ? new Response(`${hex}\n`, { status: 200 }) : new Response('Not Found', { status: 404 });
    }
    return new Response('unexpected', { status: 500 });
  }) as typeof fetch;
  return { fetchFn, requests };
}

describe('WhatsOnChainReader against the requests Postern made', () => {
  it('has the same base URL as Postern\'s chainConfig', () => {
    expect(WOC_TESTNET_URL).toBe(fixture.baseUrl);
  });

  for (const scenario of fixture.scenarios) {
    it(`builds the same URLs, pacing and answer: ${scenario.name}`, async () => {
      const { fetchFn, requests } = scriptedFetch(scenario);
      const delays: number[] = [];
      const woc = new WhatsOnChainReader({ fetch: fetchFn, delay: async (ms) => void delays.push(ms) });
      // Postern read one transaction at a time; the bulk read is this reader's own (tested below), so it is left out here.
      const reader: ChainReader = {
        getAddressHistory: (address) => woc.getAddressHistory(address),
        getUnconfirmedAddressHistory: (address) => woc.getUnconfirmedAddressHistory(address),
        getTransactionHex: (txid) => woc.getTransactionHex(txid),
      };
      const found = await findLicence(PUBLIC_KEY_HEX, ['postern', 'spellforge-leaderboard-testnet'], { reader });
      const confirmedUrl = (url: string) => (url.endsWith('/unconfirmed/history') ? url : url.replace(/\/history$/, '/confirmed/history'));
      expect(requests).toEqual(scenario.requests.map((request) => ({ ...request, url: confirmedUrl(request.url) })));
      expect(delays).toEqual(scenario.delays);
      expect(found).toEqual(scenario.found);
    });
  }
});

describe('WhatsOnChainReader requests', () => {
  const ok = (body: unknown) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status: 200 });

  it('reads a bare array and a { result } wrapper alike, and trims the address', async () => {
    const urls: string[] = [];
    const fetchFn = (async (input: string | URL) => {
      urls.push(String(input));
      return String(input).endsWith('/unconfirmed/history') ? ok({ result: [{ tx_hash: 'b'.repeat(64), height: 0 }] }) : ok([{ tx_hash: 'a'.repeat(64), height: 5 }]);
    }) as typeof fetch;
    const reader = new WhatsOnChainReader({ fetch: fetchFn, baseUrl: 'https://woc.example/v1', delay: async () => {} });
    expect(await reader.getAddressHistory(' addr1 ')).toEqual([{ txid: 'a'.repeat(64), height: 5 }]);
    expect(await reader.getUnconfirmedAddressHistory(' addr1 ')).toEqual([{ txid: 'b'.repeat(64), height: 0 }]);
    expect(urls).toEqual(['https://woc.example/v1/address/addr1/confirmed/history', 'https://woc.example/v1/address/addr1/unconfirmed/history']);
  });

  it('rejects a body that is not a history, naming the endpoint', async () => {
    const reader = new WhatsOnChainReader({ fetch: (async () => ok({ nope: 1 })) as typeof fetch, delay: async () => {} });
    await expect(reader.getAddressHistory('addr1')).rejects.toThrow('/address/addr1/confirmed/history returned an unexpected response shape');
  });

  it('retries a 429 with a doubling delay, then gives up', async () => {
    let calls = 0;
    const delays: number[] = [];
    const reader = new WhatsOnChainReader({
      fetch: (async () => (++calls, new Response('', { status: 429 }))) as typeof fetch,
      delay: async (ms) => void delays.push(ms),
    });
    await expect(reader.getAddressHistory('addr1')).rejects.toThrow('429');
    expect(calls).toBe(3);
    expect(delays).toEqual([500, 1000]);
  });

  it('retries a fetch that throws (a CORS-less 429 looks like one), then says it could not reach WhatsOnChain', async () => {
    let calls = 0;
    const reader = new WhatsOnChainReader({
      fetch: (async () => {
        calls++;
        throw new TypeError('Failed to fetch');
      }) as typeof fetch,
      delay: async () => {},
    });
    await expect(reader.getAddressHistory('addr1')).rejects.toThrow('Could not reach WhatsOnChain');
    expect(calls).toBe(3);
  });

  it('does not retry any other refusal, and names the status and the start of the body', async () => {
    let calls = 0;
    const reader = new WhatsOnChainReader({ fetch: (async () => (++calls, new Response('teapot', { status: 418 }))) as typeof fetch, delay: async () => {} });
    await expect(reader.getAddressHistory('addr1')).rejects.toThrow('WhatsOnChain said 418: teapot');
    expect(calls).toBe(1);
  });

  it('keeps asking for a transaction that 404s, up to 15 tries a second apart, then gives up', async () => {
    let calls = 0;
    const delays: number[] = [];
    const reader = new WhatsOnChainReader({
      fetch: (async () => (++calls, new Response('Not Found', { status: 404 }))) as typeof fetch,
      delay: async (ms) => void delays.push(ms),
    });
    await expect(reader.getTransactionHex('c'.repeat(64))).rejects.toThrow('404');
    expect(calls).toBe(15);
    expect(delays.filter((ms) => ms === 1000)).toHaveLength(14);
  });
});

describe('WhatsOnChainReader bulk transaction reads', () => {
  const BASE = 'https://woc.example/v1';
  const txidOf = (n: number): string => n.toString(16).padStart(64, '0');

  /** A WhatsOnChain answering /txs/hex (at most 20 a request, as the real one) and /tx/{txid}/hex from `hex`;
   * `unknownInBulk` are txids the bulk read answers with an error, as it does for one it has not indexed yet. */
  function bulkFetch(hex: Record<string, string>, unknownInBulk: string[] = []) {
    const requests: { url: string; method: string; txids?: string[] }[] = [];
    const fetchFn = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const path = url.slice(BASE.length);
      if (path === '/txs/hex' && init?.method === 'POST') {
        const { txids } = JSON.parse(String(init.body)) as { txids: string[] };
        requests.push({ url, method: 'POST', txids });
        if (txids.length > 20) return new Response('"Maximum number of transactions per request has been exceeded"', { status: 400 });
        return new Response(
          JSON.stringify(txids.map((txid) => (hex[txid] && !unknownInBulk.includes(txid) ? { txid, hex: hex[txid], blockheight: 1 } : { txid, error: 'unknown' }))),
          { status: 200 },
        );
      }
      requests.push({ url, method: init?.method ?? 'GET' });
      if (path.endsWith('/confirmed/history')) return new Response(JSON.stringify({ result: Object.keys(hex).map((txid, i) => ({ tx_hash: txid, height: i + 1 })) }), { status: 200 });
      if (path.endsWith('/unconfirmed/history')) return new Response(JSON.stringify({ result: [] }), { status: 200 });
      const one = /^\/tx\/([0-9a-f]{64})\/hex$/.exec(path);
      if (one && hex[one[1]]) return new Response(hex[one[1]], { status: 200 });
      return new Response('Not Found', { status: 404 });
    }) as typeof fetch;
    return { fetchFn, requests };
  }

  it('posts the txids 20 a request, paced, and leaves out a txid it could not read', async () => {
    const hex: Record<string, string> = {};
    for (let n = 1; n <= 45; n++) hex[txidOf(n)] = mintTxHex('cairn');
    const { fetchFn, requests } = bulkFetch(hex, [txidOf(7)]);
    const delays: number[] = [];
    const reader = new WhatsOnChainReader({ baseUrl: BASE, fetch: fetchFn, delay: async (ms) => void delays.push(ms) });
    const found = await reader.getTransactionHexes([...Object.keys(hex), txidOf(99)]);
    expect(requests.map((request) => [request.method, request.url, request.txids?.length])).toEqual([
      ['POST', `${BASE}/txs/hex`, 20],
      ['POST', `${BASE}/txs/hex`, 20],
      ['POST', `${BASE}/txs/hex`, 6],
    ]);
    expect(delays).toEqual([350, 350]);
    expect(found.size).toBe(44);
    expect(found.has(txidOf(7))).toBe(false);
    expect(found.has(txidOf(99))).toBe(false);
    expect(found.get(txidOf(1))).toBe(hex[txidOf(1)]);
  });

  it('lets the licence check read a long history in bulk, and one at a time only what the bulk read missed', async () => {
    const hex: Record<string, string> = {};
    for (let n = 1; n <= 44; n++) hex[txidOf(n)] = mintTxHex('cairn');
    hex[txidOf(45)] = mintTxHex('postern', ADDRESS);
    const { fetchFn, requests } = bulkFetch(hex, [txidOf(45)]);
    const reader = new WhatsOnChainReader({ baseUrl: BASE, fetch: fetchFn, delay: async () => {} });
    expect(await findLicence(PUBLIC_KEY_HEX, 'postern', { reader })).toEqual({ txid: txidOf(45), vout: 0, collection: 'postern' });
    expect(requests.map((request) => `${request.method} ${request.url.slice(BASE.length)}`)).toEqual([
      `GET /address/${ADDRESS}/confirmed/history`,
      `GET /address/${ADDRESS}/unconfirmed/history`,
      'POST /txs/hex',
      'POST /txs/hex',
      'POST /txs/hex',
      `GET /tx/${txidOf(45)}/hex`,
    ]);
  });

  it('rejects when the bulk read fails, as any read does, rather than reading each of them one at a time', async () => {
    const hex = { [txidOf(1)]: mintTxHex('cairn'), [txidOf(2)]: mintTxHex('postern', ADDRESS) };
    const requests: string[] = [];
    const fetchFn = (async (input: string | URL, init?: RequestInit) => {
      const path = String(input).slice(BASE.length);
      requests.push(`${init?.method ?? 'GET'} ${path}`);
      if (path === '/txs/hex') return new Response('teapot', { status: 418 });
      if (path.endsWith('/confirmed/history')) return new Response(JSON.stringify([{ tx_hash: txidOf(1), height: 1 }, { tx_hash: txidOf(2), height: 2 }]), { status: 200 });
      if (path.endsWith('/unconfirmed/history')) return new Response(JSON.stringify({ result: [] }), { status: 200 });
      return new Response(hex[path.slice(4, 68)], { status: 200 });
    }) as typeof fetch;
    const reader = new WhatsOnChainReader({ baseUrl: BASE, fetch: fetchFn, delay: async () => {} });
    await expect(findLicence(PUBLIC_KEY_HEX, 'postern', { reader })).rejects.toThrow('WhatsOnChain said 418');
    expect(requests.slice(2)).toEqual(['POST /txs/hex']);
  });
});

describe('WhatsOnChainReader time limit', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const TXID = 'c'.repeat(64);

  // Taken before useFakeTimers, so it counts real time.
  const realSetTimeout = setTimeout;

  /** `work` on a starved host: its answer lands 1.5 s of real time late, past vi.waitFor's own 1 s limit. */
  const starved = <T>(work: Promise<T>) => work.then((value) => new Promise<T>((resolve) => realSetTimeout(() => resolve(value), 1_500)));

  /** A WhatsOnChain that never answers: the fetch rejects only when its signal aborts, as a real one does. */
  function silentFetch() {
    const signals: (AbortSignal | null | undefined)[] = [];
    const fetchFn = ((_input: string | URL, init?: RequestInit) => {
      signals.push(init?.signal);
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('This operation was aborted', 'AbortError')));
      });
    }) as typeof fetch;
    return { fetchFn, signals };
  }

  /** How `work` has ended so far: nothing while it is still waiting. */
  function watch(work: Promise<unknown>) {
    const seen: { value?: unknown; error?: unknown } = {};
    work.then(
      (value) => (seen.value = value),
      (error: unknown) => (seen.error = error),
    );
    return seen;
  }

  const reads: [string, (reader: InstanceType<typeof WhatsOnChainReader>) => Promise<unknown>][] = [
    ['getAddressHistory', (reader) => reader.getAddressHistory('addr1')],
    ['getUnconfirmedAddressHistory', (reader) => reader.getUnconfirmedAddressHistory('addr1')],
    ['getTransactionHex', (reader) => reader.getTransactionHex(TXID)],
    ['getTransactionHexes', (reader) => reader.getTransactionHexes([TXID])],
  ];

  it.each(reads)('%s gives up after 30 s with no answer, aborting the fetch and not asking again', async (_name, read) => {
    const { fetchFn, signals } = silentFetch();
    const seen = watch(read(new WhatsOnChainReader({ fetch: fetchFn, delay: async () => {} })));
    await vi.advanceTimersByTimeAsync(29_999);
    expect(seen).toEqual({});
    expect(signals[0]?.aborted ?? false).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(seen.error).toBeInstanceOf(ChainError);
    expect((seen.error as Error).message).toBe('WhatsOnChain did not answer within 30 seconds.');
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(true);
  });

  it('holds the default fetch to the same limit', async () => {
    const { fetchFn, signals } = silentFetch();
    vi.stubGlobal('fetch', fetchFn);
    const seen = watch(new WhatsOnChainReader({ delay: async () => {} }).getTransactionHex(TXID));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(seen.error).toBeInstanceOf(ChainError);
    expect(signals).toHaveLength(1);
  });

  it("still aborts on a caller's own signal", async () => {
    const { fetchFn, signals } = silentFetch();
    const reader = new WhatsOnChainReader({ fetch: fetchFn, delay: async () => {} });
    const caller = new AbortController();
    const request = (reader as unknown as { request(path: string, init?: RequestInit): Promise<Response> }).request.bind(reader);
    watch(request('/txs/hex', { signal: caller.signal }));
    await vi.advanceTimersByTimeAsync(0);
    expect(signals[0]?.aborted).toBe(false);
    caller.abort();
    expect(signals[0]?.aborted).toBe(true);
  });

  it('does not cut off a body still coming 145 s after its headers, a piece every 29 s', async () => {
    const fetchFn = (async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          ['00', '11', '22', '33', 'ff\n'].forEach((piece, i, pieces) =>
            setTimeout(() => {
              controller.enqueue(new TextEncoder().encode(piece));
              if (i === pieces.length - 1) controller.close();
            }, 29_000 * (i + 1)),
          );
        },
      });
      return new Response(body, { status: 200 });
    }) as typeof fetch;
    const seen = watch(starved(new WhatsOnChainReader({ fetch: fetchFn, delay: async () => {} }).getTransactionHex(TXID)));
    await vi.advanceTimersByTimeAsync(145_000);
    // vi.waitFor keeps its own 1 s of real time, which testTimeout does not raise: each wait here says its own.
    await vi.waitFor(() => expect(seen).toEqual({ value: '00112233ff' }), { timeout: 30_000 });
  });

  it('makes a licence check reject, not wait for ever, when WhatsOnChain never answers', async () => {
    const reader = new WhatsOnChainReader({ fetch: silentFetch().fetchFn, delay: async () => {} });
    const seen = watch(licenceStatus(PUBLIC_KEY_HEX, 'postern', { reader }));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(seen.error).toBeInstanceOf(ChainError);
    expect((seen.error as Error).message).toContain('WhatsOnChain did not answer');
  });
});

describe('WhatsOnChainReader bodies that stall', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const TXID = 'c'.repeat(64);
  const encode = (text: string) => new TextEncoder().encode(text);

  /** A body that sends `pieces`, one every `everyMs`, then ends if `ends`; aborting the request errors it, as fetch does. */
  function pacedBody(signal: AbortSignal | null | undefined, pieces: string[], everyMs: number, ends: boolean) {
    return new ReadableStream<Uint8Array>({
      start(controller) {
        const timers = pieces.map((piece, i) =>
          setTimeout(() => {
            controller.enqueue(encode(piece));
            if (ends && i === pieces.length - 1) controller.close();
          }, everyMs * (i + 1)),
        );
        signal?.addEventListener('abort', () => {
          timers.forEach(clearTimeout);
          controller.error(new DOMException('This operation was aborted', 'AbortError'));
        });
      },
    });
  }

  /** Answers call n with `answer(n)`: a status and a body made for that request; keeps each request's signal. */
  function fetchOf(answer: (call: number) => { status: number; body: (signal: AbortSignal | null | undefined) => ReadableStream<Uint8Array> | string }) {
    const signals: AbortSignal[] = [];
    const fetchFn = (async (_input: string | URL, init?: RequestInit) => {
      const signal = init?.signal as AbortSignal;
      signals.push(signal);
      const { status, body } = answer(signals.length - 1);
      return new Response(body(signal), { status });
    }) as typeof fetch;
    return { fetchFn, signals };
  }

  /** Headers, then nothing. */
  const stalled = (signal: AbortSignal | null | undefined) => pacedBody(signal, [], 0, false);

  function watch(work: Promise<unknown>) {
    const seen: { value?: unknown; error?: unknown } = {};
    work.then(
      (value) => (seen.value = value),
      (error: unknown) => (seen.error = error),
    );
    return seen;
  }

  const readerFor = (fetchFn: typeof fetch) => new WhatsOnChainReader({ fetch: fetchFn, delay: async () => {} });

  const reads: [string, (reader: InstanceType<typeof WhatsOnChainReader>) => Promise<unknown>, string][] = [
    ['getAddressHistory', (reader) => reader.getAddressHistory('addr1'), '[]'],
    ['getUnconfirmedAddressHistory', (reader) => reader.getUnconfirmedAddressHistory('addr1'), '[]'],
    ['getTransactionHex', (reader) => reader.getTransactionHex(TXID), '00ff'],
    ['getTransactionHexes', (reader) => reader.getTransactionHexes([TXID]), '[]'],
  ];

  async function expectGivenUp(seen: { value?: unknown; error?: unknown }, signals: AbortSignal[]) {
    await vi.advanceTimersByTimeAsync(29_999);
    expect(seen).toEqual({});
    expect(signals[0]?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(seen.error).toBeInstanceOf(ChainError);
    expect((seen.error as Error).message).toBe('WhatsOnChain did not answer within 30 seconds.');
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(true);
  }

  it.each(reads)('%s gives up on a 200 whose body never ends, aborting the fetch and not asking again', async (_name, read) => {
    const { fetchFn, signals } = fetchOf(() => ({ status: 200, body: stalled }));
    await expectGivenUp(watch(read(readerFor(fetchFn))), signals);
  });

  it.each(reads)('%s gives up on a refusal whose body never ends', async (_name, read) => {
    const { fetchFn, signals } = fetchOf(() => ({ status: 500, body: stalled }));
    await expectGivenUp(watch(read(readerFor(fetchFn))), signals);
  });

  it('reads whole a body that sends a piece every 20 s for 100 s', async () => {
    const { fetchFn, signals } = fetchOf(() => ({ status: 200, body: (signal) => pacedBody(signal, ['00', '11', '22', '33', '44'], 20_000, true) }));
    const seen = watch(readerFor(fetchFn).getTransactionHex(TXID));
    await vi.advanceTimersByTimeAsync(100_000);
    await vi.waitFor(() => expect(seen).toEqual({ value: '0011223344' }), { timeout: 30_000 });
    expect(signals[0]?.aborted).toBe(false);
  });

  it.each(reads)('%s leaves no timer pending after a read that ended well', async (_name, read, answer) => {
    const { fetchFn } = fetchOf(() => ({ status: 200, body: () => answer }));
    const seen = watch(read(readerFor(fetchFn)));
    await vi.waitFor(() => expect(seen).toHaveProperty('value'), { timeout: 30_000 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('aborts the request of a 429 whose body never ends, not the next one, whose answer it returns', async () => {
    const { fetchFn, signals } = fetchOf((call) => (call === 0 ? { status: 429, body: stalled } : { status: 200, body: () => '00ff\n' }));
    await expect(readerFor(fetchFn).getTransactionHex(TXID)).resolves.toBe('00ff');
    expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);
  });

  it('aborts every request of a 429 it gives up on after the last try', async () => {
    const { fetchFn, signals } = fetchOf(() => ({ status: 429, body: stalled }));
    await expect(readerFor(fetchFn).getTransactionHex(TXID)).rejects.toMatchObject({ name: 'ChainError', status: 429 });
    expect(signals.map((signal) => signal.aborted)).toEqual([true, true, true]);
  });
});

describe('WhatsOnChainReader bodies that break part way (mw-l4ru9j1)', () => {
  const TXID = 'c'.repeat(64);
  const broken = new TypeError('terminated');

  /** Headers and a first piece, then the connection breaks: the stream errors, as fetch's does. */
  function breaks(status = 200): Response {
    let sent = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) return controller.error(broken);
        sent = true;
        controller.enqueue(new TextEncoder().encode('00'));
      },
    });
    return new Response(body, { status });
  }

  function readerOf(answer: (call: number) => Response) {
    const count = { calls: 0 };
    const delays: number[] = [];
    const fetchFn = (async () => answer(count.calls++)) as typeof fetch;
    const reader = new WhatsOnChainReader({ fetch: fetchFn, delay: async (ms) => void delays.push(ms) });
    return { reader, count, delays };
  }

  it('asks again after a 200 body that breaks once, and returns the whole answer', async () => {
    const { reader, count, delays } = readerOf((call) => (call === 0 ? breaks() : new Response('00ff\n', { status: 200 })));
    await expect(reader.getTransactionHex(TXID)).resolves.toBe('00ff');
    expect(count.calls).toBe(2);
    expect(delays).toEqual([500]);
  });

  it('gives up on a 200 body that breaks every time, after 3 tries, with a ChainError whose cause is the break', async () => {
    const { reader, count, delays } = readerOf(() => breaks());
    const error = await reader.getTransactionHex(TXID).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ChainError);
    expect((error as Error).message).toContain('Could not reach WhatsOnChain after 3 tries');
    expect((error as Error).cause).toBe(broken);
    expect(count.calls).toBe(3);
    expect(delays).toEqual([500, 1000]);
  });

  it('is a ChainError with the status, not tried again, for a 404 body that breaks', async () => {
    const { reader, count } = readerOf(() => breaks(404));
    const error = await reader.getUnconfirmedAddressHistory('addr1').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ChainError);
    expect(error).toMatchObject({ status: 404, message: 'WhatsOnChain said 404' });
    expect(count.calls).toBe(1);
  });
});
