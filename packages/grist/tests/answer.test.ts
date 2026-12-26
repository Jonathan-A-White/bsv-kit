import { afterEach, describe, expect, it, vi } from 'vitest';
import { door } from 'bsv-kit/bsv';
import { grist } from '../src/index.js';
import { BASE, MILL, PHONE, PHONE_KEY, fakeBackend, stalledBody, type FakeBackend, type FakeRecord } from './support/backend.js';
import fixture from './fixtures/postern-grist.json' with { type: 'json' };

const { awaitAnswer, decryptAnswer } = grist;
const TXID = fixture.answers.answered.plaintext.re;

const answerRecord = (status: 'answered' | 'refused' | 'failed', seq: number, over: Partial<FakeRecord> = {}): FakeRecord => ({
  seq,
  txid: `direct:${String(seq).padStart(64, '0')}`,
  class: 'grist',
  to: PHONE.publicKeyHex,
  from: MILL.publicKeyHex,
  ct: fixture.answers[status].envelope.ct,
  signer: MILL.publicKeyHex,
  ...over,
});

const setup = (): { backend: FakeBackend; d: InstanceType<typeof door.Door> } => {
  const backend = fakeBackend();
  return { backend, d: new door.Door({ baseUrl: BASE, key: PHONE_KEY, fetch: backend.fetch }) };
};
const opts = (d: InstanceType<typeof door.Door>, extra: object = {}) => ({ door: d, key: PHONE_KEY, mill: MILL.publicKeyHex, intervalMs: 1, ...extra });

describe('decryptAnswer', () => {
  it('reads each answer Postern sealed from the mill, with the app key', () => {
    for (const status of ['answered', 'refused', 'failed'] as const) {
      expect(decryptAnswer(fixture.answers[status].envelope.ct, PHONE_KEY)).toEqual(fixture.answers[status].plaintext);
    }
  });

  it('gives the answer record of section 19: re, status, answer, reason, grind', () => {
    const answered = decryptAnswer(fixture.answers.answered.envelope.ct, PHONE_KEY);
    expect(answered.re).toBe(TXID);
    expect(answered.status).toBe('answered');
    expect(answered.answer).toMatchObject({ responseType: 'sweep-result' });
    expect(answered.grind).toMatchObject({ app: 'cairn', kind: 'sweep', v: '1.1' });
    expect(decryptAnswer(fixture.answers.refused.envelope.ct, PHONE_KEY).reason).toMatch(/licence/);
  });

  it('says the sealer when asked: the BRC-78 header names who sealed it', () => {
    expect(grist.sealerOf(fixture.answers.answered.envelope.ct)).toBe(MILL.publicKeyHex);
  });

  it('throws on a record that is not an answer', () => {
    // sealed to the mill, not to the app: the app key cannot open it
    expect(() => decryptAnswer(fixture.grist.envelope.ct, PHONE_KEY)).toThrow();
  });
});

describe('awaitAnswer', () => {
  it('resolves on the record whose re is the txid', async () => {
    const { backend, d } = setup();
    backend.records = [answerRecord('answered', 3)];
    const answer = await awaitAnswer(TXID, opts(d));
    expect(answer).toEqual(fixture.answers.answered.plaintext);
  });

  it('resolves a refused or failed answer too, for the caller to read the status', async () => {
    for (const status of ['refused', 'failed'] as const) {
      const { backend, d } = setup();
      backend.records = [answerRecord(status, 1)];
      expect((await awaitAnswer(TXID, opts(d))).status).toBe(status);
    }
  });

  it('ignores records that are not the answer: another re, another class, another sender, a signer that is not the mill, one it cannot open', async () => {
    const { backend, d } = setup();
    backend.records = [
      answerRecord('answered', 1, { class: 'message' }),
      answerRecord('answered', 2, { from: PHONE.publicKeyHex }),
      answerRecord('answered', 3, { signer: PHONE.publicKeyHex }),
      answerRecord('answered', 4, { to: MILL.publicKeyHex }),
      answerRecord('answered', 5, { ct: fixture.grist.envelope.ct }),
      answerRecord('answered', 6, { ct: 'not base64 at all!' }),
    ];
    // the test ends the wait itself on the second poll, so the host's speed does not decide how many polls there are
    const stop = new AbortController();
    backend.onPoll = (n) => {
      if (n === 2) stop.abort();
    };
    const answer = await awaitAnswer('direct:' + 'f'.repeat(64), opts(d, { signal: stop.signal })).catch((e: unknown) => e);
    // none of them answers that txid: it keeps waiting until the signal stops it
    expect((answer as Error).name).toBe('AbortError');
    expect(backend.polls()).toBeGreaterThan(1);
  });

  it('polls while pending, then resolves when the answer arrives', async () => {
    const { backend, d } = setup();
    backend.onPoll = (n) => {
      if (n === 3) backend.records = [answerRecord('answered', 7)];
    };
    const answer = await awaitAnswer(TXID, opts(d));
    expect(answer.status).toBe('answered');
    expect(backend.polls()).toBe(3);
  });

  it('pages from the cursor the backend gave, not from the start every time', async () => {
    const { backend, d } = setup();
    backend.records = [answerRecord('answered', 1, { class: 'message' })];
    backend.onPoll = (n) => {
      if (n === 2) backend.records = [...backend.records, answerRecord('answered', 2)];
    };
    await awaitAnswer(TXID, opts(d));
    const since = backend.seen.filter((s) => s.path.startsWith('/messages?since=')).map((s) => s.path);
    expect(since).toEqual(['/messages?since=0', '/messages?since=1']);
  });

  describe('starts from the grist, not from the start of the key\'s history (mw-026yqg.5)', () => {
    // fifty older answers to other grists, then this grist at seq 51, then its answer at 52
    const history = (backend: FakeBackend): void => {
      const older = Array.from({ length: 50 }, (_, i) => answerRecord('answered', i + 1, { class: 'message' }));
      const gristRecord = answerRecord('answered', 51, { txid: TXID, class: 'grist', from: PHONE.publicKeyHex, to: MILL.publicKeyHex, signer: PHONE.publicKeyHex });
      backend.records = [...older, gristRecord, answerRecord('answered', 52)];
    };
    const pages = (backend: FakeBackend): string[] => backend.seen.filter((s) => s.path.startsWith('/messages?since=')).map((s) => s.path);

    it('looks the grist up by its txid and reads from its seq, never from 0', async () => {
      const { backend, d } = setup();
      history(backend);
      const answer = await awaitAnswer(TXID, opts(d));
      expect(answer).toEqual(fixture.answers.answered.plaintext);
      expect(backend.seen.map((s) => s.path)).toEqual([`/messages?txid=${encodeURIComponent(TXID)}`, '/messages?since=51']);
    });

    it('takes the grist\'s seq from the caller when it has it (sendGristRecord returns it), and looks nothing up', async () => {
      const { backend, d } = setup();
      history(backend);
      await awaitAnswer(TXID, opts(d, { seq: 51 }));
      expect(backend.seen.map((s) => s.path)).toEqual(['/messages?since=51']);
    });

    it('reads from 0 only when the backend does not name the grist', async () => {
      const { backend, d } = setup();
      backend.records = [answerRecord('answered', 1)];
      await awaitAnswer(TXID, opts(d));
      expect(pages(backend)).toEqual(['/messages?since=0']);
    });

    it('keeps paging from the cursor after the first page', async () => {
      const { backend, d } = setup();
      history(backend);
      backend.records = backend.records.filter((r) => r.seq !== 52);
      backend.onPoll = (n) => {
        if (n === 2) backend.records = [...backend.records, answerRecord('answered', 52)];
      };
      await awaitAnswer(TXID, opts(d));
      expect(pages(backend)).toEqual(['/messages?since=51', '/messages?since=51']);
    });
  });

  it('defaults to a 20 second poll', () => {
    expect(grist.POLL_INTERVAL_MS).toBe(20_000);
  });

  it('asks /api/me for the mill key when none is given', async () => {
    const { backend, d } = setup();
    backend.records = [answerRecord('answered', 1)];
    await awaitAnswer(TXID, { door: d, key: PHONE_KEY, intervalMs: 1 });
    expect(backend.seen.map((s) => s.path)).toContain('/me');
  });

  it('rejects cleanly when aborted between polls, and does not poll again', async () => {
    const { backend, d } = setup();
    const controller = new AbortController();
    backend.onPoll = (n) => {
      if (n === 2) setTimeout(() => controller.abort(), 0);
    };
    const err = await awaitAnswer(TXID, opts(d, { intervalMs: 50, signal: controller.signal })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(grist.AwaitAbortedError);
    expect((err as Error).name).toBe('AbortError');
    const polls = backend.polls();
    await new Promise((r) => setTimeout(r, 120));
    expect(backend.polls()).toBe(polls);
  });

  it('rejects at once for a signal already aborted, polling nothing', async () => {
    const { backend, d } = setup();
    const err = await awaitAnswer(TXID, opts(d, { signal: AbortSignal.abort() })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(grist.AwaitAbortedError);
    expect(backend.seen).toEqual([]);
  });

  it('rejects cleanly when aborted during a poll that never answers', async () => {
    const backend = fakeBackend();
    const hang = ((input: string | URL, init?: RequestInit) =>
      String(input).includes('/messages?since=')
        ? new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('fetch aborted'))))
        : backend.fetch(input, init)) as typeof fetch;
    const d = new door.Door({ baseUrl: BASE, key: PHONE_KEY, fetch: hang });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    const err = await awaitAnswer(TXID, opts(d, { signal: controller.signal })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(grist.AwaitAbortedError);
  });

  it('lets a backend failure through, for the caller to decide', async () => {
    const { d } = setup();
    d.fetch = async () => new Response('{}', { status: 500 });
    await expect(awaitAnswer(TXID, opts(d))).rejects.toThrow(/500/);
  });
});

describe('readAnswerPage', () => {
  const page = (d: InstanceType<typeof door.Door>, since: number, extra: object = {}) =>
    grist.readAnswerPage(TXID, { door: d, key: PHONE_KEY, mill: MILL.publicKeyHex, since, ...extra });

  it('returns null and the cursor while pending, then the answer, across two calls', async () => {
    const { backend, d } = setup();
    backend.records = [answerRecord('answered', 1, { class: 'message' })];
    const first = await page(d, 0);
    expect(first).toEqual({ answer: null, next: 1 });
    backend.records = [...backend.records, answerRecord('answered', 2)];
    const second = await page(d, first.next);
    expect(second.answer).toEqual(fixture.answers.answered.plaintext);
    expect(second.next).toBe(2);
    expect(backend.seen.filter((s) => s.path.startsWith('/messages?since=')).map((s) => s.path)).toEqual(['/messages?since=0', '/messages?since=1']);
  });

  it('makes one request, and none to /api/me when the mill is given', async () => {
    const { backend, d } = setup();
    await page(d, 0);
    expect(backend.polls()).toBe(1);
    expect(backend.seen.map((s) => s.path)).toEqual(['/messages?since=0']);
  });

  it('never moves the cursor back', async () => {
    const { d } = setup();
    expect(await page(d, 9)).toEqual({ answer: null, next: 9 });
  });

  it('resolves a refused answer too, and asks /api/me for the mill when none is given', async () => {
    const { backend, d } = setup();
    backend.records = [answerRecord('refused', 1)];
    const { answer } = await grist.readAnswerPage(TXID, { door: d, key: PHONE_KEY, since: 0 });
    expect(answer?.status).toBe('refused');
    expect(backend.seen.map((s) => s.path)).toContain('/me');
  });

  it('ignores a record that is not the answer, as awaitAnswer does', async () => {
    const { backend, d } = setup();
    backend.records = [answerRecord('answered', 1, { signer: PHONE.publicKeyHex }), answerRecord('answered', 2, { ct: 'not base64 at all!' })];
    expect(await page(d, 0)).toEqual({ answer: null, next: 2 });
  });

  it('lets a backend failure through, and rejects with AwaitAbortedError when the signal aborts', async () => {
    const { d } = setup();
    d.fetch = async () => new Response('{}', { status: 500 });
    await expect(page(d, 0)).rejects.toThrow(/500/);
    await expect(page(d, 0, { signal: AbortSignal.abort() })).rejects.toBeInstanceOf(grist.AwaitAbortedError);
  });

  it('carries the optional reading_result of an answer', async () => {
    const { backend, d } = setup();
    const withReading = { ...fixture.answers.answered.plaintext, reading_result: { score: 0.9 } };
    const { EncryptedMessage, PrivateKey, Utils } = await import('@bsv/sdk');
    const ct = Utils.toBase64(
      EncryptedMessage.encrypt(Utils.toArray(JSON.stringify(withReading), 'utf8'), PrivateKey.fromHex(MILL.privateKeyHex), PrivateKey.fromHex(PHONE.privateKeyHex).toPublicKey()),
    );
    backend.records = [answerRecord('answered', 1, { ct })];
    const { answer } = await page(d, 0);
    expect(answer?.reading_result).toEqual({ score: 0.9 });
  });
});

describe('a /messages page whose body never finishes (mw-k8ndoj1)', () => {
  afterEach(() => vi.useRealTimers());

  /** A door on the fake Postern whose pages matching `route` send headers (or nothing at all) and no body. */
  const stalling = (route: string, headers = true) => {
    const backend = fakeBackend();
    const signals: AbortSignal[] = [];
    const fetchImpl = ((input: string | URL, init?: RequestInit) => {
      if (!String(input).includes(route)) return backend.fetch(input, init);
      signals.push(init!.signal!);
      return headers ? Promise.resolve(stalledBody(init)) : new Promise<Response>(() => {});
    }) as typeof fetch;
    return { d: new door.Door({ baseUrl: BASE, key: PHONE_KEY, fetch: fetchImpl }), signals };
  };
  /** Runs `work` under the fake clock until `ms` have passed: 'pending', its value, or its error. */
  const after = async (work: Promise<unknown>, ms: number): Promise<() => unknown> => {
    let outcome: unknown = 'pending';
    void work.then(
      (v) => (outcome = v),
      (e: unknown) => (outcome = e),
    );
    await vi.advanceTimersByTimeAsync(ms);
    return () => outcome;
  };

  for (const [what, route, seq] of [['a page of the wait', '/messages?since=', 0], ['the lookup of the grist', '/messages?txid=', undefined]] as const) {
    it(`ends ${what} as a page with no headers does, and aborts its request`, async () => {
      vi.useFakeTimers();
      for (const headers of [false, true]) {
        const { d, signals } = stalling(route, headers);
        const outcome = await after(awaitAnswer(TXID, opts(d, { seq })), door.API_TIMEOUT_MS - 1);
        expect(outcome()).toBe('pending');
        await vi.advanceTimersByTimeAsync(1);
        expect(outcome()).toBeInstanceOf(door.ApiTimeoutError);
        expect((outcome() as InstanceType<typeof door.ApiTimeoutError>).sent).toBe(false);
        expect(signals.map((s) => s.aborted)).toEqual([true]);
      }
    });
  }

  it("the caller's own abort during a stalled body is still an AwaitAbortedError", async () => {
    vi.useFakeTimers();
    const { d, signals } = stalling('/messages?since=');
    const controller = new AbortController();
    const outcome = await after(awaitAnswer(TXID, opts(d, { seq: 0, signal: controller.signal })), 1_000);
    expect(outcome()).toBe('pending');
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(outcome()).toBeInstanceOf(grist.AwaitAbortedError);
    expect(signals.map((s) => s.aborted)).toEqual([true]);
  });
});

describe('a /messages page that fails (mw-dav23jp)', () => {
  for (const [what, route, seq] of [['a page of the wait', '/messages?since=', 0], ['the lookup of the grist', '/messages?txid=', undefined]] as const) {
    it(`${what} throws with the status and aborts the request whose body it never reads`, async () => {
      const backend = fakeBackend();
      const signals: AbortSignal[] = [];
      const fetchImpl = ((input: string | URL, init?: RequestInit) => {
        if (!String(input).includes(route)) return backend.fetch(input, init);
        signals.push(init!.signal!);
        return Promise.resolve(stalledBody(init, 500));
      }) as typeof fetch;
      const d = new door.Door({ baseUrl: BASE, key: PHONE_KEY, fetch: fetchImpl });
      await expect(awaitAnswer(TXID, opts(d, { seq }))).rejects.toThrow('500 to /api/messages');
      expect(signals.map((s) => s.aborted)).toEqual([true]);
    });
  }
});
