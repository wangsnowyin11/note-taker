# Note Taker — desktop app

Electron + React + TypeScript app for the meeting note-taker. This directory is the M1 skeleton
(workstream C in [TECH_DESIGN section 10](../../docs/TECH_DESIGN.md)): the shared contract, typed
IPC, the store, the session controller with its plug-in seams, and replay mode. The live audio
pipeline (workstream D) and the caption UI (workstream E) build on it in parallel.

## Run, test, replay

Requires Node 22.18 or newer. Everything runs from `apps/desktop`.

```bash
npm install
```

```bash
npm run dev
```

```bash
npm test
```

```bash
npm run typecheck
```

| Command | What it does |
|---|---|
| `npm run dev` | Starts the app with hot reload for the renderer. Data goes to `~/Library/Application Support/Note Taker Dev`. |
| `npm test` | Unit tests (vitest, Node environment). |
| `npm run typecheck` | Strict TypeScript over main + preload + shared + tests, then renderer + shared. |
| `npm run build` | Production bundles in `out/`. |
| `npm start` | Builds, then runs the production bundles. |
| `npm run package:dir` | Unsigned `.app` in `dist/` for inspecting the bundle. Signing and notarization are out of scope for M1. |
| `npm run fixtures:replay` | Regenerates the sample replay logs. |

`npm install` downloads the Electron binary through Electron's own install script, which is
allow-listed in `package.json` (`allowScripts`).

### Replay mode

Replay feeds a saved event log through the same path a live session uses, so the UI can be built
and tested without a meeting, a microphone or any API key.

- **Menu:** Developer > Replay… (dev runs only). Shortcuts Cmd+Shift+1 to 4 play the two samples
  at 1x or 4x; "Replay Log File…" opens any `.jsonl` log; Cmd+. stops.
- **Command line:**

```bash
npm run dev -- -- --replay=fixtures/replay/english-3-speakers.jsonl --replay-speed=4
```

| Flag | Environment variable | Meaning |
|---|---|---|
| `--replay=<file>` | `NOTE_TAKER_REPLAY` | Log to play once the window has loaded. |
| `--replay-speed=<n>` | `NOTE_TAKER_REPLAY_SPEED` | 1 = real time (default), 4 = four times faster. |
| `--replay-no-persist` | | Do not save the replayed meeting to the store. |
| | `NOTE_TAKER_USER_DATA` | Use this directory for all app data (throwaway runs). |

A replayed meeting is saved like a real one (unless `--replay-no-persist`), so `meetings.list`,
`meetings.get` and `meetings.delete` have data to work with. Every replay gets fresh ids, so the
same log can be played any number of times.

Sample logs in [fixtures/replay](fixtures/replay):

| File | Contents |
|---|---|
| `english-3-speakers.jsonl` | About 110 s, "Me" plus two remote speakers, 16 turns, 29 sentences with partials, one interruption where two turns are in progress at once. |
| `mixed-language.jsonl` | About 26 s, English and Chinese turns, including one speaker who switches language (which starts a new turn). |

The dialogue is hand-written in [fixtures/replay/build.mjs](fixtures/replay/build.mjs); the script
only expands each sentence into partial and final events with plausible timing. The log format is
documented in [src/shared/replay.ts](src/shared/replay.ts): one JSON object per line,
`{"atMs": <ms from start>, "event": <contract event>}`, with an optional header line.

## Layout and ownership

```
src/shared/      the contract: types, events, commands             frozen, additive changes only
src/preload/     the bridge that exposes window.noteTaker           C
src/main/
  index.ts       startup wiring                                     C
  session/       SessionController, seams, LiveSource wiring        C
  replay/        replay log parser and ReplaySource                 C
  store/         SQLite schema, migrations, repository              C
  settings/      settings file + provider keys                      C
  platform/      everything OS-specific, behind one interface       C
  ipc/           command registration and validation                C
  pipeline/      TranscriptAssembler + the PipelineFactory          D
  audio/         client for native/audio-helper                     D
  stt/           adapter for the chosen STT provider                D
src/renderer/    React UI                                           E
fixtures/replay/ sample event logs
test/            unit tests
```

D and E do not need to touch each other's directories or the C-owned ones. If either needs a
change in a C-owned file, keep it small and say so in the hand-over.

### Rule for `src/shared` from now on: additive only

Main, preload and renderer are built against these types by different sessions. After this
skeleton lands you may **add** event types, commands and optional fields. You may not rename,
remove or change the type of anything that exists. `test/ipcContract.test.ts` pins the event and
command lists; extend it when you add to the contract.

## Where workstream D plugs in (live pipeline)

One function: `createPipelineFactory` in [src/main/pipeline/index.ts](src/main/pipeline/index.ts).
It returns `null` today, which makes `session.start` end in the `pipeline-unavailable` error state.
Return a `PipelineFactory` and live sessions work; nothing else has to change.

The interfaces are in [src/main/session/seams.ts](src/main/session/seams.ts):

| Seam | You implement | Notes |
|---|---|---|
| `AudioSource` | in `src/main/audio` | Spawns the helper and decodes stream protocol v1. Binary path: `platform.paths.audioHelperBinary()` (null if not built). Map helper exit codes 10 / 11 to `PipelineError('mic-permission' / 'system-audio-permission')`. |
| `SttProvider` | in `src/main/stt` | The contract from the bake-off, now in [src/shared/stt.ts](src/shared/stt.ts). Optional `onStatus` / `onError` hooks (`SttProviderHooks`) drive the `reconnecting` state and fatal errors. API key: `settings.getProviderKey(sttProviderKeyId('<provider>'))`. |
| `TranscriptAssembler` | in `src/main/pipeline` | `push(segment)`, `flush()`, `onEvent(cb)`. Mints turn and utterance ids. Must uphold the rules at the top of [src/shared/events.ts](src/shared/events.ts). |

What the skeleton already does for you ([LiveSource](src/main/session/liveSource.ts) and
[SessionController](src/main/session/sessionController.ts)):

- Wires frames to `pushAudio`, segments to the assembler, assembler events to the sink.
- Starts STT before audio; stops audio, then STT, then flushes the assembler. Finals that arrive
  while stopping are still saved and shown.
- Creates and ends the meeting row, persists every `turn.started` / `utterance.final` **before**
  broadcasting it, and emits `session.state`.
- Passes `SessionContext.rawAudioDir`: a directory when `keepRawAudio` is on, otherwise null.
  Writing `ch0.wav` / `ch1.wav` there is still to do (marked `TODO(D)` in `liveSource.ts`).

Things to know:

- Speaker keys are `ch<channel>:<providerSpeakerId>`; build them with `makeSpeakerKey`. Set
  `Speaker.isSelf` for the user's own voice and `ordinal` (1, 2, …) for the others;
  `displayName` stays null until the user renames.
- The dev Electron binary already declares both `NSMicrophoneUsageDescription` and
  `NSAudioCaptureUsageDescription`, so the helper's permission prompts can appear when it is
  spawned from `npm run dev`. That has not been tried yet.
- Test your assembler by recording its events to a replay log; the format is the contract itself.

## Where workstream E plugs in (caption UI)

Everything under `src/renderer` is yours; the current `App.tsx` is a throwaway placeholder that
lists turns as plain text. The renderer is sandboxed with context isolation: no Node, no network.
Its only capability is `window.noteTaker`, typed as `NoteTakerApi` in
[src/shared/commands.ts](src/shared/commands.ts):

```ts
const off = window.noteTaker.events.subscribe((event) => { /* AppEvent, switch on event.type */ });
await window.noteTaker.session.start({ scenario: 'online' });
await window.noteTaker.speakers.rename({ meetingId, speakerKey, displayName: 'Sarah' });
```

Import types from `@shared/index` (not `@shared/stt`, which is main-only).

Things to know:

- Event rules are at the top of [src/shared/events.ts](src/shared/events.ts). In short: a turn has
  at most one in-progress line; `utterance.partial` replaces it (empty text clears it);
  `utterance.final` appends a sentence and clears it. Two turns can be in progress at once.
- A turn can exist with no text yet. Hide turns that have neither a sentence nor a partial.
- On mount, call `session.getState()` and, if it has a `meetingId`, `meetings.get(id)` to catch up
  (a window can open or reload mid-session). Apply events idempotently, keyed by id. The
  placeholder shows the pattern.
- `Speaker.displayName` is null until renamed; `speakerLabel()` gives the default ("Me",
  "Speaker 2"). Show the translate button when `!sameLang(turn.sourceLang, preferredLang)`, never
  by testing for English.
- Provider keys are write-only: `settings.set({ providerKeys: { anthropic: '…' } })` stores one,
  `null` deletes it, and `settings.get()` only reports `{ isSet: true }`.
- Until D lands, `session.start` resolves with `status: 'error'`, code `pipeline-unavailable`.
  Use replay for captions.
- `translation.requested`, `translation.delta` and `keypoints.updated` are declared for M2 / M3;
  nothing emits them yet.

## Design choices

**Build: electron-vite 6 (Vite 8), Electron 45.** One config builds main, preload and renderer,
with hot reload for the renderer and restart-on-change for main (`npm run dev -- --watch`). It is
the most widely used Vite-based Electron setup, is actively released, and adds no runtime code to
the app. Electron Forge with its Vite plugin was the alternative; it couples the build to Forge's
packaging, and packaging here is deliberately a separate, later concern (electron-builder config
in [electron-builder.yml](electron-builder.yml)).

**SQLite: Node's built-in `node:sqlite`.** Electron 45 ships Node 24, whose `node:sqlite` includes
FTS5. There is no native module, so nothing to rebuild per Electron version or per architecture,
and the same code runs under plain Node in the tests. `better-sqlite3` is the usual choice and is
faster under heavy load, but needs a rebuild against Electron's ABI on every Electron upgrade and
for every target platform; this app writes a few rows per second at most. `node:sqlite` is still
marked "release candidate" in Node 24, so all access goes through one class
([store.ts](src/main/store/store.ts)); swapping the driver would touch only that file.

**Search: FTS5 with the trigram tokenizer.** The default tokenizer splits on spaces and cannot find
a word inside Chinese or Japanese text. Trigram indexing gives case-insensitive substring search
in any language. Terms shorter than three characters (common in Chinese: 销售, 合同) cannot use
the index and fall back to a `LIKE` scan, which is fine at local-transcript sizes.

**Schema** follows TECH_DESIGN 3.7, plus: integer keys on `utterances` / `translations` for the
search index; `speakers.is_self` and `ordinal` (default labels without storing English strings);
`meetings.audio_dir`; `keypoints.lang` (the design calls for a second rendering in the meeting's
language). A database trigger rejects any update of utterance text.

**Platform module.** [src/main/platform](src/main/platform) is the only place that knows the OS:
paths, the System Settings privacy panes, secure key storage. Keys are encrypted with Electron
`safeStorage` (Keychain-backed on macOS, DPAPI on Windows) and stored as ciphertext in
`secrets.json`; nothing touches the Keychain until a key is first read or written.

**Security.** Context isolation on, sandbox on, no Node integration, strict CSP, navigation and
`window.open` blocked. The preload exposes one function per command, each bound to a fixed
channel; main validates the sender and the argument shape of every call.

## Verified and not verified

Verified on macOS 26.7, Node 26.10, Electron 45.5 (2026-11-26):

- `npm test` (108 tests) and `npm run typecheck` pass.
- `npm run dev` with `--replay`: both sample logs rendered in the placeholder window, including
  in-progress lines, the Chinese turns, and catching up after a window reload mid-session.
- From the renderer, through the bridge: list / get / delete meetings, rename speaker (event
  received), get settings, a malformed request rejected, `session.start` returning
  `pipeline-unavailable`. `require` and `process` are undefined in the page.
- Production bundles (`npm start`) load from `file://` under the CSP with no console errors.
- `npm run package:dir` produces a bundle whose `Info.plist` has both usage strings.
- The app quits cleanly on SIGTERM and the replayed meeting has its end time.

Not verified:

- The Developer menu items were not clicked (replay was started with the flag and the
  environment variables, which call the same function).
- Secure storage against the real Keychain: storing a key was tested only with a fake store, to
  avoid triggering a Keychain prompt. `SafeStorageStore` itself has no test.
- `openPrivacySettings` deep links were not opened. The system-audio link targets the Screen &
  System Audio Recording pane and should be checked on a real permission flow.
- The packaged `.app` was not launched (it is unsigned), and the audio helper is not bundled yet.
- Nothing ran on Windows.
