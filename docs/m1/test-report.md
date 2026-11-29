# M1 end-to-end test report

Tested 2026-11-29 on the merged `main` at `6604ede` (M1-C skeleton + M1-D live pipeline + M1-E caption UI), by a session that built none of it.

**Result.** The M1 core works end to end with the mock speech provider: Start in Online, In room and Hybrid captures real audio through the helper, captions appear with speaker labels, Stop saves the meeting, and the replay path meets the PRD's stability rule in every shipped fixture. No crash, hang or data corruption was found, including on helper kill, app quit and hard kill mid-session. **The real Deepgram service was not exercised** (no key), so caption quality, latency and diarization are unverified.

17 defects: **2 high, 5 medium, 10 low.** The two high ones both break the PRD's "persistent listening indicator" requirement: a long meeting title pushes the indicator off-screen (D-01), and closing the window leaves capture running with nothing on screen (D-02).

## 1. Environment

| | |
|---|---|
| Machine | MacBook Pro (Apple silicon), macOS 26.7.3 (25G342), built-in microphone and speakers |
| Toolchain | Node 26.10.0, npm 11.19.1, Swift 6.3.3, Electron 45.5.0 |
| Code | branch `claude/m1-test-report-c82ede`, based on `main` `6604ede`; no application source changed |
| App data | throwaway directory via `NOTE_TAKER_USER_DATA` (the real "Note Taker Dev" data was not touched) |
| Speech provider | `mock` for live sessions; the Deepgram adapter only against a fake server on `127.0.0.1` |
| Permissions | Microphone and System Audio Recording were already granted to the dev Electron app; no macOS prompt appeared at any point |

## 2. What was tested and how

**How the app was driven.** The real app was launched (`npm run dev` for replay, `npm run dev:app` for live audio) with `--remote-debugging-port`, and the window was driven over the DevTools protocol: real key and mouse events for typing, Enter, Tab, Escape, Cmd+, and wheel scrolling; DOM clicks for buttons. Developer-menu items, window close / resize, light / dark and quit were triggered through the main-process inspector (the menu item's own `click`, `BrowserWindow.close()`, `nativeTheme.themeSource`, `app.quit()`). Persisted data was read back through the app's own commands and directly from `note-taker.sqlite`, `settings.json`, `secrets.json` and the audio directory. Audio for live sessions was the Mac's `say` voice played through the speakers.

**Stability monitor.** An in-page script recorded, on every animation frame, the text and the position (in the list's own coordinates) of every finalized sentence, and flagged any change.

| Area | What was done | Result |
|---|---|---|
| Setup | `npm install`, `npm run build:helper`, `npm test` (272 pass), `npm run typecheck` (clean) | Pass, with notes (D-07, D-17) |
| Replay, shipped fixtures | `english-3-speakers` at 1x and 4x, `mixed-language` at 1x, `pipeline-mock` at 2x; via launch flag and via the Developer menu | Pass. 0 text changes and 0 position changes of finalized sentences across all runs. Store matches the logs exactly (16 turns / 29 sentences; 6 / 7; 9 / 12). |
| Replay, edge-case log (hand-made) | Two in-progress lines at once, an earlier turn that keeps growing, HTML in text and title, 360-character unbroken token, final with no partial, cleared partial, turn with no text, Arabic and Japanese turns, events for a turn that was never started | Two in-progress lines render correctly. Markup shown as text, long tokens wrap, empty turns hidden, orphan events ignored without a crash. **Finalized text moved** (D-03). |
| Captions UI | In-progress line distinct (grey); Chinese turns; scroll up pauses, "Jump to live" and End resume; rename mid-replay applies to all turns of the speaker, to later turns, and survives reload; reload mid-session (replay and live); Stop mid-replay; second and third session after the first | Pass |
| Live, mock provider | Start in Online, In room, Hybrid with `say` audio; states; indicator; title; Stop; saved meeting | Pass. Helper ran in the right mode each time (`echoCancellation: true` in Hybrid), system audio and mic both carried signal, meeting saved with end time. |
| Raw audio | Setting on: Online, In room, Hybrid. Setting off: Online, In room | Pass. On: `ch0.wav` (+ `ch1.wav` except In room), valid 16 kHz mono 16-bit, lengths match the session, non-silent (ch1 peak -2 to -6 dBFS). "Keeping audio" badge shown. Off: no audio directory at all. |
| Error paths | Deepgram with no key; helper killed (SIGKILL) mid-session; app quit mid-session; app hard-killed mid-session; double Start; delete the meeting in session | All handled: clear banner with "Open Settings" / "Try again"; `audio-failed` banner and transcript kept; meeting closed with end time and valid WAVs after quit; after hard kill no orphan helper, WAVs still valid, meeting closed on next launch; second Start rejected; in-session delete disabled and rejected. Side effects: D-05, D-08. |
| Provider key | Stored `test-key-not-real` for Anthropic and for Deepgram in the Settings screen, then removed both | Pass. Never shown back (field cleared, `settings.get` reports only `isSet`), not in `settings.json`, not in any log, not in the page; `secrets.json` holds ciphertext only, mode 0600, and is `{}` after removal. No Keychain prompt (the "Note Taker Safe Storage" item already existed from 2026-11-26). |
| Deepgram adapter against a local fake | With `NOTE_TAKER_STT_URL=ws://127.0.0.1:8765`: captions, connection dropped for 16 s, then HTTP 401 | Pass. Key sent as a header, not in the URL. "Reconnecting…" badge shown, reconnect after 5 attempts with 18 s of audio replayed, captions resumed. 401 mid-session and at start give the `stt-auth` banner. |
| Past meetings | List, open read-only, rename inside a saved transcript, empty meeting, delete with Cancel and with confirm | Pass. Delete removes rows and the audio directory; SQLite `integrity_check` and `foreign_key_check` clean. |
| Settings | Every control; persistence across three restarts; invalid values through the command | Pass (invalid provider, language, key name, empty key, wrong type all rejected) |
| Appearance and access | Light and dark; 480 x 360 minimum window; Tab order, focus rings, keyboard rename, keyboard Start / Stop | Light and dark fine apart from D-09. Small window: D-01. Keyboard: every main control reachable and operable; D-10, D-16. |

Automated check kept from this work: `npm run test:e2e` ([apps/desktop/test/e2e/run.mjs](../../apps/desktop/test/e2e/run.mjs)). It builds, launches the real app with a throwaway data directory, and asserts on the UI, the store and the files on disk for replay, live (mock provider fed by a generated WAV), raw audio on / off, the missing-key error and settings. It needs no microphone, permission, key or network. Two of its checks are tagged with D-01 and D-05 and report `KNOWN` until those are fixed. Current output: 7 passed, 0 failed, 2 known.

Screenshots and the test tools (edge-case log, fake speech server, DevTools driver) are outside the repo, in the sessions' shared notes folder under `m1-test-evidence/`. File names below refer to that folder.

## 3. Defects

Severity: **High** = breaks an M1 requirement in normal use. **Medium** = wrong or confusing in a situation a user or developer will meet. **Low** = cosmetic, rare, or polish.

### High

#### D-01 A long meeting title widens the whole page: listening indicator and Settings go off-screen, captions are clipped

- **Steps:** Type a long title (the field allows 120 characters), press Start. Or: play a sample replay and narrow the window below about 560 px (the minimum is 480).
- **Expected:** The title is cut with an ellipsis; everything else stays inside the window.
- **Actual:** The page becomes as wide as the title. At the default 980 px window with a 120-character title the page is 1077 px wide: the Settings tab and the "Listening" indicator are outside the window, and the caption column shifts right. At 480 px, caption lines are cut off mid-sentence. There is no scrollbar (`body` hides overflow), so the hidden parts cannot be reached.
- **Why it matters:** PRD section 7 requires a persistent listening indicator, and captions must be readable. A descriptive title is ordinary use.
- **Suspected cause:** `.app` in `src/renderer/src/styles.css` is a grid with no column definition, so its one column sizes to the widest content (the `nowrap` title). `grid-template-columns: minmax(0, 1fr)` would let `.top-title`'s existing ellipsis work.
- **Evidence:** `29-long-title-980.png`, `27-small-480x360-idle.png`, `28-small-480x360-listening.png`; e2e check tagged D-01 ("page is 1082px wide in a 980px window").

#### D-02 Closing the window during a session leaves audio capture running with nothing on screen

- **Steps:** Start a session. Close the window (red button / Cmd+W).
- **Expected:** Either the session stops, or the user is asked, or something visible keeps saying the app is listening.
- **Actual:** The app keeps running with zero windows; the audio helper keeps capturing and audio keeps going to the speech provider. There is no menu-bar item, no Dock badge, no notification. Clicking the Dock icon opens a new window that correctly shows "Listening" and catches up.
- **Why it matters:** PRD section 7: "The app shows a persistent 'listening' indicator". With a cloud provider this streams a meeting to a third party with no visible sign.
- **Suspected component:** `src/main/index.ts` (`window-all-closed` does nothing on macOS; no handling of a running session) and `src/main/windows.ts`.
- **Evidence:** After `close()`: `windows: 0`, `audio-helper stream --mode room` still running, session `listening`; after `activate`: "Listening 0:07".

### Medium

#### D-03 Finalized text moves when an earlier turn is still being spoken

- **Steps:** Replay a log where speaker A starts, speaker B says a short sentence that finalizes, and A keeps talking (the hand-made `edge.jsonl`, at 0.25x). In a real Online meeting this is "the other person talks at length, I say 'right' into my mic".
- **Expected:** PRD section 5: "finalized text never rewrites itself; only the current in-progress line changes".
- **Actual:** B's finalized sentence sits below A's turn and is pushed down each time A's text wraps to a new line: recorded at 122 px, then 206 px, then 290 px. New text also keeps appearing above the newest row rather than at the bottom.
- **Suspected component:** A product decision more than a bug: `LiveTranscriptAssembler` allows one in-progress turn per channel and `CaptionList` lays turns out in start order. Options include starting a new turn for A after B's interjection.
- **Note:** None of the three shipped fixtures ever has two in-progress lines at once (in `english-3-speakers` the interruption goes straight to a final), so the builders' "0 position changes" result did not cover this case. The README's description of that fixture overstates it.
- **Evidence:** `11-edge-concurrent.png`, `12-edge-growth.png`; monitor output `moves: [{from:[122,134], to:[206,134]}, {from:[206,134], to:[290,134]}]`.

#### D-04 The speech provider cannot be chosen in the app, and Settings shows the wrong key field once it is changed

- **Steps:** Open Settings. Look for a way to select the speech provider. Then set `sttProvider` to `mock` (only possible through the settings command, `settings.json` or `NOTE_TAKER_STT_PROVIDER`) and open Settings again.
- **Expected:** A provider choice in Settings (at least in dev builds); no key field for a provider that needs no key.
- **Actual:** No control exists. With `mock` selected, Settings shows "Mock (speech-to-text) · No key · Save", and the Deepgram key field is gone, so there is no way back to Deepgram from the UI either.
- **Suspected component:** `src/renderer/src/components/SettingsView.tsx` (no `sttProvider` control) and `src/renderer/src/lib/providerKeys.ts` (derives the key field from the setting; does not know which providers need a key). Contract gap 2 in the M1-E hand-over describes the cause.
- **Evidence:** `31-light-settings.png`.

#### D-05 Every failed Start leaves an empty meeting in the list

- **Steps:** With no API key stored, press Start; press "Try again" twice. Open Meetings.
- **Expected:** Nothing is saved for a session that never started.
- **Actual:** Three entries "Meeting 2026-11-29 14:35 · 0 s". A first-time user without a key, or with a missing permission, collects one per attempt.
- **Suspected component:** `SessionController.startLive` in `src/main/session/sessionController.ts` creates the meeting row before the pipeline has started and does not remove it when start fails.
- **Evidence:** `20-meetings.png`; e2e check tagged D-05.

#### D-06 In "In room" and "Hybrid" nobody is labelled "Me"

- **Steps:** Start In room or Hybrid and speak.
- **Expected:** PRD 6.3: "'Me' for your mic."
- **Actual:** All speakers are "Speaker N", including the user. Saved speakers for a Hybrid session: `ch1:0`, `ch0:0`, neither marked as self. Only Online labels the microphone "Me".
- **Suspected component:** `LiveTranscriptAssembler` (`src/main/pipeline/assembler.ts`); the M1-D hand-over lists this as intended. In a room the mic hears several people, so this needs a decision (for example let the user mark one speaker as "Me" through rename), not only a code fix.
- **Evidence:** `16-live-room.png`, `17-after-hybrid.png`.

#### D-07 The desktop README no longer describes how to run a live session

- **Steps:** Follow `apps/desktop/README.md` as a new developer to caption a meeting.
- **Expected:** The steps that actually work: `npm run build:helper`, `npm run dev:app` (not `npm run dev`) for system audio, the `sttProvider` setting and the mock provider, the `NOTE_TAKER_*` overrides.
- **Actual:** The README still says `createPipelineFactory` "returns `null` today" and that Start ends in `pipeline-unavailable`. It does not mention `build:helper`, `dev:app`, `sttProvider`, the mock provider or the log file. Those exist only in script comments and in hand-over notes outside the repo. It also says `npm install` downloads the Electron binary through an install script; after a clean `npm install` here `node_modules/electron/dist` did not exist (Electron 45 ships no install script; `npm run dev:app` then stops with a hint to run `node node_modules/electron/install.js`).
- **Component:** `apps/desktop/README.md`. The "Verified and not verified" list there also predates the merge.

### Low

| ID | Defect | Steps and evidence | Suspected place |
|---|---|---|---|
| D-08 | A hard-killed session with no finalized sentence is saved as "0 s" | Kill the app 8 s into a session before the first sentence finalizes; relaunch. Meeting shows "0 s", "Nothing was captioned". The in-progress line is lost (expected), but the duration is wrong. | `Store.closeDanglingMeetings` uses only the last utterance's end |
| D-09 | In-progress line has low contrast in light appearance | Measured `rgb(143,142,137)` on white, about 3.3:1 (dark appearance: about 4.9:1). This is the text a non-native reader follows live. | `styles.css`, partial colour |
| D-10 | Escape does not leave Settings while a field has focus | Save or remove a key (focus stays in the field), press Escape: nothing happens. `26-small-480x360-live.png` was taken in that state. | `App.tsx` key handler (`isTypingTarget`) |
| D-11 | Destructive actions are too easy | The delete confirmation puts focus on "Delete" (Enter confirms at once); removing an API key has no confirmation. `22-delete-confirm.png` | `MeetingsView.tsx`, `SettingsView.tsx` |
| D-12 | Developer text leaks into user messages | The `audio-failed` banner prints the helper's whole log (`19-helper-killed.png`). Rejected commands carry the prefix "Error invoking remote method 'nt:cmd:settings.set': Error: …", which `SettingsView` and `MeetingsView` show as is. | `helperAudioSource.ts` (detail text), renderer error display |
| D-13 | No "Settings…" menu item and no View menu | Cmd+, works only through a key listener in the page; the app menu has no Settings entry and no zoom commands to enlarge caption text. | `src/main/devMenu.ts` |
| D-14 | The meeting list does not say what kind of meeting each entry is | Replays, live sessions, the scenario, and whether audio was kept all look the same. `20-meetings.png` | `MeetingsView.tsx` |
| D-15 | Right-to-left text is laid out left-to-right | An Arabic turn is left-aligned with the full stop on the wrong side (`10-edge-end.png`). Outside the P0 language scope. | `TurnRow.tsx` (`dir="auto"`) |
| D-16 | After Stop, keyboard focus is lost | Focus falls to the page body instead of the Start button. | `SessionBar.tsx` |
| D-17 | `npm install` reports unreviewed items | 6 moderate advisories (minimatch, through electron-builder) and 2 install scripts not covered by `allowScripts` (`electron-winstaller`, `fsevents`). | `package.json` |

Observations that are not defects but worth knowing: an event for a turn that was never started is skipped with a logged `FOREIGN KEY constraint failed` stack (robust, noisy); an in-progress line that is open when a replay log ends is dropped and not saved (live sessions flush it); settings changed outside a window are not broadcast, so an open Settings view goes stale (will matter with the M2 overlay window).

## 4. Gaps against M1 scope

M1: "Start a session in any online or in-person meeting and read live captions with speaker labels; transcript saved."

| Scope item | State |
|---|---|
| Start a session, online or in person | Works in all three scenarios with the mock provider. With the default provider the user must first paste a Deepgram key in Settings; the error on a missing key says so and links there. |
| Live captions | UI and pipeline work. **Real captions from real speech are unproven** (section 5). |
| Speaker labels, rename | Work. "Me" only in Online (D-06). |
| Transcript saved | Works, including after quit and crash. Delete removes everything in one action. |
| Persistent listening indicator (PRD 7) | Present, including "Keeping audio" and "Reconnecting…", but defeated by D-01 and D-02. |
| Reminder about telling participants (PRD 7) | Shown only on the empty Live view; gone once the first caption appears. |
| No sign of a silent input | A session with a muted or wrong microphone shows "Listening" and no captions, with no level meter or hint. The helper already logs levels every 5 s. |
| First-run permission flow | No in-app way to open the macOS privacy panes (contract gap 1 in the M1-E hand-over); the error banners list the steps as text. Guided onboarding is M4, but M1 users will hit the permission errors. |

## 5. What could not be tested, and why

| Not tested | Why |
|---|---|
| **The real Deepgram service**: recognition quality, accents, diarization, caption delay against the PRD targets (0.5 s / 1.5 s), per-word language, real reconnect behaviour, cost | No API key is stored, and the brief forbids real credentials and sending audio to an external service. The adapter was run only against a local fake that imitates the message shapes from Deepgram's documentation; the adapter's own header says it has never run against the live service. |
| Missing-permission flows (`mic-permission`, `system-audio-permission`) and their banners in the real app | Both permissions were already granted. Revoking them, or starting capture from a shell-launched `npm run dev`, could raise a macOS prompt, which the brief says not to trigger or approve. The banner copy was read in code only. |
| Live capture started from `npm run dev` | Same reason. All live tests used `npm run dev:app`. |
| Echo and duplicate captions with real speech (Hybrid de-dup; Online without headphones, where the mic also hears the speakers) | The mock provider's captions do not depend on the audio content. |
| Device changes mid-session (unplugging headphones, switching input) | Not possible without physical access. |
| 2-hour stability and performance | Sessions here were under 2 minutes. |
| `stt-failed` after 120 s without a connection | The outage test lasted 16 s. |
| Developer > "Replay Log File…" dialog; real menu clicks and accelerators (Cmd+Shift+1…4, Cmd+.) | Native menus and dialogs cannot be driven over DevTools; the menu items' click handlers were invoked directly instead. Custom logs were played with `NOTE_TAKER_REPLAY`. |
| First-ever Keychain use | The "Note Taker Safe Storage" item already existed, so whether a fresh machine shows a Keychain prompt is unknown. |
| Packaged `.app`, signing, the helper inside a bundle | Out of M1 scope and unsigned. |
| VoiceOver; Windows | Not run. |
| Transcript search | The FTS index exists and stays consistent on delete, but no command or UI uses it yet. |

## 6. Triage (master session, 2026-11-29)

| Defect | Decision | Owner |
|---|---|---|
| D-01, D-04, D-09, D-10, D-11, D-12 (renderer part), D-13, D-14, D-15, D-16, participant reminder, in-app link to privacy panes | Fix now | caption UI session |
| D-02 | Fix now: closing the window during a session asks first; confirming stops the session, cancelling keeps the window | pipeline session |
| D-03 | Fix now: new text only ever appears at the bottom; a speaker who continues after someone else's sentence continues in a new turn | pipeline session |
| D-05, D-07, D-08, D-12 (helper detail), D-17 | Fix now | pipeline session |
| D-06 ("Me" in In room / Hybrid) | Deferred to M4: needs a "this is me" action on a speaker label | backlog |
| No sign of a silent input | Deferred to M4 (input level hint during onboarding and in session) | backlog |
| Real Deepgram path | Blocked on an API key from the user | user |
