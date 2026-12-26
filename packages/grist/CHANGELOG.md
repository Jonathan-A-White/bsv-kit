# Changelog: @bsv-kit/grist

Newest first. Breaking changes come first in a release, each with its migration in one sentence.

## Unreleased

- Fixed: the mill key lookup and a `/messages` page that answer with a failing status abort their request, so the unread
  body does not keep the connection open (mw-dav23jp).
- Fixed: an upload or a post that is refused with a body that never finishes rejects after 30 s with the refusal's error
  and the fallback words, instead of waiting for ever (mw-g8zpoe7).
- Fixed: the mill key lookup, an upload and a post abort the request of a body they give up on, so the connection is not
  left open (mw-g8zpoe7).
- Fixed: the mill key lookup and a `/messages` page whose JSON body never finishes end after 30 s in an `ApiTimeoutError`
  instead of waiting for ever; a stalled page's request is aborted (mw-k8ndoj1).

## 0.5.0 (2026-11-02)

- Fixed: `awaitAnswer` and `mill.wait` no longer read the key's whole history from `since=0`. They look the grist up by its
  txid (`GET /api/messages?txid=`) and read from its own seq, because its answer is indexed after it; on a key with a long
  history the read from 0 outlasted a short app open and never reached an answer. They read from 0 only when the backend
  does not name the grist (mw-026yqg.5).
- New: `seq` in the options of `awaitAnswer` and `mill.wait`: the grist's seq (`sendGristRecord` returns it), which skips the
  lookup. `fakePostern` answers `GET /api/messages?txid=` (mw-026yqg.5).

## 0.4.0 (2026-10-30)

- New: `grist.createMill({ door, key, licence })` (or `isAllowed`), the one gated mill client an app imports for grist:
  `send`, `read` and `wait` throw `grist.NotAllowed` before anything is sent or read while the AI is not allowed. Its
  `reason` is `'checking'` or `'unlicensed'`, and its `message` is one plain line for the screen. `wait` asks the gate at
  every page. Existing exports are unchanged (mw-mr4xgrw.2).

## 0.3.0 (2026-10-21)

- New: a `GristFile` may be `text/csv`, up to 200 KiB (`MAX_TEXT_BYTES`), for a grist that forwards to the Mayor; the client
  cannot tell which grind that is, so the mill still refuses it to a grind a model reads. A refusal line names `text/csv`
  (mw-rfjjzd.13).
- New: `GRIST_FILE_TYPES`, the one list of file types and byte caps (photo, audio, text), and `TEXT_MIMES`; `PHOTO_MIMES`,
  `AUDIO_MIMES`, `MAX_PHOTO_BYTES` and `MAX_AUDIO_BYTES` are read from it, with the same values. An app reads the list
  instead of repeating it. `PHOTO_MIMES` and `AUDIO_MIMES` are typed `readonly string[]` now, not tuples of literals
  (mw-rfjjzd.13).

## 0.2.0 (2026-10-16)

Everything since 0.1.0 (the v0.1.0 tag of 2026-10-09); the version number was raised on 2026-10-09 and the tag v0.2.0 is
made on 2026-10-16.

- Changed: the record payload cap is 20480 bytes (`MAX_PAYLOAD_BYTES`), double what it was, so a long spoken question and a
  receipt send (mw-5r3p30.343).
- New: audio attachments (`audio/webm`, `audio/ogg`, `audio/mp4`; a codec suffix is dropped), optional file names, and
  `sendGristRecord`, which returns `{ txid, seq, mill }`; `sendGrist` and photos are unchanged (mw-026yqg.4).
- New: `readAnswerPage` reads one page of answers from a cursor, for an app that polls on its own schedule; `awaitAnswer` is
  the loop built on it; an answer may carry `reading_result` (mw-026yqg.4).
- New: `bsv-kit/testing`, the fake Postern the grist tests use (`fakePostern`, `reply`), for an app's own tests; test-only
  (mw-026yqg.4).

## 0.1.0 (2026-10-09)

- New: `sendGrist` (photos sealed to the mill's key, the grist sealed to it in a BRC-78 envelope and posted) and
  `awaitAnswer` (pages the mill's answers until the one for the txid arrives; `refused` and `failed` resolve too), with
  `decryptAnswer`. Imports bsv as `bsv-kit/bsv`.
