import { EncryptedMessage, PrivateKey, Utils } from '@bsv/sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { door } from 'bsv-kit/bsv';
import { grist } from '../src/index.js';
import { BASE, MILL, PHONE, PHONE_KEY, bytesOf, fakeBackend, fromHex, stalledBody } from './support/backend.js';
import fixture from './fixtures/postern-grist.json' with { type: 'json' };

const { sendGrist } = grist;
const INPUT = { schemaVersion: '1.1', requestType: 'sweep', place: { name: 'Top drawer', path: 'Kitchen -> Top drawer' } };
const photo = (n: number, mime = 'image/jpeg') => ({ bytes: Uint8Array.from({ length: 10 + n }, (_, i) => (i * 7 + n) & 0xff), mime });

function setup() {
  const backend = fakeBackend();
  const d = new door.Door({ baseUrl: BASE, key: PHONE_KEY, fetch: backend.fetch });
  return { backend, d };
}

/** The record the app posted: its envelope and the script's payload, read back. */
function postedEnvelope(seen: { method: string; path: string; body?: Uint8Array }[]) {
  const post = seen.find((s) => s.method === 'POST' && s.path === '/messages')!;
  const { scriptHex } = JSON.parse(Buffer.from(post.body!).toString('utf-8')) as { scriptHex: string };
  return { scriptHex, ...grist.readRecordScript(scriptHex) };
}

const decryptAsMill = (ct: string): unknown =>
  JSON.parse(Utils.toUTF8(EncryptedMessage.decrypt(Utils.toArray(ct, 'base64'), PrivateKey.fromHex(MILL.privateKeyHex))));

describe('sendGrist: the envelope', () => {
  it('posts a grist record to the mill whose ct decrypts, with the mill key, to the plaintext of section 19', async () => {
    const { backend, d } = setup();
    const txid = await sendGrist({ door: d, key: PHONE_KEY, app: 'cairn', kind: 'sweep', v: '1.1', input: INPUT, photos: [photo(1)], ts: fixture.ts });
    expect(txid).toBe(`direct:${'a'.repeat(64)}`);
    const { envelope } = postedEnvelope(backend.seen);
    expect(Object.keys(envelope)).toEqual(['v', 'kind', 'class', 'to', 'from', 'ts', 'ct']);
    expect(envelope).toMatchObject({ v: 1, kind: 'msg', class: 'grist', to: MILL.publicKeyHex, from: PHONE.publicKeyHex, ts: fixture.ts });
    const plain = decryptAsMill(envelope.ct as string) as Record<string, unknown>;
    expect(Object.keys(plain)).toEqual(['grist', 'input', 'attachments']);
    expect(plain.grist).toEqual({ app: 'cairn', kind: 'sweep', v: '1.1' });
    expect(plain.input).toEqual(INPUT);
    expect(plain.attachments).toHaveLength(1);
  });

  it('carries model and effort in the grist header only when asked for', async () => {
    const { backend, d } = setup();
    await sendGrist({ door: d, key: PHONE_KEY, app: 'cairn', kind: 'sweep', v: '1.1', input: INPUT, photos: [], model: 'sonnet', effort: 'high' });
    const plain = decryptAsMill(postedEnvelope(backend.seen).envelope.ct as string) as { grist: unknown };
    expect(plain.grist).toEqual({ app: 'cairn', kind: 'sweep', v: '1.1', model: 'sonnet', effort: 'high' });
  });

  it('is sealed the way Postern seals: the same plaintext, sealed by the mill key reading what Postern sealed, and the same script framing', async () => {
    // Postern's recorded envelope decrypts with the mill key to the section 19 plaintext ...
    const posterns = decryptAsMill(fixture.grist.envelope.ct);
    expect(posterns).toEqual(JSON.parse(fixture.grist.plaintext));
    expect(Object.keys(posterns as object)).toEqual(['grist', 'input', 'attachments']);
    // ... and ours, for the same input, has the same shape and the same script framing around it.
    const { backend, d } = setup();
    const vectorGrist = JSON.parse(fixture.grist.plaintext) as { grist: { app: string; kind: string; v: string }; input: unknown };
    await sendGrist({ door: d, key: PHONE_KEY, ...vectorGrist.grist, input: vectorGrist.input, photos: [photo(1)], ts: fixture.ts });
    const ours = postedEnvelope(backend.seen);
    const theirs = grist.readRecordScript(fixture.grist.scriptHex);
    expect(Object.keys(ours.envelope)).toEqual(Object.keys(theirs.envelope));
    expect({ ...ours.envelope, ct: '' }).toEqual({ ...theirs.envelope, ct: '' });
    const plain = decryptAsMill(ours.envelope.ct as string) as { grist: unknown; input: unknown };
    expect({ grist: plain.grist, input: plain.input }).toEqual({ grist: vectorGrist.grist, input: vectorGrist.input });
    expect(ours.scriptHex.slice(0, 26)).toBe(fixture.grist.scriptHex.slice(0, 26));
  });

  it('builds the record script as Postern does: encodeRecordScript, byte for byte, for the payload Postern made', () => {
    expect(grist.recordScriptHex(fixture.grist.envelope as grist.Envelope)).toBe(fixture.grist.scriptHex);
    expect(grist.recordScriptHex(fixture.answers.answered.envelope as grist.Envelope)).toBe(fixture.answers.answered.scriptHex);
  });

  it('refuses a request whose record would not fit before anything is sent', async () => {
    const { backend, d } = setup();
    await expect(
      sendGrist({ door: d, key: PHONE_KEY, app: 'cairn', kind: 'sweep', v: '1.1', input: { text: 'x'.repeat(20_000) }, photos: [] }),
    ).rejects.toBeInstanceOf(grist.GristInputError);
    expect(backend.seen.filter((s) => s.method === 'POST')).toEqual([]);
  });

  it('asks for the mill key from /api/me, or uses the one it is given and does not ask', async () => {
    const a = setup();
    await sendGrist({ door: a.d, key: PHONE_KEY, app: 'cairn', kind: 'sweep', v: '1.1', input: INPUT, photos: [] });
    expect(a.backend.seen.map((s) => s.path)).toContain('/me');
    const b = setup();
    await sendGrist({ door: b.d, key: PHONE_KEY, app: 'cairn', kind: 'sweep', v: '1.1', input: INPUT, photos: [], mill: MILL.publicKeyHex });
    expect(b.backend.seen.map((s) => s.path)).not.toContain('/me');
  });

  it('refuses to send when the backend names no mill key', async () => {
    const { backend, d } = setup();
    backend.mill = '';
    await expect(sendGrist({ door: d, key: PHONE_KEY, app: 'cairn', kind: 'sweep', v: '1.1', input: INPUT, photos: [] })).rejects.toThrow(/mill/);
  });
});

describe('sendGrist: the photos', () => {
  it('refuses 5 photos before any upload', async () => {
    const { backend, d } = setup();
    const photos = [1, 2, 3, 4, 5].map((n) => photo(n));
    await expect(sendGrist({ door: d, key: PHONE_KEY, app: 'cairn', kind: 'sweep', v: '1.1', input: INPUT, photos })).rejects.toBeInstanceOf(grist.GristInputError);
    expect(backend.seen).toEqual([]);
  });

  it('accepts 4', async () => {
    const { backend, d } = setup();
    await sendGrist({ door: d, key: PHONE_KEY, app: 'cairn', kind: 'sweep', v: '1.1', input: INPUT, photos: [1, 2, 3, 4].map((n) => photo(n)) });
    expect(backend.seen.filter((s) => s.path === '/blobs')).toHaveLength(4);
  });

  it('refuses a type a grist does not carry, and an oversize photo, before any upload', async () => {
    for (const bad of [photo(1, 'application/pdf'), photo(1, 'image/gif'), { bytes: new Uint8Array(grist.MAX_PHOTO_BYTES + 1), mime: 'image/png' }]) {
      const { backend, d } = setup();
      await expect(
        sendGrist({ door: d, key: PHONE_KEY, app: 'cairn', kind: 'sweep', v: '1.1', input: INPUT, photos: [photo(2), bad] }),
      ).rejects.toBeInstanceOf(grist.GristInputError);
      expect(backend.seen).toEqual([]);
    }
  });

  it('uploads each photo sealed to the mill key and lists it by hash, size and mime', async () => {
    const { backend, d } = setup();
    const photos = [photo(1, 'image/jpeg'), photo(2, 'image/png'), photo(3, 'image/webp')];
    await sendGrist({ door: d, key: PHONE_KEY, app: 'cairn', kind: 'sweep', v: '1.1', input: INPUT, photos });
    const uploads = backend.seen.filter((s) => s.path === '/blobs');
    expect(uploads).toHaveLength(3);
    uploads.forEach((u, i) => {
      // The body is BRC-78 ciphertext, not the photo; the mill key opens it.
      expect(Buffer.from(u.body!).includes(Buffer.from(photos[i].bytes))).toBe(false);
      const opened = EncryptedMessage.decrypt(Array.from(u.body!), PrivateKey.fromHex(MILL.privateKeyHex));
      expect(Uint8Array.from(opened)).toEqual(photos[i].bytes);
    });
    const plain = decryptAsMill(postedEnvelope(backend.seen).envelope.ct as string) as { attachments: unknown[] };
    expect(plain.attachments).toEqual(
      uploads.map((u, i) => ({ hash: `${i + 1}`.padStart(64, 'b'), size: u.body!.length, mime: photos[i].mime })),
    );
    expect(Object.keys(plain.attachments[0] as object)).toEqual(['hash', 'size', 'mime']);
  });

  it('uploads every photo before it posts the record, and posts nothing when an upload fails', async () => {
    const { backend, d } = setup();
    await sendGrist({ door: d, key: PHONE_KEY, app: 'cairn', kind: 'sweep', v: '1.1', input: INPUT, photos: [photo(1), photo(2)] });
    const order = backend.seen.map((s) => `${s.method} ${s.path}`).filter((s) => s !== 'GET /me');
    expect(order).toEqual(['POST /blobs', 'POST /blobs', 'POST /messages']);

    const failing = setup();
    failing.backend.failBlobs = { status: 413, error: 'That image is too large.' };
    await expect(
      sendGrist({ door: failing.d, key: PHONE_KEY, app: 'cairn', kind: 'sweep', v: '1.1', input: INPUT, photos: [photo(1)] }),
    ).rejects.toMatchObject({ name: 'RefusedError', status: 413, message: 'That image is too large.' });
    expect(failing.backend.seen.some((s) => s.path === '/messages')).toBe(false);
  });

  it('reads the Postern fixture photo: sealed by Postern, opened with the mill key', () => {
    const opened = EncryptedMessage.decrypt(bytesOf(fixture.photo.sealedHex), PrivateKey.fromHex(MILL.privateKeyHex));
    expect(Uint8Array.from(opened)).toEqual(fromHex(fixture.photo.bytesHex));
  });
});

describe('sendGrist: what it will not send', () => {
  it('refuses an app or kind the mill would not name, and an empty version', async () => {
    for (const bad of [{ app: 'Cairn' }, { app: '' }, { kind: 'a b' }, { kind: 'x'.repeat(65) }, { v: ' ' }]) {
      const { backend, d } = setup();
      await expect(
        sendGrist({ door: d, key: PHONE_KEY, app: 'cairn', kind: 'sweep', v: '1.1', input: INPUT, photos: [], ...bad }),
      ).rejects.toBeInstanceOf(grist.GristInputError);
      expect(backend.seen).toEqual([]);
    }
  });

  it('turns a refusal of the post into a RefusedError with the backend’s words', async () => {
    const { backend, d } = setup();
    backend.failPost = { status: 403, error: 'An app key sends grist to the mill only.' };
    await expect(sendGrist({ door: d, key: PHONE_KEY, app: 'cairn', kind: 'sweep', v: '1.1', input: INPUT, photos: [] })).rejects.toMatchObject({
      name: 'RefusedError',
      status: 403,
      message: 'An app key sends grist to the mill only.',
    });
  });

  it('turns a gateway error into a BackendUnreachableError', async () => {
    const { backend, d } = setup();
    backend.failPost = { status: 503, error: 'Standby.' };
    await expect(sendGrist({ door: d, key: PHONE_KEY, app: 'cairn', kind: 'sweep', v: '1.1', input: INPUT, photos: [] })).rejects.toBeInstanceOf(
      door.BackendUnreachableError,
    );
  });
});

const MIB = 1024 * 1024;
const audio = (bytes: number, mime = 'audio/webm', name?: string) => ({ bytes: new Uint8Array(bytes).fill(7), mime, ...(name !== undefined ? { name } : {}) });

describe('sendGrist: attachments (audio, names)', () => {
  it('sends an audio/webm attachment with a name: the fake sees the upload, the record lists mime and name', async () => {
    const { backend, d } = setup();
    const clip = audio(2048, 'audio/webm', 'reading.webm');
    await sendGrist({ door: d, key: PHONE_KEY, app: 'spellforge', kind: 'tutor-turn', v: '1', input: INPUT, attachments: [clip] });
    const uploads = backend.seen.filter((s) => s.path === '/blobs');
    expect(uploads).toHaveLength(1);
    const opened = EncryptedMessage.decrypt(Array.from(uploads[0].body!), PrivateKey.fromHex(MILL.privateKeyHex));
    expect(Uint8Array.from(opened)).toEqual(clip.bytes);
    const plain = decryptAsMill(postedEnvelope(backend.seen).envelope.ct as string) as { attachments: unknown[] };
    expect(plain.attachments).toEqual([{ hash: '1'.padStart(64, 'b'), size: uploads[0].body!.length, mime: 'audio/webm', name: 'reading.webm' }]);
    expect(Object.keys(plain.attachments[0] as object)).toEqual(['hash', 'size', 'mime', 'name']);
  });

  it('accepts audio/ogg and audio/mp4, and drops a codec suffix from the mime', async () => {
    const { backend, d } = setup();
    await sendGrist({ door: d, key: PHONE_KEY, app: 'spellforge', kind: 'tutor-turn', v: '1', input: INPUT, attachments: [audio(10, 'audio/ogg'), audio(10, 'audio/mp4'), audio(10, 'audio/webm;codecs=opus')] });
    const plain = decryptAsMill(postedEnvelope(backend.seen).envelope.ct as string) as { attachments: { mime: string }[] };
    expect(plain.attachments.map((a) => a.mime)).toEqual(['audio/ogg', 'audio/mp4', 'audio/webm']);
  });

  it('puts no name on the wire when none is given, and names a photo too', async () => {
    const { backend, d } = setup();
    await sendGrist({ door: d, key: PHONE_KEY, app: 'cairn', kind: 'sweep', v: '1.1', input: INPUT, photos: [{ ...photo(1), name: 'drawer.jpg' }, photo(2)] });
    const plain = decryptAsMill(postedEnvelope(backend.seen).envelope.ct as string) as { attachments: Record<string, unknown>[] };
    expect(plain.attachments[0]).toMatchObject({ mime: 'image/jpeg', name: 'drawer.jpg' });
    expect(Object.keys(plain.attachments[1])).toEqual(['hash', 'size', 'mime']);
  });

  it('keeps photos first, then attachments, in the order given', async () => {
    const { backend, d } = setup();
    await sendGrist({ door: d, key: PHONE_KEY, app: 'spellforge', kind: 'tutor-turn', v: '1', input: INPUT, photos: [photo(1)], attachments: [audio(10), photo(2, 'image/png')] });
    const plain = decryptAsMill(postedEnvelope(backend.seen).envelope.ct as string) as { attachments: { mime: string }[] };
    expect(plain.attachments.map((a) => a.mime)).toEqual(['image/jpeg', 'audio/webm', 'image/png']);
  });

  it('refuses a 9 MiB audio clip with GristInputError before anything is sent, and takes exactly 8 MiB', async () => {
    const { backend, d } = setup();
    await expect(
      sendGrist({ door: d, key: PHONE_KEY, app: 'spellforge', kind: 'tutor-turn', v: '1', input: INPUT, attachments: [audio(9 * MIB)] }),
    ).rejects.toBeInstanceOf(grist.GristInputError);
    expect(backend.seen).toEqual([]);
    expect(grist.MAX_AUDIO_BYTES).toBe(8 * MIB);
    const ok = setup();
    await sendGrist({ door: ok.d, key: PHONE_KEY, app: 'spellforge', kind: 'tutor-turn', v: '1', input: INPUT, attachments: [audio(8 * MIB)] });
    expect(ok.backend.seen.filter((s) => s.path === '/blobs')).toHaveLength(1);
    // sealing 8 MiB takes seconds on a busy host
  }, 30_000);

  it('caps all the audio of a grist together at 8 MiB', async () => {
    const { backend, d } = setup();
    await expect(
      sendGrist({ door: d, key: PHONE_KEY, app: 'spellforge', kind: 'tutor-turn', v: '1', input: INPUT, attachments: [audio(5 * MIB), audio(5 * MIB, 'audio/ogg')] }),
    ).rejects.toBeInstanceOf(grist.GristInputError);
    expect(backend.seen).toEqual([]);
  });

  it('refuses a type no attachment may be, more than 4 files across photos and attachments, and a bad name', async () => {
    for (const bad of [
      { attachments: [audio(10, 'audio/wav')] },
      { attachments: [audio(10, 'video/mp4')] },
      { photos: [photo(1), photo(2)], attachments: [photo(3), photo(4), audio(10)] },
      { attachments: [audio(10, 'audio/webm', 'a/b.webm')] },
      { attachments: [audio(10, 'audio/webm', '')] },
      { photos: [{ ...photo(1), name: '..\\x.jpg' }] },
    ]) {
      const { backend, d } = setup();
      await expect(
        sendGrist({ door: d, key: PHONE_KEY, app: 'spellforge', kind: 'tutor-turn', v: '1', input: INPUT, ...bad }),
      ).rejects.toBeInstanceOf(grist.GristInputError);
      expect(backend.seen).toEqual([]);
    }
  });

  it('a photo given as an attachment is held to the photo cap', async () => {
    const { backend, d } = setup();
    await expect(
      sendGrist({ door: d, key: PHONE_KEY, app: 'spellforge', kind: 'tutor-turn', v: '1', input: INPUT, attachments: [{ bytes: new Uint8Array(grist.MAX_PHOTO_BYTES + 1), mime: 'image/png' }] }),
    ).rejects.toBeInstanceOf(grist.GristInputError);
    expect(backend.seen).toEqual([]);
  });
});

describe('sendGrist: a text/csv file (for a grist that forwards to the Mayor)', () => {
  const KB = 1000;
  const csv = (bytes: number, mime = 'text/csv') => ({ bytes: new Uint8Array(bytes).fill(44), mime, name: 'library.csv' });

  it('accepts a 150 KB csv, uploads it and lists it with its mime and name', async () => {
    const { backend, d } = setup();
    await sendGrist({ door: d, key: PHONE_KEY, app: 'lampas', kind: 'library', v: '1', input: INPUT, attachments: [csv(150 * KB)] });
    expect(backend.seen.filter((s) => s.path === '/blobs')).toHaveLength(1);
    const plain = decryptAsMill(postedEnvelope(backend.seen).envelope.ct as string) as { attachments: { mime: string; name?: string }[] };
    expect(plain.attachments.map((a) => [a.mime, a.name])).toEqual([['text/csv', 'library.csv']]);
  });

  it('drops a charset suffix, and takes exactly 200 KB', async () => {
    const { backend, d } = setup();
    await sendGrist({ door: d, key: PHONE_KEY, app: 'lampas', kind: 'library', v: '1', input: INPUT, attachments: [csv(grist.MAX_TEXT_BYTES, 'text/csv; charset=utf-8')] });
    const plain = decryptAsMill(postedEnvelope(backend.seen).envelope.ct as string) as { attachments: { mime: string }[] };
    expect(plain.attachments.map((a) => a.mime)).toEqual(['text/csv']);
    expect(grist.MAX_TEXT_BYTES).toBe(200 * 1024);
  });

  it('refuses a 250 KB csv naming the cap, before anything is sent', async () => {
    const { backend, d } = setup();
    const err = await sendGrist({ door: d, key: PHONE_KEY, app: 'lampas', kind: 'library', v: '1', input: INPUT, attachments: [csv(250 * KB)] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(grist.GristInputError);
    expect((err as Error).message).toContain('text/csv');
    expect((err as Error).message).toContain(String(grist.MAX_TEXT_BYTES));
    expect(backend.seen).toEqual([]);
  });

  it('refuses a text/html file naming the list, which names text/csv', async () => {
    const { backend, d } = setup();
    const err = await sendGrist({ door: d, key: PHONE_KEY, app: 'lampas', kind: 'library', v: '1', input: INPUT, attachments: [csv(10, 'text/html')] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(grist.GristInputError);
    const message = (err as Error).message;
    for (const mime of grist.GRIST_FILE_TYPES.flatMap((t) => t.mimes)) expect(message).toContain(mime);
    expect(message).toContain('text/csv');
    expect(backend.seen).toEqual([]);
  });

  it('is not a photo: the photos list still refuses it', async () => {
    const { backend, d } = setup();
    await expect(sendGrist({ door: d, key: PHONE_KEY, app: 'lampas', kind: 'library', v: '1', input: INPUT, photos: [csv(10)] })).rejects.toBeInstanceOf(grist.GristInputError);
    expect(backend.seen).toEqual([]);
  });

  it('exports the one list of types and caps the apps read, and the older constants agree with it', () => {
    expect(grist.GRIST_FILE_TYPES).toEqual([
      { kind: 'photo', mimes: ['image/jpeg', 'image/png', 'image/webp'], maxBytes: 8 * 1024 * 1024, total: false },
      { kind: 'audio', mimes: ['audio/webm', 'audio/ogg', 'audio/mp4'], maxBytes: 8 * 1024 * 1024, total: true },
      { kind: 'text', mimes: ['text/csv'], maxBytes: 200 * 1024, total: false },
    ]);
    expect(grist.PHOTO_MIMES).toEqual(grist.GRIST_FILE_TYPES[0].mimes);
    expect(grist.AUDIO_MIMES).toEqual(grist.GRIST_FILE_TYPES[1].mimes);
  });
});

describe('sendGristRecord', () => {
  it('returns txid, seq and mill from the backend and the pinned mill key', async () => {
    const { backend, d } = setup();
    backend.postResult = { txid: `direct:${'c'.repeat(64)}`, seq: 42 };
    const sent = await grist.sendGristRecord({ door: d, key: PHONE_KEY, app: 'cairn', kind: 'sweep', v: '1.1', input: INPUT, photos: [] });
    expect(sent).toEqual({ txid: `direct:${'c'.repeat(64)}`, seq: 42, mill: MILL.publicKeyHex });
  });

  it('names the mill it was given without asking /api/me, and sendGrist still returns the bare txid', async () => {
    const { backend, d } = setup();
    const sent = await grist.sendGristRecord({ door: d, key: PHONE_KEY, app: 'cairn', kind: 'sweep', v: '1.1', input: INPUT, photos: [], mill: MILL.publicKeyHex });
    expect(sent).toEqual({ txid: `direct:${'a'.repeat(64)}`, seq: 1, mill: MILL.publicKeyHex });
    expect(backend.seen.map((s) => s.path)).not.toContain('/me');
    const txid = await sendGrist({ door: d, key: PHONE_KEY, app: 'cairn', kind: 'sweep', v: '1.1', input: INPUT, photos: [] });
    expect(txid).toBe(`direct:${'a'.repeat(64)}`);
  });

  it('refuses a backend that names no seq', async () => {
    const { backend, d } = setup();
    backend.postResult = { txid: `direct:${'c'.repeat(64)}` };
    await expect(grist.sendGristRecord({ door: d, key: PHONE_KEY, app: 'cairn', kind: 'sweep', v: '1.1', input: INPUT, photos: [] })).rejects.toThrow(/seq/);
  });
});

describe('sendGrist: a body that never finishes (mw-g8zpoe7)', () => {
  afterEach(() => vi.useRealTimers());

  /** A send on the fake Postern whose POST to `route` answers `status` with headers and no body, run under the fake
   * clock to one millisecond short of the limit. */
  async function stalledSend(route: '/blobs' | '/messages', status: number) {
    vi.useFakeTimers();
    const backend = fakeBackend();
    const signals: AbortSignal[] = [];
    const fetchImpl = ((input: string | URL, init?: RequestInit) => {
      if (init?.method !== 'POST' || !String(input).endsWith(`/api${route}`)) return backend.fetch(input, init);
      signals.push(init.signal!);
      return Promise.resolve(stalledBody(init, status));
    }) as typeof fetch;
    const d = new door.Door({ baseUrl: BASE, key: PHONE_KEY, fetch: fetchImpl });
    let outcome: unknown = 'pending';
    void sendGrist({ door: d, key: PHONE_KEY, app: 'cairn', kind: 'sweep', v: '1.1', input: INPUT, photos: [photo(1)], mill: MILL.publicKeyHex }).then(
      (v) => (outcome = v),
      (e: unknown) => (outcome = e),
    );
    await vi.advanceTimersByTimeAsync(door.API_TIMEOUT_MS - 1);
    expect(outcome).toBe('pending');
    expect(signals.map((s) => s.aborted)).toEqual([false]);
    await vi.advanceTimersByTimeAsync(1);
    return { outcome, signals };
  }

  for (const [what, route, words] of [
    ['an upload', '/blobs', 'The image upload failed.'],
    ['a post', '/messages', 'The backend refused the grist.'],
  ] as const) {
    it(`${what} refused with a body that never finishes is a RefusedError with the fallback words, and its request is aborted`, async () => {
      const { outcome, signals } = await stalledSend(route, 413);
      expect(outcome).toBeInstanceOf(door.RefusedError);
      expect(outcome).toMatchObject({ status: 413, message: words });
      expect(signals.map((s) => s.aborted)).toEqual([true]);
    });
  }

  it('a gateway error on the post with a body that never finishes is a BackendUnreachableError, and its request is aborted', async () => {
    const { outcome, signals } = await stalledSend('/messages', 503);
    expect(outcome).toBeInstanceOf(door.BackendUnreachableError);
    expect(outcome).toMatchObject({ message: 'The backend refused the grist.' });
    expect(signals.map((s) => s.aborted)).toEqual([true]);
  });

  for (const [what, route, sent] of [
    ['an upload', '/blobs', false],
    ['a post', '/messages', true],
  ] as const) {
    it(`${what} accepted with a body that never finishes is an ApiTimeoutError (sent ${sent}), and its request is aborted`, async () => {
      const { outcome, signals } = await stalledSend(route, 201);
      expect(outcome).toBeInstanceOf(door.ApiTimeoutError);
      expect((outcome as InstanceType<typeof door.ApiTimeoutError>).sent).toBe(sent);
      expect(signals.map((s) => s.aborted)).toEqual([true]);
    });
  }
});
