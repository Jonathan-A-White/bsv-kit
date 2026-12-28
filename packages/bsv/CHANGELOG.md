# Changelog: @bsv-kit/bsv

Newest first. Breaking changes come first in a release, each with its migration in one sentence.

## 0.3.0 (Unreleased)

- Fixed: `door.fetch` calls on one long-lived signal no longer each leave an `abort` listener on it, where the browser has `AbortSignal.any` (mw-6onhpbu).
- Fixed: a connection that breaks in the middle of a body is a `BackendUnreachableError` (an `ApiTimeoutError` with `sent` true once a POST went out; `WhatsOnChainReader`: tried again, then `ChainError`), not a raw `TypeError` or, on a 401, "Licence required" (mw-l4ru9j1).
- Fixed: your own abort while the door waits for a sign-in challenge, or its body, rejects `door.fetch` with the
  `AbortError` at once, no longer with an `ApiTimeoutError` after the time limit (mw-w3jqiys).
- Fixed: `WhatsOnChainReader` aborts a body with no byte for 30 s (`ChainError`), a refusal's too, and a 429's request (mw-i8jeu3z).
- Fixed: when a challenge or `me()` answers with a failing status (or `me()` with 404 or 405), the door aborts that
  request, so its unread body does not keep the connection open (mw-dav23jp).
- Fixed: your own abort while the door reads a 401's body rejects `door.fetch` with the `AbortError`, no longer with
  "Licence required" (mw-uazuuob).
- Fixed: when the door gives up on a body (a challenge, a 401, `me()`), it aborts that request, so the connection is not
  left open. A streamed response returned by `door.fetch` is still not aborted (mw-g8zpoe7).
- Fixed: a JSON body the door reads that never finishes (a challenge, a 401, `me()`) is an `ApiTimeoutError` with `sent`
  false, after the door's `timeoutMs` (`me()`: 30 s), instead of a wait for ever. A streamed response returned by
  `door.fetch` is still not cut off (mw-k8ndoj1).
- Fixed: a `WhatsOnChainReader` request whose answer has not begun within 30 s is aborted and rejects with a `ChainError`
  ("WhatsOnChain did not answer within 30 seconds."), with no second try, so a licence check no longer waits for ever on a
  silent WhatsOnChain. A slow body is not cut off (mw-mr4xgrw.165).
- Changed: `createKeySession()` with no `store` now keeps the unlocked key for the day across relaunches, in IndexedDB
  (`indexedDbSessionStore`, the key wrapped with a non-extractable device AES key, as Postern's `session.ts` does), and is
  memory-only only where the browser has no IndexedDB or cannot keep a `CryptoKey`. Migration: an app that must not keep the
  key past the page passes `store: null` (mw-026yqg.8).
- New: `bsv-kit/bsv/react`, a React layer over the licence check lifted from Lampas's gate: `LicenceProvider`,
  `useLicence()` (`'licensed'`, `'unlicensed'` or `'checking'`; the last 'held' answer is kept 24 h in `localStorage`, so a
  cold open is not `'checking'` for long) and `useAiAllowed()` (true only when licensed). It is its own entry and `react` an
  optional peer dependency, so `bsv-kit/bsv` still imports no React (mw-mr4xgrw.1).
- New: `licenceStatus`, `findLicence` and `hasLicence` take `issuers` (several issuer keys; any one signing the mint makes
  the licence count, only that issuer's revoke ends it), and a held or revoked `licenceStatus` names the `issuer` that
  signed the mint. The single `issuer` option works as before (mw-cvwm1u.1).

## 0.2.0 (2026-10-16)

Everything since 0.1.0 (the v0.1.0 tag of 2026-10-09); the version number was raised on 2026-10-09 and the tag v0.2.0 is
made on 2026-10-16.

- Changed (breaking): the door signs Postern's v2 scheme, `Authorization: Postern2 <pubkey>:<nonce>:<sig>` over
  `postern-v2`, the method, the request target, the body's sha256 and the nonce; the v1 header is gone. Migration: none
  in code, but the backend must be a Postern that accepts v2 (mw-5r3p30.32). The test vectors come from Postern's own
  `apiFetch`.
- Changed: with an `issuer`, a revoke's signature is checked only when the revoke names one of the holder's mints, and one
  check reads each transaction once (mw-fm7wmn.22).
- Fixed: a bulk read that fails rejects the check, as any read does, rather than asking a rate-limited WhatsOnChain for each
  txid (mw-fm7wmn.22).
- New: `WhatsOnChainReader` and `FakeChainReader` read transactions in bulk (`POST /txs/hex`, 20 a request, paced), and
  `licenceStatus` and `hasLicence` take an optional `txCache` (`get(txid)`, `set(txid, hex)`) that keeps the transactions
  between checks (mw-fm7wmn.22).
- New: the `bsv-kit/bsv` entry point is built and packed with the other libraries.

## 0.1.0 (2026-10-09)

- New: `vault` (generate a key from BIP-39 words, wrap and unwrap it at rest, a storage port, a day-long key session), `door`
  (one signed `fetch` for every `/api` call, typed refusals and timeouts, `me()`) and `licence` (`hasLicence`,
  `licenceStatus` with held, revoked, indexing and none, a pluggable chain reader, an issuer's licences, the whole confirmed
  history paged), lifted from Postern's `src/services/`. Postern's wire formats are the law.
