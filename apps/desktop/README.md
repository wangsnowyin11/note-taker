# Note Taker — desktop app

Electron + React + TypeScript app for the meeting note-taker. State after M1
([TECH_DESIGN section 10](../../docs/TECH_DESIGN.md)): live captions with speaker labels from the
microphone and system audio, saved transcripts, and a replay mode for working without a meeting.

## Set up

Requires Node 22.18 or newer; the audio helper needs macOS 14.4+ and a Swift toolchain. Everything
runs from `apps/desktop`.

```bash
npm install
```

```bash
npm run install:electron
```

```bash
npm run build:helper
```

- `install:electron` downloads the Electron binary. Electron 45 has no install script of its own,
  so `npm install` alone leaves `node_modules/electron/dist` empty. It does nothing when the binary
  is already there.
- `build:helper` builds `native/audio-helper` (`swift build -c release`). Without it a live session
  ends in an `audio-failed` error; replay and `NOTE_TAKER_AUDIO_FILE` runs do not need it.

`npm install` reports two things, both reviewed (2026-11-29):

- **Install scripts.** `electron-winstaller` (picks a 7-Zip binary for Windows installers) and
  `fsevents` (rebuilds a native module that already ships prebuilt) are denied in `allowScripts`:
  neither is needed to build, run or test on macOS. Revisit `electron-winstaller` when Windows
  packaging starts.
- **6 moderate advisories**, all one issue: `minimatch` (GHSA-g3hv-75wg-m249, slow matching of
  crafted patterns) inside `electron-builder`. Accepted for now: it is a build-time tool that only
  sees patterns from our own config, nothing of it ships in the app, there is no patched release
  for the `minimatch` 9 / 10 lines it depends on, and `npm audit fix --force` would downgrade
  `electron-builder` a major version.

## Run

| Command | What it does |
|---|---|
| `npm run dev:app` | Builds, then opens the dev Electron app the way Finder would. **Use this for live sessions.** |
| `npm run dev` | Starts the app from the terminal with hot reload for the renderer. Good for UI work and replay; cannot capture system audio (see below). |
| `npm test` | Unit tests (vitest). No network, microphone or key. |
| `npm run test:e2e` | Builds and drives the real app over the DevTools protocol: replay, a live session with the mock provider, raw audio, error paths, settings. |
| `npm run typecheck` | Strict TypeScript over main + preload + shared + tests, then renderer + shared. |
| `npm run build` | Production bundles in `out/`. |
| `npm start` | Builds, then runs the production bundles. |
| `npm run package:dir` | Unsigned `.app` in `dist/` for inspecting the bundle. Signing and notarization are out of scope for M1. |
| `npm run fixtures:replay` | Regenerates the hand-written sample replay logs. |
| `npm run replay:record` | Records a run of the real pipeline (mock provider) as a replay log. `-- --script overlap` records the overlapping-speech sample. |
| `npm run latency:summary` | Prints how long translation took per click (first text, complete), by backend and warm / cold / stored. Reads `translation-latency.jsonl` in the dev data directory; pass another file after `--`. |

Dev runs keep their data in `~/Library/Application Support/Note Taker Dev`.

### A live session

1. `npm run dev:app`.
2. Choose the speech provider in Settings (the `sttProvider` setting). Each cloud provider has its
   own API key field there; without a key, Start ends in an error that links to Settings.

   | Provider | Two-channel meetings (Online, Hybrid) | State |
   |---|---|---|
   | `deepgram` (default) | one connection | Used on real meetings. Its live speaker separation is the older of Deepgram's two diarizers and has no tuning options. |
   | `speechmatics` | one connection | Not yet run against the live service. |
   | `soniox` | one connection per channel | Not yet run against the live service. |
   | `assemblyai` | one session per channel, billed by connection time | Not yet run against the live service. Live speaker labels are in beta. |
   | `mock` | no network | Scripted captions for testing. |

   - `mock` needs no key and no network. It plays a scripted conversation, paced by the audio that
     arrives, so the whole pipeline (helper, permissions, levels, raw audio, captions, saving) runs
     for real, but **the captions do not reflect what was said**.
3. Press Start. The first time, macOS asks for Microphone and (Online and Hybrid) System Audio
   Recording for "Electron".

**Why `dev:app` and not `dev`.** macOS attributes a permission request to the app that launched
the process. Started from a terminal, that is the terminal, which does not declare the system
audio usage string: the helper exits with code 11 and no prompt ever appears. `dev:app` opens
`Electron.app` through `open`, so the dev app itself owns its permissions. In-room mode (microphone
only) can work from `npm run dev` if the terminal has microphone access.

With `dev:app` there is no terminal output; set `NOTE_TAKER_LOG_FILE` to get the app log, which
includes the helper's own log lines and a level line per channel every 5 s.

Closing the last window during a session asks "Stop listening and close?"; quitting stops the
session and saves the meeting without asking.

### Environment overrides (development only)

| Variable | Meaning |
|---|---|
| `NOTE_TAKER_USER_DATA` | Use this directory for all app data (throwaway runs). |
| `NOTE_TAKER_LOG_FILE` | `dev:app` only: write the app's stdout and stderr to this file. |
| `NOTE_TAKER_STT_PROVIDER` | Overrides the `sttProvider` setting (any provider id from the table above). |
| `NOTE_TAKER_STT_URL` | Overrides the provider's WebSocket URL (a local fake server in tests). |
| `NOTE_TAKER_AUDIO_FILE` | Play this recording instead of capturing: a `.wav`, or a directory with `ch0.wav` and optionally `ch1.wav` (16 kHz, 16-bit). No helper and no permission needed. |
| `NOTE_TAKER_AUDIO_SPEED` | Speed for `NOTE_TAKER_AUDIO_FILE`; 1 = real time. |
| `NOTE_TAKER_REPLAY`, `NOTE_TAKER_REPLAY_SPEED` | See replay mode. |
| `NOTE_TAKER_LLM_BACKEND=fake` | Replace Claude by a deterministic stand-in that answers `⟦lang⟧ original` per sentence (UI work and `test:e2e`; no account, no network). `NOTE_TAKER_FAKE_LLM_DELAY_MS` sets its time to first text; `NOTE_TAKER_FAKE_LLM_FAIL_ONCE=<text>` fails the first request containing that text. |
| `NOTE_TAKER_CLAUDE_PATH` | Use this Claude Code executable for the subscription connection instead of the one bundled with the Agent SDK. |
| `NOTE_TAKER_ONBOARDING=off` | Never open guided setup by itself (M4-A). `test:e2e` sets it for every check that is not about setup. |
| `NOTE_TAKER_SILENCE_HINT_MS` | The silence time before the "no sound" hint, instead of 10 000 (M4-A). |

### Replay mode

Replay feeds a saved event log through the same path a live session uses, so the UI can be built
and tested without a meeting, a microphone or any API key.

- **Menu:** Developer > Replay… (dev runs only). Shortcuts Cmd+Shift+1 to 4 play two samples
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

A replayed meeting is saved like a real one (unless `--replay-no-persist`), so `meetings.list`,
`meetings.get` and `meetings.delete` have data to work with. Every replay gets fresh ids, so the
same log can be played any number of times.

Sample logs in [fixtures/replay](fixtures/replay):

| File | Contents |
|---|---|
| `english-3-speakers.jsonl` | Hand-written. About 110 s, "Me" plus two remote speakers, 16 turns, 29 sentences with partials. One speaker is cut off by another, but there is never more than one in-progress line at a time. |
| `mixed-language.jsonl` | Hand-written. About 26 s, English and Chinese turns, including one speaker who switches language (which starts a new turn). |
| `pipeline-mock.jsonl` | Recorded from the real assembler (mock provider's default script). About 43 s, 10 turns (one left empty), 12 sentences, one Chinese turn. |
| `overlap-continue.jsonl` | Recorded from the real assembler (overlap script). About 38 s, 9 turns (one left empty), 8 sentences. Two lines in progress at once, and twice a speaker who keeps talking across someone else's finalized sentence and continues in a new turn below it. |

The hand-written dialogue is in [fixtures/replay/build.mjs](fixtures/replay/build.mjs); the script
only expands each sentence into partial and final events with plausible timing. The recorded logs
come from `npm run replay:record`. The log format is documented in
[src/shared/replay.ts](src/shared/replay.ts): one JSON object per line,
`{"atMs": <ms from start>, "event": <contract event>}`, with an optional header line.

## Guided setup and input checks (M4-A)

A first launch opens guided setup, a page of the full window that never blocks the app: privacy
statement, languages, microphone and system-audio permission with a real capture test, the speech
service and its key (checked with one real connection) or "Try without an account", the Claude
connection, a sound check, and a summary. It is reopened from the app menu ("Set Up Note Taker…"),
from Settings > Setup ("Set up again") and from a failed Start ("Check setup").

While a session runs, a small level meter per channel sits next to the listening indicator (full
window and overlay). When no sound arrives for 10 s after Start, a hint with the likely cause and
the fix shows beside the captions, never in or over them.

What is ready comes from one function, `buildSetupStatus` in `src/main/setup/status.ts`. Details,
the permission behaviour observed, timings against the 2-minute target and the Windows
counterparts: [docs/m4/onboarding-notes.md](../../docs/m4/onboarding-notes.md).

## Translation (M2)

Each turn has a small button with the language it would switch to. A click replaces that turn's
text in place with its translation; another click switches back. Nothing is translated before a
click. Design: [TECH_DESIGN 3.4](../../docs/TECH_DESIGN.md); findings and measurements:
[docs/m2/translation-notes.md](../../docs/m2/translation-notes.md).

**Claude connection** (Settings > Claude; setting `llmBackend`):

- **Claude subscription** (default): the Claude Agent SDK on the Claude Code sign-in of this Mac.
  No API key. One-time step, in Terminal, with the Claude Code that ships inside the SDK (nothing
  else to install):

  ```bash
  node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude auth login
  ```

  Done on this Mac on 2026-11-29. A separately installed Claude Code that is signed in is
  expected to work as well (same Keychain entry); that has not been tried.
- **Claude API key**: the `anthropic` key under Settings > API keys.

"Test connection" makes one tiny real request and shows the time to the first text.

- **LlmClient** ([src/main/llm](src/main/llm)): one interface for streaming text, three backends:
  `claude-subscription`, `anthropic-api` and a fake. The subscription helper is a pure text
  generator (no tools, no settings files, no session files, our own system prompt) started from an
  allowlisted environment, so no `ANTHROPIC_API_KEY` or similar can override the sign-in. One
  helper is kept warm and serves exactly one request; a replacement starts in the background.
- **Translator** ([src/main/translation](src/main/translation)): one request per turn for the
  sentences not translated yet, with the six sentences before as context and matching glossary
  terms. The answer is `[n] translation` per line and is mapped back per sentence; a sentence the
  model merged or dropped is asked for again alone. Each finished sentence is stored under
  (utterance, language), so a second click is instant and survives a restart. A turn still being
  spoken stays in translation: its new sentences are translated as they finalize. Switching back
  aborts the request. At most three requests run at once; "Translate all" packs sentences across
  turns and yields to clicks.
- **Hotkey and overlay**: the global "Translate the latest turn" shortcut (Settings > Shortcuts,
  default Ctrl+Alt+T) calls `TranslationService.toggleLatest`: the newest turn that shows text in
  the meeting on screen switches to the preferred language or back, in every window; a turn with
  only an in-progress line counts and is then followed; nothing happens when that turn is already
  in the preferred language. The overlay renders the same turn row, so its button works there too.
- **Latency log**: every click writes one line (backend, model, turn length, first text, complete,
  warm / cold / stored) to the app log and to `translation-latency.jsonl` in the data directory.
  No transcript text.

## Explain and Ask (M3)

- **Explain**: click a finished sentence, or select a word or phrase in it and press the "Explain"
  chip, for a short explanation in your language in a popover. Stored per sentence, selection and
  language. Full window and saved transcripts; not in the compact overlay.
- **Ask**: the Ask tab of the side region (opened by "Ask" in the bottom bar) answers a question about the meeting on screen, with
  citations that jump to the source sentence, and keeps the questions with the meeting.

Code: [src/main/assistant](src/main/assistant) (prompts, the `AssistantService`), and in the
renderer `components/Assistant.tsx`, `components/AskPanel.tsx`, `state/assistant.ts`. Design,
budget, measured latency and reviewed examples: [docs/m3/assistant-notes.md](../../docs/m3/assistant-notes.md).
Every request writes one line (numbers only) to `assistant-latency.jsonl` in the data directory.
## Key points and Catch me up (M3)

Design: [TECH_DESIGN 3.5 and 3.6](../../docs/TECH_DESIGN.md); state format, prompts, cost and
measured latencies: [docs/m3/insights-notes.md](../../docs/m3/insights-notes.md).

- **Summarizer** ([src/main/insights](src/main/insights)): keeps a meeting's key points (per-speaker
  points, decisions, action items with owner) in the user's language. Each update sends the stored
  state plus only the sentences finalized since, and the model answers with a small JSON patch that
  the app validates and applies, so ids of existing items never change and a bad answer cannot damage
  what is stored (it is asked for once more, then reported). About every 75 s or after about 250 new
  words, never two at once, skipped when next to nothing was said, once more at Stop.
- **Cost rule.** A running meeting is summarized only while some window has the key-points panel
  open, or with Settings > "Keep key points updated in the background" (off by default). Opening the
  panel mid-meeting catches up from the stored state. A saved meeting shows its stored key points and
  is summarized only when the user presses "Make key points" / "Update".
- **Catch me up**: the button in the bottom bar (the tab of the side region on a narrow window) and in the overlay, or the global shortcut
  (Settings > Shortcuts, default Ctrl+Alt+C). One streamed request over the last 2 minutes (Settings:
  1 to 5) with the key points as background, 3 to 5 bullets, each linked to its source sentences.
  Works with the panel closed.
- **In the meeting's language (M4)**: a switch in the panel when the meeting was not held in the
  reader's language. It is a translation of the same items (ids and source links kept), made by
  Haiku the first time a window asks, stored per language, and kept in step only while it shows.
- **Terms stay the same (M4)**: Explain, Ask and Catch me up are given how this meeting's key points
  and stored translations already worded what they are about (`insights/usedWording.ts`).
- Notes, bookmarks, search, the keyboard cursor and the rest of M4 workstream C:
  [docs/m4/workstream-c.md](../../docs/m4/workstream-c.md).
- Both use `claude-sonnet-5-5` through `LlmClient`, with thinking off. Every update and every
  catch-up writes one line (times, sizes, token counts; no text) to the app log and to
  `insights-latency.jsonl` in the data directory.
- With `NOTE_TAKER_LLM_BACKEND=fake` these two prompts get deterministic answers from
  [src/main/insights/devFake.ts](src/main/insights/devFake.ts) (`NOTE_TAKER_FAKE_INSIGHTS_FAIL_ONCE`,
  `NOTE_TAKER_FAKE_INSIGHTS_BAD_ONCE`).

## Glossary and "This is me" (M4)

**Glossary** (PRD 6.2). Names and jargon, each with an optional note that says what the term means
or how to write it ("ARR = annual recurring revenue; keep as ARR"). A note can also give a
pronunciation ("Nguyen = sounds like: win"), which Speechmatics uses.

- *Global* terms are managed in Settings > Glossary: add, edit, delete, names you gave speakers as
  one-click suggestions, and the whole list as plain text (one `term = note` per line) to export
  and import. Up to 500 terms.
- *A meeting's own* terms are typed under "Terms" in the bottom bar, before Start or during the
  meeting. Up to 50; they are deleted with the meeting.
- Earlier terms have priority: the meeting's own first, then the global ones in list order.

Where it goes:

| Consumer | How | When a change applies |
|---|---|---|
| Speech recognition | Key terms, cut to each provider's documented limit by `planKeyterms` ([src/shared/glossary.ts](src/shared/glossary.ts)): Deepgram 500 tokens in total (the app stays under an estimated 450), Speechmatics 1000 terms of at most 6 words, Soniox 8000 context tokens (6000 used), AssemblyAI 100 terms of at most 50 characters. Settings says how many terms the chosen provider will not get; the app log has a `key terms:` line per session. | From the next session. Deepgram and AssemblyAI document mid-stream updates; the app does not use them yet. |
| Translation, Explain | The entries that occur in the sentences at hand. | The next request. |
| Key points, Catch me up, Ask, notes | The first entries that fit a size budget. | The next request. |

**"This is me"** (M1 defect D-06). In In room and Hybrid meetings every speaker label offers "This
is me" on hover or keyboard focus; the marked speaker is "Me" in captions, the overlay, key points
and exports, and is the reader the Claude features address. One speaker per meeting; choosing
another moves the mark; "Not me" removes it. Online meetings keep the automatic "Me" for the
microphone. Command `speaker.setSelf`, event `speaker.selfChanged`. Key points and notes written
before the mark was set keep their old wording until they are regenerated.

**One helper for every prompt**: [src/main/llm/promptContext.ts](src/main/llm/promptContext.ts).
It names speakers in the language the model writes in (a given name; otherwise "发言人 2",
"話者 2", "Speaker 2"; the user's own label, "我" / "Me"), says who the reader is on a separate
line, and builds the `<glossary>` block and the one sentence that explains it. Translation,
Explain, Ask, key points, Catch me up and notes all go through it, so none of them depends on the
English labels. The app's own UI labels stay "Me" / "Speaker N".

### Hybrid: checking for duplicate captions

In Hybrid the microphone also hears the remote side from the loudspeaker. The helper's echo
cancellation removes most of it and the assembler drops microphone text that repeats system audio.
To measure what is left (needs a stored speech key; the mock provider's captions do not depend on
the audio, so it cannot show this):

1. Settings: a real speech provider, "Keep raw audio" on. `npm run dev:app`, start a Hybrid meeting.
2. Play speech through the Mac's speakers and say nothing yourself, for example
   `say "Production is planned for Thursday the twelfth."` for a dozen sentences.
3. Stop. In the meeting's audio directory, `stt-segments.jsonl` has what the provider heard:
   `"ch":0` lines with `"final":true` are echo that got past echo cancellation. The saved transcript
   shows what got past the assembler as well: every microphone turn in it is a duplicate or a
   garbled one.

One run on 2026-11-29 (MacBook Pro speakers and microphone, Deepgram, 12 sentences from two `say`
voices, 60 s): the provider transcribed 3 microphone segments, all in the first 18 s while echo
cancellation was still adapting, none after. The assembler dropped 2 as duplicates. 1 reached the
transcript: a garbled echo ("Give me the top one." for "The staging cluster moved…"), which no
text comparison can recognise. So: no exact duplicates, one wrong microphone caption at the start.
A single run in one room, not a rate. In the same run Deepgram gave the two voices three speaker
ids and split one sentence between two of them.

## The live pipeline

`session.start` runs: audio helper -> speech provider -> `TranscriptAssembler` -> contract events
-> store and windows. `createPipelineFactory` in
[src/main/pipeline/index.ts](src/main/pipeline/index.ts) builds the parts; the seams are in
[src/main/session/seams.ts](src/main/session/seams.ts).

- **Audio** ([src/main/audio](src/main/audio)). `HelperAudioSource` spawns
  `audio-helper stream --mode <scenario>` and decodes stream protocol v1. Helper exit codes 10 / 11
  become the `mic-permission` / `system-audio-permission` errors. Error messages are one short
  sentence for the user; what the helper printed is in the app log only. `FileAudioSource` plays a
  recording instead. With `keepRawAudio` on, `RawAudioWriter` writes `ch0.wav` / `ch1.wav` into the
  meeting's audio directory, valid even after a crash.
- **Checking who said what.** With `keepRawAudio` on, the same directory also gets
  `stt-segments.jsonl`: every segment the provider sent, with the speaker id it gave each word
  (`[text, startMs, endMs, speaker]`). If two voices carry the same id there, the provider merged
  them; the app only ever splits by these ids. It is deleted with the meeting.
- **Speech-to-text** ([src/main/stt](src/main/stt)). A registry keyed by `sttProvider`. An adapter
  is one file implementing `SttConnector` plus one registry line. `ResilientSttProvider` adds
  reconnect with backoff, a 30 s replay buffer, the `reconnecting` state, `stt-auth` on a refused
  key and `stt-failed` after 120 s without a connection. Keys come only from secure storage and are
  never logged. Providers without two-channel streaming are wrapped in `perChannelConnector`. Every
  way out of an AssemblyAI session sends `Terminate`, because it bills for connection time.
  ElevenLabs is not offered: its documentation says speech-to-text data is retained by default.
- **Assembler** ([src/main/pipeline/assembler.ts](src/main/pipeline/assembler.ts)). Its rules are
  at the top of the file. The ones a UI relies on:
  - a finalized sentence is emitted once and never changes;
  - a turn has one speaker and one language; a new speaker, a new language or a 2 s pause starts a
    new turn;
  - **text is only ever added at the bottom.** Turns are shown in the order they start. Once a
    sentence is finalized, no earlier turn receives anything more. A speaker who keeps talking
    across someone else's finalized sentence continues in a new turn below it; their in-progress
    line is moved there just before the other sentence is emitted. The turn it left can end up
    with no text at all, which is why empty turns must be hidden;
  - Online: the microphone is one speaker, the user (`ch0:_`, `isSelf`). In room and Hybrid nobody
    is marked as the user yet;
  - Hybrid: microphone text that repeats what was just heard on system audio is dropped, which
    delays microphone sentences by up to 1.2 s.
- **Sessions** ([src/main/session](src/main/session)). A Start that fails saves nothing. A running
  session records a heartbeat every 5 s, so a meeting cut short by a crash is closed at its last
  heartbeat on the next launch.

## Layout and ownership

```
src/shared/      the contract: types, events, commands             frozen, additive changes only
src/preload/     the bridge that exposes window.noteTaker           C
src/main/
  index.ts       startup wiring                                     C
  closeGuard.ts  asks before the last window closes mid-session
  session/       SessionController, seams, LiveSource wiring        C
  llm/           LlmClient and its backends (Claude access)         F
  translation/   Translator, latency log                            F
  insights/      rolling key points, Catch me up (M3)               H
  replay/        replay log parser and ReplaySource                 C
  store/         SQLite schema, migrations, repository              C
  settings/      settings file + provider keys                      C
  platform/      everything OS-specific, behind one interface       C
  setup/         setup status, onboarding progress, capture test,   M4-A
                 key check, sound check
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

## The renderer's contract

The caption UI lives under `src/renderer` (see its own README there). The renderer is sandboxed with context isolation: no Node, no network.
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
  (a window can open or reload mid-session). Apply events idempotently, keyed by id.
- `Speaker.displayName` is null until renamed; `speakerLabel()` gives the default ("Me",
  "Speaker 2"). Show the translate button when `!sameLang(turn.sourceLang, preferredLang)`, never
  by testing for English.
- Provider keys are write-only: `settings.set({ providerKeys: { anthropic: '…' } })` stores one,
  `null` deletes it, and `settings.get()` only reports `{ isSet: true }`.
- Key points and catch-up arrive as `keypoints.updated` / `keypoints.status` / `keypoints.failed`
  and `catchup.started` / `catchup.delta` / `catchup.failed` (M3-H); `meetings.get` brings the
  stored key points as `keyPoints`.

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
`meetings.audio_dir`; `meetings.last_alive_at` (session heartbeat); `keypoints.lang` (the design
calls for a second rendering in the meeting's language). A database trigger rejects any update of
utterance text.

**Platform module.** [src/main/platform](src/main/platform) is the only place that knows the OS:
paths, the System Settings privacy panes, secure key storage. Keys are encrypted with Electron
`safeStorage` (Keychain-backed on macOS, DPAPI on Windows) and stored as ciphertext in
`secrets.json`; nothing touches the Keychain until a key is first read or written.

**Security.** Context isolation on, sandbox on, no Node integration, strict CSP, navigation and
`window.open` blocked. The preload exposes one function per command, each bound to a fixed
channel; main validates the sender and the argument shape of every call.

## Verified and not verified

State on 2026-11-29, macOS 26.7, Node 26.10, Electron 45.5. The full end-to-end report is
[docs/m1/test-report.md](../../docs/m1/test-report.md).

Verified by running the app:

- Live sessions in Online, In room and Hybrid with the **mock** provider, through the real helper
  (`npm run dev:app`): microphone and system audio both carry signal, captions appear, Stop saves
  the meeting, kept audio is valid WAV.
- Replay of every sample log. For `overlap-continue.jsonl` at 1x in a 480 px window, a per-frame
  monitor recorded no position change and no text change of any finalized sentence.
- Closing the last window during a session: cancelling keeps the window and the session;
  confirming stops the session, saves the meeting with its end time and closes the window. The
  dialog's answer was supplied through the main-process inspector, not by a mouse click.
- Quitting mid-session stops it cleanly without a question.
- `npm run test:e2e`: replay, live with the mock provider fed by a recording, raw audio on and off,
  the missing-key error (which leaves no meeting behind), settings.

Verified in tests only (`npm test`):

- The Deepgram, Speechmatics, Soniox and AssemblyAI adapters, reconnect and the replay buffer,
  against fake WebSocket servers built from each provider's documentation.
- The assembler's rules, including the bottom-only rule on random overlapping speech.
- Helper exit codes, a corrupt stream, crash-safe WAV writing, the heartbeat end time.

Not verified:

- **Speechmatics, Soniox and AssemblyAI against their live services**: no key was available, so
  whether they connect at all, and how well they separate speakers, is unknown.
- The Deepgram adapter has been used on real meetings by the user, not measured by this workstream.
- Hybrid echo removal with real speech (the mock's captions do not depend on the audio).
- The permission-denied flows in the real app, and a fresh machine's first prompts.
- Device changes mid-session, sessions longer than a few minutes.
- The "Stop listening and close?" dialog clicked by hand; Developer menu items clicked by hand.
- The packaged `.app` (unsigned; the helper is not bundled yet). Nothing ran on Windows.
