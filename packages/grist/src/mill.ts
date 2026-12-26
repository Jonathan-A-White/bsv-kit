// The mill key comes from GET /api/me (docs/protocol.md section 19: an app pins it, trust on first use).
// createMill is the one gated client of the mill an app imports for grist: whatever is sent to the mill is the AI, and
// the AI is allowed only on a licensed key, so every send and every read goes through a function here that refuses first.
import { door } from 'bsv-kit/bsv';
import { AwaitAbortedError } from './errors.js';
import { ownRequest } from './request.js';
import { gristStart, pause, POLL_INTERVAL_MS, readAnswerPage } from './answer.js';
import type { AwaitAnswerOptions, ReadAnswerPageOptions } from './answer.js';
import { sendGristRecord } from './send.js';
import type { SendGristParams } from './send.js';
import type { GristAnswer, SentGrist } from './types.js';

type Door = InstanceType<typeof door.Door>;

/** The mill's public key as the backend names it, or an Error when it names none. */
export async function fetchMill(d: Door): Promise<string> {
  const request = ownRequest();
  const response = await d.fetch('/me', { signal: request.signal });
  if (!response.ok) {
    request.abort();
    throw new Error(`The backend answered ${response.status} to /api/me.`);
  }
  const body = (await request.read(response.json(), false)) as { mill?: unknown };
  const mill = typeof body.mill === 'string' ? body.mill.trim() : '';
  if (!mill) throw new Error('The backend names no mill key (POSTERN_MILL_KEY), so there is nowhere to send a grist.');
  return mill;
}

/** Where the licence check stands (the same three words as bsv's LicenceState): only 'licensed' lets the AI through. */
export type MillLicence = 'licensed' | 'unlicensed' | 'checking';

/** Why the mill refused to go: the licence check is still out ('checking'), or it found none ('unlicensed'). */
export type NotAllowedReason = 'checking' | 'unlicensed';

const NOT_ALLOWED_LINES: Record<NotAllowedReason, string> = {
  checking: 'Still checking your licence, so the AI is off for now. Try again in a moment.',
  unlicensed: 'This needs a licence, and this phone has none, so the AI is off.',
};

/** Thrown by the mill client, before anything is sent or read, while the AI is not allowed. `message` is one plain line for the screen;
 * `reason` says which: a screen can wait on 'checking' and offer the licence on 'unlicensed'. */
export class NotAllowed extends Error {
  readonly reason: NotAllowedReason;
  constructor(reason: NotAllowedReason) {
    super(NOT_ALLOWED_LINES[reason]);
    this.name = 'NotAllowed';
    this.reason = reason;
  }
}

interface MillBase {
  /** The door the calls go through (its key is the app's). */
  door: Door;
  /** The app's raw 32-byte key. */
  key: Uint8Array;
}

/** The gate: `licence` names the state, so a refusal can say 'checking' or 'unlicensed'; `isAllowed` says only yes or no, and its no is 'unlicensed'.
 * Both are read at every call, so a licence that comes or goes is seen on the next one. */
export type MillOptions = MillBase & ({ licence: () => MillLicence; isAllowed?: undefined } | { isAllowed: () => boolean; licence?: undefined });

export type MillSendParams = Omit<SendGristParams, 'door' | 'key'>;
export type MillReadOptions = Omit<ReadAnswerPageOptions, 'door' | 'key'>;
export type MillWaitOptions = Omit<AwaitAnswerOptions, 'door' | 'key'>;

export interface Mill {
  /** sendGristRecord through the gate: resolves with `{ txid, seq, mill }`. */
  send(params: MillSendParams): Promise<SentGrist>;
  /** readAnswerPage through the gate: one page, the answer or null, and the cursor. */
  read<A = unknown>(txid: string, options: MillReadOptions): Promise<{ answer: GristAnswer<A> | null; next: number }>;
  /** awaitAnswer through the gate, which is asked again at every page: a licence that goes while it waits stops it with NotAllowed. */
  wait<A = unknown>(txid: string, options?: MillWaitOptions): Promise<GristAnswer<A>>;
}

/** The mill client for an app: send, read and wait, each throwing NotAllowed (and touching nothing) while the AI is not allowed. */
export function createMill(options: MillOptions): Mill {
  const { door: d, key } = options;
  const gate = (): void => {
    if (options.licence) {
      const state = options.licence();
      if (state !== 'licensed') throw new NotAllowed(state === 'checking' ? 'checking' : 'unlicensed');
    } else if (!options.isAllowed()) {
      throw new NotAllowed('unlicensed');
    }
  };
  const read: Mill['read'] = async (txid, o) => {
    gate();
    return readAnswerPage(txid, { ...o, door: d, key });
  };
  return {
    async send(params) {
      gate();
      return sendGristRecord({ ...params, door: d, key });
    },
    read,
    async wait<A = unknown>(txid: string, o: MillWaitOptions = {}) {
      const { intervalMs = POLL_INTERVAL_MS, signal } = o;
      if (signal?.aborted) throw new AwaitAbortedError();
      let mill = o.mill;
      gate();
      mill ??= await fetchMill(d);
      let since = await gristStart(d, txid, o.seq, signal);
      for (;;) {
        const page = await read<A>(txid, { since, mill, signal });
        if (page.answer) return page.answer;
        since = page.next;
        await pause(intervalMs, signal);
      }
    },
  };
}
