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

/** `within`, rejecting with an ApiTimeoutError. */
export function withTimeout<T>(work: Promise<T>, sent: boolean, ms = API_TIMEOUT_MS, onTimeout?: () => void): Promise<T> {
  return within(work, ms, () => new ApiTimeoutError(sent), onTimeout);
}

/** A controller of one request's own, aborted too when the caller's signal is. */
export function requestController(caller?: AbortSignal | null): AbortController {
  const controller = new AbortController();
  if (caller) {
    if (caller.aborted) controller.abort(caller.reason);
    else caller.addEventListener('abort', () => controller.abort(caller.reason), { once: true });
  }
  return controller;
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
      if (err instanceof TypeError) throw new BackendUnreachableError('The backend could not be reached. Try again in a moment.', { cause: err });
      throw err;
    })) as typeof fetch;
  return headersWithin(reachable, url, init, ms, () => new ApiTimeoutError(sent));
}
