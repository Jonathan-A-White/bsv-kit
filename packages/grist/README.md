# @bsv-kit/grist

Send grist with photos and recordings and poll the mill's answer (Postern's `docs/protocol.md` section 19). It
uses bsv only through its public exports, imported by the name a consumer's install resolves:
`'bsv-kit/bsv'`.

## Install

From the repo's tag; the repo's [README](../../README.md#install) has the pinned-commit form and the npm 11 `allowScripts` note.

```bash
npm install github:Jonathan-A-White/bsv-kit#v0.2.0
```

## Use

```ts
import { door, vault } from 'bsv-kit/bsv';
import { grist } from 'bsv-kit/grist';

const d = new door.Door({ baseUrl: 'https://postern.example', key });
const txid = await grist.sendGrist({
  door: d, key,                       // the app's door and its raw 32-byte key
  app: 'cairn', kind: 'sweep', v: '1.1',
  input: request,                     // the app's own request
  photos: [{ bytes, mime: 'image/jpeg' }], // at most 4; jpeg, png or webp; 8 MB each
  model: 'sonnet', effort: 'high',    // optional asks, within the factory's caps
});
const answer = await grist.awaitAnswer(txid, { door: d, key, signal }); // polls every 20 s
// answer: { re, status: 'answered' | 'refused' | 'failed', answer?, reason?, grind }
```

- `sendGrist` asks `GET /api/me` for the mill key (or takes `mill`), seals and uploads each photo to
  it (`POST /api/blobs`), seals `{grist, input, attachments}` (BRC-78) in a `grist` envelope and
  posts it (`POST /api/messages`). A grist it could not send (5 photos, a type the mill does not
  take, a record over the 20480-byte payload cap) is refused with `GristInputError` before any upload.
- `awaitAnswer` finds the grist by its txid (`GET /api/messages?txid=`, or pass `seq`, the seq `sendGristRecord` returned, to
  skip that call) and pages `GET /api/messages?since=` from the grist's own seq, never from 0, until a grist record from the mill, sealed by the
  mill, whose `re` is `txid` arrives. `refused` and `failed` resolve too. Aborting `signal` rejects
  with `AwaitAbortedError` (name `AbortError`).
- The mill key lookup, each upload, the post and each `/messages` page have 30 s for their JSON body once it has begun;
  one that never finishes is the door's `ApiTimeoutError`, and its request is aborted. A refusal (a failing status) whose
  body never finishes is still a refusal, with grist's own words in place of the backend's.
- `decryptAnswer(ct, key)` opens one answer record's `ct`.

### Recordings, names, and keeping the cursor yourself

`attachments` takes photos and recordings (`audio/webm`, `audio/ogg`, `audio/mp4`; a codec suffix
such as `;codecs=opus` is dropped), after `photos`, at most 4 files in all.
A `text/csv` file (at most 200 KiB, `MAX_TEXT_BYTES`; `attachments` only, never `photos`) is for a grist that forwards to
the Mayor: the client takes it, but the mill refuses it to a grind a model reads. The types and caps are one exported
constant, `grist.GRIST_FILE_TYPES` (`[{ kind, mimes, maxBytes, total }]`, the audio cap being for all the audio together):
read it instead of repeating the list; `PHOTO_MIMES`, `AUDIO_MIMES`, `TEXT_MIMES` and the `MAX_*_BYTES` are read from it.
A refusal names the types, so it names `text/csv`. All the audio of one
grist together may be at most 8 MiB (`MAX_AUDIO_BYTES`); a photo is still capped at 8 MB. Any file
may carry a `name` (a base name, no folders), which goes on the wire as protocol section 8 allows.
`sendGristRecord` returns `{ txid, seq, mill }` for an app that keeps them (in IndexedDB, say);
`sendGrist` still returns the txid. `readAnswerPage` reads one page and returns the cursor, for an
app that polls on its own schedule; `awaitAnswer` is the loop built on it. An answer may carry a
`reading_result` (typed `unknown`; narrow it yourself).

```ts
const { txid, seq, mill } = await grist.sendGristRecord({
  door: d, key, app: 'spellforge', kind: 'tutor-turn', v: '1', input: turn,
  attachments: [{ bytes: clip, mime: 'audio/webm;codecs=opus', name: 'reading.webm' }],
});
// later, from the stored txid, mill and cursor:
const { answer, next } = await grist.readAnswerPage(txid, { door: d, key, mill, since: cursor });
if (answer) show(answer.answer, answer.reading_result);
else cursor = next; // null: not yet; keep `next` for the next page
```

### `createMill`: one gated client, in one file of the app

Whatever is sent to the mill is the AI, and the AI is allowed only on a licensed key. `grist.createMill` binds the door and
the key and refuses first: while the AI is not allowed, `send`, `read` and `wait` throw `grist.NotAllowed` and nothing
reaches the backend. `licence` returns `'licensed' | 'unlicensed' | 'checking'` (bsv's `LicenceState`); `isAllowed`
returns a boolean and its no is `'unlicensed'`. Either is read at every call, and `wait` asks again at every page. The
error's `reason` is `'checking'` or `'unlicensed'` so a screen can say which, and its `message` is one plain line for it.

An app keeps this in one file, `src/services/mill.ts`, and no other file imports `bsv-kit/grist`:

```ts
// src/services/mill.ts
import { door } from 'bsv-kit/bsv';
import { grist } from 'bsv-kit/grist';
import { currentLicence } from './licenceNow'; // 'licensed' | 'unlicensed' | 'checking' (bsv's useLicence)

export const { NotAllowed } = grist;
export const mill = grist.createMill({
  door: new door.Door({ baseUrl, key }),
  key,
  licence: currentLicence,
});

// anywhere else: import { mill, NotAllowed } from './mill';
try {
  const sent = await mill.send({ app: 'cairn', kind: 'sweep', v: '1.1', input: request });
  const answer = await mill.wait(sent.txid, { mill: sent.mill, signal });
} catch (err) {
  if (err instanceof NotAllowed) showLine(err.message, err.reason); // 'checking' or 'unlicensed'
  else throw err;
}
```

`send` is `sendGristRecord` (`{ txid, seq, mill }`), `read` is `readAnswerPage` and `wait` is `awaitAnswer`, each without
`door` and `key`. The other exports stay as they were.

### `bsv-kit/testing`: the fake Postern (test-only)

`import { fakePostern } from 'bsv-kit/testing'` is a fake backend behind a `fetch`, for an app's own
tests: never import it from code that ships. It answers `/me`, `/blobs`, `/messages` (post, page and by txid)
and the challenge; `fake.seen` lists the calls, `fake.records` what the page lists, and
`fake.reply(answer)` adds the mill's sealed answer. `failBlobs`, `failPost`, `postResult` and
`onPoll` bend it.

```ts
const fake = fakePostern();
const d = new door.Door({ baseUrl: fake.base, key: fake.appKey, fetch: fake.fetch });
const sent = await grist.sendGristRecord({ door: d, key: fake.appKey, app: 'cairn', kind: 'sweep', v: '1.1', input: {}, photos: [] });
fake.reply({ re: sent.txid, status: 'answered', answer: {}, grind: { app: 'cairn', kind: 'sweep', v: '1.1' } });
const { answer } = await grist.readAnswerPage(sent.txid, { door: d, key: fake.appKey, mill: sent.mill, since: 0 });
```

Lifted from Postern's `src/services/` (`deliver.ts`, `attachments.ts`, `messages.ts`); Postern's
wire formats are the law, and `tests/fixtures/postern-grist.json` was made by Postern's own code
(`scripts/postern-grist-fixture.ts`). The consumer smoke test (`npm run smoke`, also run by
`npm test`) installs bsv-kit from a fresh clone into a scratch app and imports both entry points.
