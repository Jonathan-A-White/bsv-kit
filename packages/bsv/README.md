# @bsv-kit/bsv

The key vault, the door client for signed Postern API calls, and the licence check. Runtime
dependencies: `@bsv/sdk` and `@scure/bip39`. It imports nothing from grist, so an app can use bsv alone.

<!-- toc -->

- [Install](#install)
- [A key and a signed call](#a-key-and-a-signed-call)
  - [The unlocked key across relaunches](#the-unlocked-key-across-relaunches)
- [Modules](#modules)
- [The licence in a React app: `bsv-kit/bsv/react`](#the-licence-in-a-react-app-bsv-kitbsvreact)

<!-- /toc -->

## Install

From the repo's tag (there is no registry; `prepare` builds the libraries on install). The repo's
[README](../../README.md#install) has the pinned-commit form and the npm 11 `allowScripts` note.

```bash
npm install github:Jonathan-A-White/bsv-kit#v0.2.0
```

```ts
import { vault, door, licence } from 'bsv-kit/bsv';
```

Import it as `bsv-kit/bsv`, the name a consumer's install resolves, never as `@bsv-kit/bsv`.

## A key and a signed call

A first run makes a key and a recovery phrase, keeps the key wrapped at rest, and asks Postern who the key is:

```ts
import { vault, door } from 'bsv-kit/bsv';

const showOnce = (words: string): void => console.log(words);   // the app's own screen

const { phrase, key, publicKeyHex } = await vault.generate();
showOnce(phrase);                                               // show the phrase once; never store it
const storage = new vault.MemoryStorage();                      // any { get, set, remove } will do (sync or async)
await vault.saveVault(storage, await vault.wrap(key, { passphrase: 'a long passphrase' }));

const wrapped = await vault.loadVault(storage);                 // a later launch
const unlocked = wrapped ? await vault.unwrap(wrapped, { passphrase: 'a long passphrase' }) : null;

const session = vault.createKeySession();                       // the unlocked key, kept a day, across relaunches
if (unlocked) await session.setKey(unlocked);

const d = new door.Door({ baseUrl: 'https://backend.example', key: session.getKey() ?? key });
const me = await d.me();                                         // GET /api/me, signed
console.log(publicKeyHex, me);
```

### The unlocked key across relaunches

`vault.createKeySession()` keeps the unlocked key for 24 hours from unlocking, and by default **across relaunches**: with no
`store`, it uses `vault.indexedDbSessionStore()` (database `bsv-kit-session`) when the browser has `indexedDB`, and is
memory-only when it does not. Call `await session.resume()` on launch to take back today's key. The key is never stored as
text: it is wrapped with a fresh AES-GCM key this device generated **non-extractable** (IndexedDB keeps a `CryptoKey`
that no code can read out), and the row holds only that device key, the iv and the ciphertext. Anything that goes wrong
(a browser that cannot keep a `CryptoKey`, IndexedDB blocked) leaves the session in memory, so a relaunch asks again;
`setKey` and `lock` never reject.

To opt out (the key must not outlive the page), pass `store: null`: `vault.createKeySession({ store: null })`. To keep it
elsewhere, pass any `SessionStore` (`save`, `get`, `clear`); `vault.memorySessionStore()` is one for tests.

## Modules

The door, then the licence check. Lifted from Postern's `src/services/` (`vault.ts`, `keySession.ts`, `session.ts`, `apiAuth.ts`,
`licence.ts`); Postern's wire formats are the law. `vault` (above: generate, wrap, unwrap, storage port, day-long session), `door` (below) and `licence` (further below) are all real.

```ts
const d = new door.Door({ baseUrl: 'https://backend.example', key /* raw 32-byte master key */ });
const me = await d.me();                       // GET /api/me, parsed
const res = await d.fetch('/messages?since=0'); // GET /api/messages?since=0, signed
```

`fetch(path)` takes the part after `/api`. With a key, each call fetches a fresh nonce from
`GET /api/challenge`, signs the whole request with it (method, request target, body sha256, nonce: Postern's v2 message) and sends `Authorization: Postern2 <pubkey>:<nonce>:<sig>`; a nonce
refusal is retried once. Failures are typed: `ApiTimeoutError`, `BackendUnreachableError`,
`RefusedError` (`isPermanentRefusal`), and `NoLicenceError` from `me()`. `baseUrl`, `key` and
`fetch` (and `timeoutMs`) are inputs; nothing reads the page or the browser.
A request unanswered for `timeoutMs` (30 s) is an `ApiTimeoutError`, and so is a JSON body the door reads itself (a
challenge, a 401, `me()`, whose limit is 30 s) that does not finish; the door aborts that request. The body of a
response `fetch` returns is the caller's to read and is not cut off; put `door.withTimeout` round it if it should be
(to free the connection too, give `fetch` a signal and abort it from `withTimeout`'s fourth argument).

```ts
const held = await licence.hasLicence(publicKeyHex, 'postern');           // a mint, no later transfer
const status = await licence.licenceStatus(publicKeyHex, 'postern', {     // held | revoked | indexing | none
  pending: { txid, broadcastAt },                                         // a mint just broadcast, if any
});
```

The chain is read through a `ChainReader` (`getAddressHistory`, optional `getUnconfirmedAddressHistory`,
`getTransactionHex`, optional `getTransactionHexes`, a bulk read). The default is `WhatsOnChainReader` (testnet,
`fetch` and the base URL are inputs; paced and retried as Postern's provider is; it reads transactions in bulk,
20 a request, through WhatsOnChain's `/txs/hex`); `FakeChainReader` is the in-memory double for tests. One check
reads each transaction once. A request with no answer begun within 30 s, or a body with no byte for 30 s, is aborted
and rejects with a `ChainError`, and is not tried again; a slow body that keeps coming is read whole.
`collection` may be a list in order of preference. A key holds a licence when a type-M record in
its own address history names it holder of the collection and no type-TR record moves that mint away.
`indexing` means no mint shows yet but `pending` names one broadcast within `graceMs` (default 10
minutes) - Postern's "licence is on its way" (mw-1589l.24). The app keeps the pending marker and any cache.

A licence an issuer minted to the key (Postern's Issue a licence) is funded by the issuer, so the holder's
own history never lists it: pass `issuer: <the issuer's public key hex>` and the check also reads the issuer's
history, counts only a mint the issuer signed and honours the issuer's signed revoke record, as Postern's
backend does. Without `issuer` only the holder's own history is read.

More than one issuer may mint licences for the same app: pass `issuers: [keyA, keyB]` (hex public keys; joined to
`issuer` when both are given). A licence counts when any one of them signed its mint, and the held or revoked answer
names that issuer: `{ state: 'held', issuer: keyB, ... }`. Only the issuer that signed a mint can revoke it; a
revoke signed by another listed issuer is ignored. `issuer` is absent from the answer when no issuer was named, and
`findLicence` still returns `{ txid, vout, collection }`. A revoke's signature is checked only when
it names one of the holder's mints, so the issuer's revokes of other licences cost nothing. `findLicenceForAddress` is
`findLicence` for a holder known by testnet address.

A transaction never changes, so an app may keep the ones a check reads and pass them to the next: `txCache`
takes `get(txid)` and `set(txid, hex)` (either may return a promise, so IndexedDB will do). The next check then
reads only the histories and whatever is new in them. A kept copy that is not the transaction its txid names is
read again, and a cache that throws is passed over; the chain is the source of truth.

```ts
const status = await licence.licenceStatus(publicKeyHex, 'legend', {
  issuer: issuerPublicKeyHex,
  txCache: { get: (txid) => db.get('txs', txid), set: (txid, hex) => db.put('txs', hex, txid) },
});
```

## The licence in a React app: `bsv-kit/bsv/react`

A React layer over the licence reader, lifted from Lampas's gate. It is its own entry, so the main `bsv-kit/bsv`
imports no React and an app without React uses bsv alone; this one needs `react` 18 or later (an optional peer
dependency). Three exports:

- `LicenceProvider` runs one check of the key's licence and shares the answer with everything beneath it. It checks on
  open and when the page comes back into view, and keeps asking while a mint is still being indexed.
- `useLicence()` reads it: `'licensed'`, `'unlicensed'` or `'checking'`. A `held` answer is kept for 24 hours
  (`graceMs`) in `localStorage` (or the `storage` prop), so a cold open, an offline open or a flaky lookup reads
  `'licensed'` at once instead of `'checking'`. `none` and `revoked` end it at once. With no answer and no kept
  one inside the grace, a failed check reads `'unlicensed'`. With no provider above it reads `'unlicensed'`.
- `useAiAllowed()` is `true` only when `useLicence()` is `'licensed'`: while the check is out (`'checking'`) the answer is no.

The provider has no issuer, collection or backend of its own; the app names them. Give `issuers` and `collection` for the
kit's own lookup (`licence.licenceStatus`; `reader` and `txCache` pass through), or a `check(publicKeyHex)` of your own.

```tsx
import { LicenceProvider, useAiAllowed, useLicence } from 'bsv-kit/bsv/react';

function Tutor() {
  const licence = useLicence();                       // 'licensed' | 'unlicensed' | 'checking'
  const ai = useAiAllowed();                          // true only when 'licensed'
  if (licence === 'checking') return <p>Checking your licence…</p>;
  return ai ? <button>Ask the tutor</button> : <p>The tutor needs a licence.</p>;
}

export function App({ publicKeyHex }: { publicKeyHex: string }) {
  return (
    <LicenceProvider publicKeyHex={publicKeyHex} issuers={['<the issuer public key hex>']} collection="my-app">
      <Tutor />
    </LicenceProvider>
  );
}
```
