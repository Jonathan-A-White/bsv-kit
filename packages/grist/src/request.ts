// One request of grist's own. The door's time limit stops at a response's headers, so grist reads each body under
// the same limit, and aborts the request of one it gives up on: a browser has only six connections for each host.
import { door } from 'bsv-kit/bsv';

export interface OwnRequest {
  /** Give it to the door's fetch. */
  signal: AbortSignal;
  /** `work` (a read of the response's body) within the limit; `sent` is the ApiTimeoutError's. */
  read<T>(work: Promise<T>, sent: boolean): Promise<T>;
  /** For a response whose body is never read: left open, it keeps a connection. */
  abort(): void;
}

export function ownRequest(): OwnRequest {
  const own = new AbortController();
  return {
    signal: own.signal,
    read: (work, sent) => door.withTimeout(work, sent, door.API_TIMEOUT_MS, () => own.abort()),
    abort: () => own.abort(),
  };
}
