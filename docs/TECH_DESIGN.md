# Meeting Note Taker — Technical Design

Status: draft for review · 2026-11-26 · Companion to [PRD.md](PRD.md)

## 1. Summary of decisions

| Area | Decision | Why |
|---|---|---|
| Form factor | macOS desktop app, no meeting bot | Works with every meeting app and in-person rooms; nothing for other participants to admit. |
| App shell | Electron + React + TypeScript | Fast UI iteration, always-on-top overlay window, global hotkeys, and a path to Windows later. |
| Audio capture | Small native Swift helper process (`audio-helper`) | System audio capture needs macOS native APIs; keeping it in a separate process isolates the only platform-specific code. |
| Speech-to-text | Cloud streaming API with live speaker separation, behind a provider interface | Lowest delay and best accuracy; provider chosen by bake-off in M0. |
| Translation, summaries, explain | Claude (via `LlmClient`, see Claude access): `claude-haiku-5-5` for per-sentence translation, `claude-sonnet-5-5` for key points, catch-up, ask and final notes | Small fast model on the latency-critical path, stronger model where reasoning matters. |
| Claude access | Two interchangeable backends behind one `LlmClient` interface, chosen by a setting. **Default for the personal build: the user's Claude subscription**, through the Claude Agent SDK using the Claude Code login on the Mac (no API key). **Option: Claude API key**, which is what the product version will use. Decided by the user 2026-11-29, replacing the 2026-11-26 choice of API credit. | The user wants no API key for personal use. Known trade-offs, accepted: Anthropic's terms do not explicitly cover a personal app on subscription login and do not allow it for a distributed product; usage counts against the same limits as Claude Code; each SDK call starts a helper process, so the client keeps a warm session and click-to-text latency is measured in M2. The API-key backend exists from day one so productization is a settings change. |
| Speech model strategy | Cloud provider for the proof of concept (free credits); own open-source or fine-tuned model as a later track behind the same `SttProvider` interface | Production options are provider pay-per-use, on-device models, or self-hosted models; the bake-off harness scores any of them on the same recordings, and kept audio plus saved transcripts seed a fine-tuning dataset. |
| Storage | Local SQLite; API keys in macOS Keychain | No backend needed for the personal version. |
| Backend | None in M1–M4; thin token-issuing proxy in M5 | Personal use first; product onboarding later without rewriting the client. |

Items marked **(verify in M0)** depend on current provider capabilities and pricing and must be confirmed before being built on.

## 2. Architecture

```
┌────────────────────────── Electron app ───────────────────────────┐
│                                                                    │
│  Renderer (React)                    Main process (Node/TS)        │
│  ┌──────────────────┐   IPC events   ┌──────────────────────────┐  │
│  │ Full window      │◄──────────────►│ SessionController        │  │
│  │ Compact overlay  │                │  ├─ AudioHelperClient    │  │
│  │ Onboarding       │                │  ├─ SttProvider          │──┼──► STT cloud (WebSocket)
│  │ History / notes  │                │  ├─ TranscriptAssembler  │  │
│  └──────────────────┘                │  ├─ Translator           │──┼──► Claude API (Haiku)
│                                      │  ├─ Summarizer           │──┼──► Claude API (Sonnet)
│                                      │  ├─ Assistant (explain/  │  │
│                                      │  │   ask / catch-up)     │  │
│                                      │  └─ Store (SQLite)       │  │
│                                      └────────────▲─────────────┘  │
└───────────────────────────────────────────────────┼────────────────┘
                                                    │ PCM frames over stdio / local socket
                                      ┌─────────────┴─────────────┐
                                      │ audio-helper (Swift)      │
                                      │  mic ─────────► channel 0 │
                                      │  system audio ► channel 1 │
                                      │  echo cancellation        │
                                      └───────────────────────────┘
```

All network calls are made from the main process, never the renderer, so keys stay out of the UI layer and the transport can later be swapped for a backend proxy in one place.

## 3. Components

### 3.1 audio-helper (Swift)

- **Microphone:** `AVAudioEngine` input.
- **System audio:** Core Audio process taps (macOS 14.2+). **Confirmed in M0** ([findings](m0/audio-capture-findings.md)): the tap asks only for "System Audio Recording", not screen recording. ScreenCaptureKit is the untested fallback for older systems. Still to verify with real meeting apps (Zoom, Meet in Chrome, Teams) and Bluetooth headsets.
- **Permissions are attributed to the app that launches the helper.** The Electron app's `Info.plist` must declare both `NSMicrophoneUsageDescription` and `NSAudioCaptureUsageDescription`; without the second, macOS refuses system-audio capture silently and the channel is all zeros.
- **Stream protocol v1** is defined in [native/audio-helper/README.md](../native/audio-helper/README.md): 12-byte header, channel 0 mic, channel 1 system audio, channel 255 JSON events, gap-free 20 ms frames on one shared timeline.
- **Output:** 16 kHz mono 16-bit PCM per channel, 20 ms frames, written to the parent process with a tiny framed header (channel id, timestamp).
- **Echo cancellation:** in Hybrid mode the laptop speaker's output is picked up by the mic. Use Apple's voice-processing I/O unit on the mic path with system audio as reference. If residual echo still produces duplicate text, the TranscriptAssembler de-duplicates (section 3.3).
- **Scenario mapping:** Online → both channels; In room → mic only; Hybrid → both with echo cancellation on.
- Reports device changes (headphones plugged in, AirPods connected) and recovers without ending the session.

### 3.2 SttProvider

```ts
interface SttProvider {
  // 'en' in P0. Later: any single language code, or 'auto' for per-segment detection.
  start(opts: { channels: 1 | 2; language: LangCode | 'auto'; keyterms: string[] }): Promise<void>;
  pushAudio(channel: number, pcm: Buffer): void;
  on(event: 'partial' | 'final', cb: (seg: SttSegment) => void): void;
  stop(): Promise<void>;
}

type SttSegment = {
  channel: number;          // 0 = mic, 1 = system
  speaker: string | null;   // provider's speaker id within the channel
  language: LangCode;       // language this segment was spoken in; always set
  text: string;
  words: { text: string; start: number; end: number; speaker?: string }[];
  isFinal: boolean;
  startMs: number; endMs: number;
};
```

Requirements for the provider: streaming over WebSocket, partial results, word timestamps, **live speaker separation**, custom vocabulary / key terms, multichannel input, good accuracy on accented English.

Candidates for the M0 bake-off **(verify in M0: streaming diarization quality, delay, price)**: Deepgram, Speechmatics, AssemblyAI, Soniox. Test set: 3 recordings of your real meetings (online, in-room, hybrid), scored on gist accuracy, name/jargon accuracy, speaker-label stability, and delay.

Speaker identity rule: `speakerKey = channel + ":" + providerSpeakerId`. Channel 0 with a single voice is labelled "Me". Renames are stored per meeting as `speakerKey → displayName`.

### 3.3 TranscriptAssembler

Turns raw STT segments into stable UI units.

- Maintains one **in-progress utterance** per channel (replaced by each partial) and an append-only list of **final utterances**.
- Splits finals into sentences; starts a new **turn** when the speaker changes, after a pause of ~2 s, or when the spoken language changes (so a turn always has exactly one `sourceLang`).
- Hybrid de-duplication: if a mic-channel final overlaps in time with a system-channel final and text similarity is high, drop the mic copy.
- Emits `utterance.partial`, `utterance.final`, `turn.started` events to the renderer and to downstream stages.
- Guarantee: once emitted as final, text never changes. This is what keeps the screen calm.

### 3.4 Translator

Translation is **per turn and on demand**: nothing is translated until the user asks for a turn in their preferred language. A turn displays one language at a time.

```ts
interface Translator {
  // Streams the translation of the given sentences of one turn.
  translate(req: {
    turnId: string;
    utteranceIds: string[];
    sourceLang: LangCode;     // from the turn, never assumed
    targetLang: LangCode;     // user's preferred language
  }): AsyncIterable<{ utteranceId: string; delta: string }>;
}
```

- **Per-turn view state:** `displayLang: 'source' | 'preferred'`, held in the renderer and persisted per turn. The translate button toggles it. The button is rendered only when `turn.sourceLang !== preferredLang`.
- **On click (finished turn):** one request for all of the turn's sentences not yet translated, with the previous ~6 sentences as context and the glossary. The response streams into the turn in place of the original. Results are cached per sentence in the store, so switching back and forth afterwards is instant.
- **On click (turn still being spoken):** translate the finalized sentences so far, and mark the turn as "following"; each new final sentence in that turn is translated automatically and appended. The grey in-progress line stays in the source language until it finalizes.
- **Hotkey:** applies the same toggle to the most recent turn.
- **Saved transcript:** "translate all" runs the same call over every untranslated turn in batches.
- The system prompt is parameterized by `(sourceLang, targetLang)` and otherwise constant, so prompt caching applies per language pair.
- **Decision (2026-11-26): translate on click first, then judge the latency in real use.** The app logs, for every click, time to first translated text and time to complete, with turn length. At the end of M2 these numbers plus your own impression in real meetings decide whether on-click is good enough (target: first text under 1 s).
- Fallback if it is not: pre-translate finished turns in the background so the first click is also instant. This is a change inside the Translator only (same cache, same UI), at the cost of tokens for turns never opened.

### 3.5 Summarizer (rolling key points)

- Runs every 60–90 s, or sooner after ~250 new words.
- Incremental: input is the **previous key-points state (JSON)** + only the new transcript since the last run; output is the updated state. Cost and delay stay flat however long the meeting runs.
- State shape:

```json
{
  "speakers": { "ch1:2": { "points": [{ "id": "p7", "text": "...", "sourceUtteranceIds": ["u41"] }] } },
  "decisions": [ { "id": "d1", "text": "...", "sourceUtteranceIds": [] } ],
  "actionItems": [ { "id": "a1", "owner": "ch1:2", "text": "...", "due": null } ]
}
```

- The UI diffs by id so existing bullets do not jump around; only new or changed bullets animate.
- Output language is the user's preferred language, whatever languages were spoken; the transcript is passed with each turn's `sourceLang` so mixed-language meetings need no change here. Switching the panel to the meeting's language is a second, lazily generated rendering of the same state.

### 3.6 Assistant (on demand)

| Action | Input | Model |
|---|---|---|
| Catch me up | Last ~2 min of transcript + current key-points state | Sonnet, streamed |
| Explain | Selected text + ±10 sentences of context + glossary | Haiku, streamed |
| Ask | Question + key-points state + full transcript (or last N tokens for very long meetings) | Sonnet, streamed, returns cited utterance ids |
| Final notes | Full transcript + final key-points state + bookmarks | Sonnet |

### 3.7 Store

SQLite in the app's user-data directory.

```
meetings     (id, title, scenario, started_at, ended_at,
              source_lang,      -- 'en' in P0; later any code or 'auto'
              preferred_lang)   -- user's preferred language at the time
speakers     (meeting_id, speaker_key, display_name)
turns        (id, meeting_id, speaker_key, source_lang, start_ms, end_ms, display_lang)
utterances   (id, turn_id, start_ms, end_ms, text)
translations (utterance_id, lang, text)   -- one row per language requested; primary key (utterance_id, lang)
keypoints  (meeting_id, state_json, updated_at)
notes      (meeting_id, lang, markdown)
bookmarks  (meeting_id, at_ms, label)
glossary   (id, term, note)            -- global, reused across meetings
```

Translations live in their own table keyed by language rather than in a column, so changing the preferred language, or a meeting with several source languages, needs no schema change. Full-text search index over `utterances.text` and `translations.text`. Utterances are written as they finalize, so a crash loses at most the in-progress line.

**Raw audio (debug setting, off by default).** When `keepRawAudio` is on, the main process also writes the PCM frames it receives to `audio/<meeting_id>/ch0.wav` and `ch1.wav` in the user-data directory, and records the paths on the meeting row. These files are the same format replay mode consumes, so a kept recording can be re-run through the pipeline to reproduce a problem. Deleting a meeting deletes its audio. Nothing is uploaded beyond the normal STT stream.

### 3.8 UI

- **Full window** and **compact overlay** are two Electron windows subscribed to the same event stream; the overlay is frameless, always-on-top, click-through outside its controls, and excluded from screen sharing so others do not see it when you share your screen **(verify in M0: content-protection flag behaviour with Zoom/Meet sharing)**.
- Caption list is virtualized; auto-scroll pauses when the user scrolls up.
- Each turn header carries the translate button (label = the language it will switch to). A turn renders either its source text or its translation, never both; toggling must not change the scroll position of the turns above it.
- Global hotkeys: start/stop, translate latest turn, Catch me up, bookmark, show/hide overlay.
- Menu bar icon shows listening state.

## 4. Latency budget

| Stage | Budget |
|---|---|
| Capture + framing | 40 ms |
| Network + STT partial | 300 ms |
| STT finalization after end of sentence | ~1 s |
| Translation first token after button click | under 1 s |
| Translation of a typical turn complete | 2–3 s (streamed) |
| Toggle on an already-translated turn | instant (cached) |

## 5. Failure handling

- **STT socket drops:** reconnect with backoff; buffer up to 30 s of audio and replay; show a small "reconnecting" badge rather than a blocking dialog.
- **LLM error or slow response:** captions are never blocked by translation or summaries; the affected line shows a retry affordance.
- **Permission missing or revoked:** deep-link to the right System Settings pane with a one-line explanation.
- **No audio detected for 10 s after start:** prompt to check the scenario and input device.

## 6. Security and privacy

- Personal build: API keys stored in Keychain, used only in the main process.
- Renderer runs with context isolation and no Node access; all capabilities go through a narrow, typed IPC surface.
- Choose STT and LLM settings that disable provider-side retention/training where offered **(verify per provider in M0)**.
- No telemetry in the personal build.

## 7. Cost (rough, for planning only)

Order of magnitude per meeting hour: streaming speech-to-text is the largest part, typically a few tens of US cents; translation and summaries add a similar or smaller amount. Real numbers come out of the M0 bake-off using actual token and audio-minute counts.

## 8. Path to product (M5)

The client is written so these are additive:

- **Backend proxy:** issues short-lived STT tokens and proxies LLM calls, so users sign in instead of pasting keys. `SttProvider` and the LLM client take a "credentials source" that is Keychain today and the backend later.
- **Accounts and billing:** usage metered per audio minute.
- **Distribution:** Developer ID signing, notarization, auto-update.
- **Windows (confirmed requirement for the product):** add a WASAPI loopback implementation of `audio-helper` speaking the same framed-PCM protocol; everything above it is unchanged. To keep this cheap, M1–M4 code must not use Mac-only APIs outside `native/audio-helper` except behind a small platform module (Keychain → Windows Credential Manager, permission deep-links, overlay screen-share exclusion).
- **More languages:** see section 8.1.

### 8.1 Language extensibility

P0 fixes the source language to English, but no component may assume it. The rules:

| Rule | Where it is enforced |
|---|---|
| Language codes are a shared `LangCode` type (BCP-47, e.g. `en`, `zh-Hans`); the literal `'en'` appears only as the default value of the meeting's source-language setting | `src/shared` |
| Every STT segment and every turn carries the language it was spoken in | `SttSegment.language`, `turns.source_lang` |
| A turn has exactly one source language; a language change starts a new turn | TranscriptAssembler |
| Translation always takes an explicit `(sourceLang, targetLang)` pair | Translator |
| The translate button is shown when `turn.sourceLang !== preferredLang`, not "when the text is English" | Caption UI |
| Translations are stored per `(utterance, lang)` | Store |
| Summaries, catch-up, ask and notes are produced in the preferred language from a transcript annotated with per-turn languages | Summarizer, Assistant |
| Provider capabilities are declared, not assumed: `supportedLanguages`, `supportsAutoDetect` | SttProvider |

Rollout: (1) P0 — `language: 'en'`; (2) meeting-level choice — a dropdown at start passes another code to `SttProvider.start`, nothing else changes; (3) mixed-language meetings — `language: 'auto'`, the provider tags each segment, and the rest of the pipeline already works per turn. The M0 bake-off records each candidate's language list and auto-detect support so the P0 provider choice does not block steps 2 and 3.

## 9. Repository layout

```
note-taker/
  docs/                    PRD.md, TECH_DESIGN.md
  apps/desktop/
    src/main/              SessionController, providers, pipeline, store, ipc
    src/renderer/          React UI: captions, overlay, key points, onboarding, history
    src/shared/            event and type definitions shared by main and renderer
  native/audio-helper/     Swift package
  fixtures/audio/          test recordings (git-ignored)
  scripts/                 bake-off and replay tools
```

`src/shared` holds the `LangCode` type and the event contract (`turn.started` with `sourceLang`, `utterance.partial`, `utterance.final`, `translation.requested`, `translation.delta`, `keypoints.updated`, …). It is written first so workstreams can build against it independently. A **replay mode** feeds a recorded audio file or a saved event log through the pipeline, so UI and LLM features can be developed and tested without a live meeting.

## 10. Implementation plan and workload split

| Phase | Workstream | Scope | Depends on |
|---|---|---|---|
| M0 | A. Audio spike | Swift helper capturing mic + system audio to WAV on your Mac; confirm permissions and the three scenarios | — |
| M0 | B. STT bake-off | Script that streams fixture audio to each candidate and reports accuracy, speaker stability, delay, cost | fixture recordings (A or existing recordings) |
| M1 | C. App skeleton + contract | Electron/React/TS scaffold, shared event types, IPC, SQLite store, replay mode | — |
| M1 | D. Live pipeline | AudioHelperClient, chosen SttProvider, TranscriptAssembler, session lifecycle | A, B, C |
| M1 | E. Caption UI | Full-window captions, speaker rename, auto-scroll, start/stop, settings for keys | C (uses replay mode) |
| M2 | F. Translation | Translator, per-turn translate button and in-place toggle, "following" for live turns, translation cache | D, E |
| M2 | G. Overlay + hotkeys | Compact overlay window, global hotkeys, menu bar icon | E |
| M3 | H. Understanding | Summarizer, key-points panel, Catch me up, Explain, Ask | D, E |
| M3 | I. After the meeting | Final notes, history list, search, Markdown export | C, H |
| M4 | J. Onboarding + polish | First-run flow, sound check, glossary, hybrid echo handling, error states | all above |

Parallelism: A and B run together in M0. After C lands, D and E run in parallel (E against replay mode); then F, G and H can run in parallel because they touch separate modules.

Each workstream is sized to be handed to its own implementation session with this document and the shared event contract as its brief.

## 11. Risks

| Risk | Mitigation |
|---|---|
| Live speaker separation is unstable (labels swap mid-meeting) | Bake-off scores this explicitly; channel split already gives a reliable Me/Others; renaming is cheap; fall back to re-labelling at end of meeting for the saved transcript. |
| Hybrid-room echo produces duplicated lines | Voice-processing echo cancellation plus assembler de-duplication; advise headphones as a simple alternative. |
| System-audio permission flow confuses new users | Onboarding with sound check; verify the least intrusive API in M0. |
| First click on a turn feels slow | Streamed response from a Haiku-class model; cached afterwards; optional background pre-translation if needed. |
| Chosen STT provider is weak outside English | Bake-off records language coverage and auto-detect support; provider interface allows a different provider per source language. |
| Company policy forbids third-party transcription | Assumed OK for single-user use, revisit before M5; the provider interface allows swapping to an approved vendor or a local model later. |
