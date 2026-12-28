// awaitAnswer: pages GET /api/messages?since= until the mill's answer to a grist arrives (docs/protocol.md
// section 19, "Waiting": every 20 seconds while any grist is unanswered). An answer counts only when it is a
// grist record from the mill to this key, signed (when the backend says who) by the mill, sealed by the mill, and
// whose re is the grist's txid. Lifted in spirit from millwright's gristsend.go (answerIn).
import { door, vault } from 'bsv-kit/bsv';
import { AwaitAbortedError } from './errors.js';
import { fetchMill } from './mill.js';
import { openCt, sealerOf } from './seal.js';
import type { Envelope, GristAnswer } from './types.js';

type Door = InstanceType<typeof door.Door>;

/** How often an unanswered grist is paged for (section 19). */
export const POLL_INTERVAL_MS = 20_000;

export interface AwaitAnswerOptions {
  /** The door the calls go through (its key is the app's). */
  door: Door;
  /** The app's raw 32-byte key: what opens the answer. */
  key: Uint8Array;
  /** Milliseconds between pages while the answer is pending; defaults to POLL_INTERVAL_MS. */
  intervalMs?: number;
  /** Stops the wait: the promise rejects with an AwaitAbortedError. */
  signal?: AbortSignal;
  /** The pinned mill key; asked of GET /api/me when absent. */
  mill?: string;
  /** The grist's own seq (`sendGristRecord` returns it): the wait reads from there. Absent, the grist is looked up by its
   * txid (GET /api/messages?txid=), and the wait reads from 0 only when the backend does not name it. */
  seq?: number;
}

interface RecordRow {
  txid?: string;
  seq?: number;
  signer?: string;
  payload?: Partial<Envelope>;
}

/** Opens the mill's answer record in `ct` with the app's key. Throws if the key is not the one it was sealed to,
 * or the plaintext is not an answer (no `re` and `status`). */
export function decryptAnswer<A = unknown>(ct: string, key: Uint8Array): GristAnswer<A> {
  const answer = JSON.parse(openCt(ct, key)) as Partial<GristAnswer<A>>;
  if (typeof answer.re !== 'string' || typeof answer.status !== 'string') throw new Error('This is not a grist answer.');
  return answer as GristAnswer<A>;
}

function answerIn<A>(row: RecordRow, key: Uint8Array, mine: string, mill: string, txid: string): GristAnswer<A> | undefined {
  const p = row.payload;
  if (!p || p.class !== 'grist' || p.from !== mill || p.to !== mine || typeof p.ct !== 'string') return undefined;
  if (row.signer && row.signer !== mill) return undefined;
  try {
    if (sealerOf(p.ct) !== mill) return undefined;
    const answer = decryptAnswer<A>(p.ct, key);
    return answer.re === txid ? answer : undefined;
  } catch {
    return undefined;
  }
}

/** One call of GET /api/messages (`query` is `since=…` or `txid=…`). Where there is no AbortSignal.any (iOS before 17.4,
 * Chrome before 116) the door adds a listener to the signal it is given that stays until that signal aborts, so each call
 * gets a signal of its own, linked to the caller's only while the call runs: a wait of hours does not pile listeners on
 * the caller's. */
async function page(d: Door, query: string, signal: AbortSignal | undefined): Promise<{ records?: RecordRow[]; next?: number }> {
  const own = new AbortController();
  const stop = (): void => own.abort();
  signal?.addEventListener('abort', stop, { once: true });
  try {
    const response = await d.fetch(`/messages?${query}`, { signal: own.signal });
    if (!response.ok) {
      stop(); // its body is never read, and left open it keeps a connection
      throw new Error(`The backend answered ${response.status} to /api/messages.`);
    }
    // The door's limit stops at the headers: a body that stalls ends the same way, and its request is aborted.
    const body = await door.withTimeout(response.json(), false, door.API_TIMEOUT_MS, stop);
    return body as { records?: RecordRow[]; next?: number };
  } catch (err) {
    if (signal?.aborted) throw new AwaitAbortedError();
    throw err;
  } finally {
    signal?.removeEventListener('abort', stop);
  }
}

/** Waits `ms`, or rejects when `signal` aborts. */
export function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new AwaitAbortedError());
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new AwaitAbortedError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface ReadAnswerPageOptions {
  /** The door the call goes through (its key is the app's). */
  door: Door;
  /** The app's raw 32-byte key: what opens the answer. */
  key: Uint8Array;
  /** The cursor from the last page (`next`); 0 reads from the start. */
  since: number;
  /** The pinned mill key (sendGristRecord names it); asked of GET /api/me when absent. */
  mill?: string;
  /** Stops the call: the promise rejects with an AwaitAbortedError. */
  signal?: AbortSignal;
}

/**
 * Reads ONE page of GET /api/messages after `since`: the mill's answer to the grist `txid`, or `null` when this
 * page holds none, and the cursor to pass next time (never below `since`). For an app that keeps `txid`, `mill` and
 * the cursor itself (in IndexedDB, say) and polls on its own schedule. A `refused` or `failed` answer comes back
 * too. Rejects with an AwaitAbortedError when the signal aborts, and with the door's error if the backend fails.
 */
export async function readAnswerPage<A = unknown>(txid: string, options: ReadAnswerPageOptions): Promise<{ answer: GristAnswer<A> | null; next: number }> {
  const { door: d, key, signal } = options;
  if (signal?.aborted) throw new AwaitAbortedError();
  const mill = options.mill ?? (await fetchMill(d));
  const mine = vault.publicKeyHexFromKey(key);
  const body = await page(d, `since=${options.since}`, signal);
  let next = Math.max(options.since, body.next ?? 0);
  for (const row of body.records ?? []) {
    const answer = answerIn<A>(row, key, mine, mill, txid);
    if (answer) return { answer, next };
    next = Math.max(next, row.seq ?? 0);
  }
  return { answer: null, next };
}

/**
 * Where a wait for the answer to `txid` starts reading: the grist's own seq, from GET /api/messages?txid= (the answer is
 * indexed after the grist, so nothing before it is the answer). Reading from 0 instead brings down and opens every record
 * of the key's whole history, which on a long one outlasts the app being open (mw-026yqg.5). 0 only when the backend does
 * not name the grist. `seq` given by the caller (what `sendGristRecord` returned) skips the lookup.
 */
export async function gristStart(d: Door, txid: string, seq: number | undefined, signal: AbortSignal | undefined): Promise<number> {
  if (seq !== undefined) return seq;
  if (signal?.aborted) throw new AwaitAbortedError();
  const body = await page(d, `txid=${encodeURIComponent(txid)}`, signal);
  const places = (body.records ?? []).filter((r) => r.txid === txid && typeof r.seq === 'number').map((r) => r.seq as number);
  return places.length > 0 ? Math.min(...places) : 0;
}

/**
 * Resolves with the mill's answer to the grist `txid` (`direct:…`): its record whose `re` is that id. A `refused` or
 * `failed` answer resolves too, for the caller to read `status` and `reason`. Rejects with an AwaitAbortedError
 * when the signal aborts, and with the door's error if the backend fails.
 */
export async function awaitAnswer<A = unknown>(txid: string, options: AwaitAnswerOptions): Promise<GristAnswer<A>> {
  const { door: d, signal } = options;
  const intervalMs = options.intervalMs ?? POLL_INTERVAL_MS;
  if (signal?.aborted) throw new AwaitAbortedError();
  const mill = options.mill ?? (await fetchMill(d));
  let since = await gristStart(d, txid, options.seq, signal);
  for (;;) {
    const result = await readAnswerPage<A>(txid, { door: d, key: options.key, since, mill, signal });
    if (result.answer) return result.answer;
    since = result.next;
    await pause(intervalMs, signal);
  }
}
