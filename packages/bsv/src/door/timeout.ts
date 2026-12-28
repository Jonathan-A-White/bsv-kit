// Every /api call times out. Lifted from Postern's src/services/apiAuth.ts. The licence check's chain reads use the same
// timer (headersWithin), with their own error.
import { ApiTimeoutError, BackendUnreachableError } from './errors.js';

/** How long any /api call may go unanswered before it is given up on: one
 * number for the challenge, the blob upload, the message post and the rest. */
export const API_TIMEOUT_MS = 30_000;

/** Settles like `work`, or rejects with what `expired` makes once `ms` have passed.
 * `onTimeout` (an abort) runs after the rejection is issued: aborting a fetch
 * rejects it at once with the browser's AbortError, which must not win the race. */
function within<T>(work: Promise<T>, ms: number, expired: () => Error, onTimeout?: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(expired());
      onTimeout?.();
    }, ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** What fetch's TypeError means, whether it failed to connect or lost the connection in the middle of a body. */
function unreachable(cause: TypeError): BackendUnreachableError {
  return new BackendUnreachableError('The backend could not be reached. Try again in a moment.', { cause });
}

/** `within`, rejecting with an ApiTimeoutError. A TypeError of `work` (a connection that broke in the middle of a
 * body) is a BackendUnreachableError, or, once the request is `sent`, an ApiTimeoutError: what became of it is not
 * known. Any other error passes as it is. */
export function withTimeout<T>(work: Promise<T>, sent: boolean, ms = API_TIMEOUT_MS, onTimeout?: () => void): Promise<T> {
  const mapped = work.catch((err: unknown) => {
    if (!(err instanceof TypeError)) throw err;
    throw sent ? new ApiTimeoutError(true) : unreachable(err);
  });
  return within(mapped, ms, () => new ApiTimeoutError(sent), onTimeout);
}

/** `response` with its body read whole, given up on once no byte of it has come for `ms`, counted again from each
 * piece: a slow body is read, a stalled one rejects with what `expired` makes, and `abort` ends its request.
 * Lifted from Postern's readWithin (src/services/timedFetch.ts). */
export async function bodyWithin(response: Response, ms: number, expired: () => Error, abort: () => void): Promise<Response> {
  if (!response.body) return response;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { value, done } = await within(reader.read(), ms, expired, abort);
    if (done) break;
    chunks.push(value);
    length += value.length;
  }
  const bytes = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  return new Response(bytes, { status: response.status, statusText: response.statusText, headers: response.headers });
}

/** One request's own signal, and the `abort` that ends that request alone. */
export interface RequestController {
  signal: AbortSignal;
  abort(): void;
}

/** A controller of one request's own, aborted too (with the caller's reason) when the caller's signal is. AbortSignal.any
 * makes that link weakly, so nothing gathers on a signal the caller keeps for hours. Where there is none (iOS before
 * 17.4, Chrome before 116) a listener on the caller's signal makes it, and stays there until the caller aborts: it
 * cannot be taken off at the headers, since the caller's abort must still end a streamed body. */
export function requestController(caller?: AbortSignal | null): RequestController {
  const own = new AbortController();
  const abort = (): void => own.abort();
  if (caller) {
    if (typeof AbortSignal.any === 'function') return { signal: AbortSignal.any([caller, own.signal]), abort };
    if (caller.aborted) own.abort(caller.reason);
    else caller.addEventListener('abort', () => own.abort(caller.reason), { once: true });
  }
  return { signal: own.signal, abort };
}

/** One fetch that is aborted, and rejected with what `expired` makes, if no
 * response arrives within `ms`. A caller's own signal still aborts it. The timer
 * stops when the response's headers arrive, so a slow or long-lived body is not cut. */
export function headersWithin(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit | undefined,
  ms: number,
  expired: () => Error,
): Promise<Response> {
  const controller = requestController(init?.signal);
  const work = Promise.resolve(fetchImpl(url, { ...init, signal: controller.signal }));
  return within(work, ms, expired, () => controller.abort());
}

/** headersWithin for an /api call: unanswered, it is an ApiTimeoutError.
 * A fetch that fails to connect (a TypeError, as fetch rejects) is a
 * BackendUnreachableError; the caller's own abort passes through as it is. */
export function fetchWithin(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit | undefined,
  sent: boolean,
  ms = API_TIMEOUT_MS,
): Promise<Response> {
  const reachable = ((input: string, options?: RequestInit) =>
    Promise.resolve(fetchImpl(input, options)).catch((err: unknown) => {
      if (err instanceof TypeError) throw unreachable(err);
      throw err;
    })) as typeof fetch;
  return headersWithin(reachable, url, init, ms, () => new ApiTimeoutError(sent));
}
