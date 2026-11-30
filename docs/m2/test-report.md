# M2 end-to-end test report

Tested 2026-11-29 on the merged `main` at `cc1b59f` ("Merge M2-F real-model results"), by a session that built none of it.

**Result.** M2 works end to end. Per-turn translation behaves as PRD 6.3 describes, with the real Claude subscription backend answering in under 1 s on every click measured. The overlay, the menu-bar item and the hotkey handlers do what the hand-overs say. All 15 M1 defects triaged "fix now" stay fixed and no regression was found. No crash, hang or data loss, including on quit mid-translation and a killed Claude helper.

12 defects: **0 high, 3 medium, 9 low.** The three medium ones: global hotkeys stay switched off after the window is closed while a shortcut is being recorded (M2-D-01); a Start that fails with only the overlay on screen gives no reason (M2-D-02); in a turn being followed, each sentence appears finalized in English and is then rewritten into Chinese (M2-D-03).

**Not proven:** that screen sharing really leaves the overlay out, that a real key press reaches the hotkeys, and the overlay over a full-screen app. Each needs a person at the Mac for about a minute (section 6).

## 1. Environment

| | |
|---|---|
| Machine | MacBook Pro (Apple silicon), one built-in display 1728 x 1117, macOS 26.7.3 |
| Toolchain | Node 26.10.0, npm 11.19.1, Swift 6.3.3, Electron 45.5.0 |
| Code | branch `claude/m1-test-report-c82ede` with `main` `cc1b59f` merged in; no application source changed |
| Setup | `npm install`, `npm run install:electron`, `npm run build:helper`: clean. `npm test` 596 pass, `npm run typecheck` clean, `npm run test:e2e` 25 pass before my additions |
| App data | throwaway directories via `NOTE_TAKER_USER_DATA` |
| Speech | `mock` provider only. The four cloud providers were not contacted. |
| Claude | Subscription backend (`claude-haiku-5-5`) for about 25 real requests; the fake backend (`NOTE_TAKER_LLM_BACKEND=fake`) for everything else. The user was not signed out. No API key was entered. |
| Permissions | No macOS prompt appeared. Screen Recording is not granted to the app (`getMediaAccessStatus('screen')` = denied) or to my tools, and I did not trigger it. |

## 2. What was tested and how

**How the app was driven.** `npm run dev:app` with `--remote-debugging-port` and `--inspect`. Both windows were driven over the DevTools protocol (real key events for typing, Enter, Escape, shortcut recording; DOM clicks for buttons). Window close, resize, move, quit, the Developer menu and appearance went through the main-process inspector. Tray actions and hotkey presses went through the test hook (`NOTE_TAKER_TEST_HOOKS=1`, `simulate()`), which runs the same handlers as a real click or key press but does not prove macOS delivers one. The native "Stop listening and close?" dialog was replaced by a stub that records the question and answers it.

**Stability monitor.** Rewritten for this pass: it checks the position of every finalized sentence on every DOM mutation (plus each frame and a timer), because the app window was behind other windows for most of the run and frame callbacks stop there. For the same reason background throttling was switched off on the test windows (`setBackgroundThrottling(false)`); this is instrumentation and does not change app code.

| Area | What was done | Result |
|---|---|---|
| M1 regression | Each "fix now" defect re-observed in the running app (section 3) | All hold; one partly (D-17) |
| Meeting rename | Top bar during a live session, with Chinese characters; store read back; list shows Rename | Pass |
| Translate button | Mixed-language replay with preferred language zh-Hans, then English, then Japanese | Pass. Button only on turns in another language; label is the language it switches to (中 / EN / 日); `lang` set on translated text |
| In-place swap and back | Fake and real backend; click, back, click again | Pass. One language at a time, never a second line. Stored toggle 2 to 4 ms, no request |
| Movement of other text | Monitor on `overlap-continue.jsonl`, English 1x, mixed; a turn whose height changes (real Chinese is one line shorter); paused and at the live edge | Turns above never moved while paused or at rest (0 px in every case). Turns below shift by the height change, as they must. One case while following: M2-D-07 |
| Following | Click on a turn with only an in-progress line, real backend | Works: later sentences arrive translated without a click. See M2-D-03 for how they arrive |
| Switch back mid-stream | Second click 150 ms after the first (fake delay 400 ms) | Pass. Original stays, request logged `[cancelled]`, nothing stored, next click is a fresh request |
| Many quick clicks | 9 clicks (ends translated) and 8 clicks (ends original) at 40 ms spacing | Pass. Final state matches the click count; cancelled requests are logged as such |
| Preferred language changed after translations exist | zh-Hans to English to Japanese and back, in Settings | Buttons and labels follow at once. See M2-D-05 |
| Non-English source | Chinese turns with preferred language English | Pass. "EN" button, translated in place, switch back shows 中 |
| Saved transcript, Translate all | Fake: 16-turn meeting, cancelled after about 0.7 s, then run to the end. Real: once on the 6-turn sample | Pass. Progress "n of 15 sentences", Cancel keeps what is done ("Stopped after 1 of 16 sentences. What was translated is kept."), "Show original" restores. Real run: 3 sentences in 1.0 s |
| Restart | Quit and relaunch with translated turns | Pass. Translated turns open translated, toggles 3 to 4 ms, no request |
| Quit mid-translation | `app.quit()` 250 ms after a click | Pass. Clean exit, no Claude helper left running, nothing half-stored. On reopening the meeting that turn is translated by itself (one "auto" request, 1.09 s cold) |
| Error states | API-key backend with no key: click on a turn, and "Test connection". Claude helper killed (`kill -9`) between clicks | Clear message inside the turn with "Try again"; Settings says the key is missing. After the kill the next click answered in 818 ms; the log notes "a warm helper was no longer usable … starting a fresh one". See M2-D-06 |
| Settings, Claude section | Read; "Test connection" on the subscription | "Working. First text after 3.1 s (claude-haiku-5-5)." |
| Overlay | Open from the top bar, tray handler and hotkey handler; window properties; translate inside it; opacity 50 %, text 150 %; move and resize; click-through setting; pause; expand; hide | Frameless, always on top, all workspaces, not focused, content-protected. Translating inside it changed neither its size nor the visibility of the newest line (first text 879 ms). Opacity and text size apply to the overlay only. Pause freezes the strip and says "Captions paused" while the indicator keeps saying Listening |
| Overlay persistence | Restart; saved position moved off-screen; state file corrupted | Position, size, opacity, text size, click-through survive. Off-screen position is pulled back onto the display; a corrupt file falls back to the default with no error. The overlay does not reopen by itself |
| Window rules (D-02 guard) | Close full window with overlay up; hide overlay as last window; close full window with no overlay; tray Start with nothing on screen | Pass, all four: no question when the overlay shows the session; hiding the last window reopens the full window; otherwise "Stop listening and close?"; tray Start shows the overlay and starts |
| Menu-bar item | States idle, listening, listening (replay), error; Start, Stop, Show Window, Show Overlay (checkmark) | Pass through the handlers. Labels and enabled states are right in each state. Quit was not driven from the tray |
| Hotkeys | Registration with macOS; rebinding with real key events in Settings; conflict; bare Command+key; Clear; restart; "translate latest" seen in both windows | Registered (`globalShortcut.isRegistered`). Rebinding ⌃⌥O to ⌃⌥P registered the new and released the old. Conflict: `Shortcut ⌃⌥S is already used for "Start or stop listening".` ⌘K refused with a reason. Table survives restart. Translate-latest switched the same turn in both windows and back. See M2-D-01 |
| Seams | Live mock session started from the tray with only the overlay; translate in the overlay; rename in the full window; Stop from the tray. Replay with the overlay as the only window | Pass. Rename reached the overlay; meeting saved with 7 turns, 9 sentences, 3 translations, the new name. The overlay has no rename of its own (label is plain text) |
| Resources | Synthetic 2-hour meeting (1,852 turns, 2,216 sentences) replayed in 10 minutes with both windows open, fake backend | Flat. Total 651 to 661 MB over the last 4 minutes (main 195, two renderers 315, GPU 95); JS heap 10 MB in each window; about 6 % of one core. All 1,852 turns saved. Caveat: both windows were behind other windows, so painting cost is understated |

**Click-to-text times with the real subscription backend** (first translated text after the click, as seen in the page):

| Case | Times |
|---|---|
| Click on a finished turn, full window (7) | 661, 664, 669, 699, 729, 865, 941 ms |
| Click inside the overlay (2) | 879, 879 ms |
| First click after the helper was killed | 818 ms |
| Followed sentence: finalized to first Chinese (2) | 668, 879 ms |
| "Translate all", 3 sentences in one request | first text 812 ms, done 993 ms |
| Stored translation | 2 to 4 ms |
| Reopened meeting after restart, cold helper | 1,090 ms |
| "Test connection", cold | 3.1 s |

Median click 729 ms, worst 941 ms: inside the 1 s target with little margin, as the builder reported.

**Simplified Chinese, judged on 28 sentence pairs** (the full list is in the evidence folder, `tools/pairs.txt`). Accurate and natural; a Chinese reader would follow the meeting from it. Unfinished speech is handled well ("I like that, but" gives "这个我同意，不过"). Technical terms are kept sensibly ("Kubernetes 迁移", "预发布集群"). Three weaknesses: half-width punctuation in 3 of 28 (M2-D-04); "invoicing" is "开票部分" in one turn and "发票功能" in another, since turns are translated separately; "on Friday" became "上周五" (last Friday), an inference the speaker did not state.

Automated checks kept: two added to `npm run test:e2e`, tagged M2-D-01 and M2-D-02. Current output: 25 passed, 0 failed, 2 known.

Screenshots and tools are outside the repo in the sessions' shared notes folder under `m2-test-evidence/`.

## 3. M1 regression

| M1 defect | Now | How it was observed |
|---|---|---|
| D-01 long title | Fixed | 120-character title, live session: page width equals window width at 980 px and at a real 480 x 360 window; indicator, Settings, Overlay tab and captions all inside (`03-long-title-480.png`) |
| D-02 close during session | Fixed | Close asks "Stop listening and close?"; Cancel keeps window and session; Stop and Close ends it, helper gone, meeting saved |
| D-03 finalized text moves | Fixed in the pipeline | `overlap-continue.jsonl` (recorded from the fixed assembler): 0 moves. My old `edge.jsonl`, whose events the fixed assembler no longer produces, still moves text (122 to 206 to 290 px): the caption list itself has no defence if a provider adapter or an old log sends such events |
| D-04 provider choice | Fixed | "Speech service" select with five entries; key fields for the four that need one; none for Mock |
| D-05 empty meeting after failed Start | Fixed | Failed Start: 0 meetings |
| D-07 README | Fixed | Live path, `dev:app`, `build:helper`, `install:electron`, overrides all described |
| D-08 hard kill duration | Fixed | Killed 6 s in with no sentence finalized: saved as 5 s |
| D-09 contrast | Fixed | In-progress colour `#72716c` on white, 4.9:1 |
| D-10 Escape in a field | Fixed | Escape with typed text in a key field leaves Settings |
| D-11 destructive defaults | Fixed | Cancel is focused; Enter deletes nothing; Escape closes and returns focus |
| D-12 developer text | Fixed | Helper kill: "Detail: Audio capture stopped unexpectedly." |
| D-13 menus | Fixed | "Settings…" in the app menu; View has zoom and "Show or Hide Overlay" |
| D-14 list badges | Fixed as far as data allows | Scenario badge on every entry. A finished replay still looks like a live meeting (the store does not record the mode) |
| D-15 right-to-left | Fixed | Arabic turn: direction rtl, flush right |
| D-16 focus after Stop | Fixed | Focus lands on Start |
| D-17 install warnings | Partly | Install-script warnings are gone. `npm install` still prints "6 moderate severity vulnerabilities"; `npm audit --omit=dev` finds 0, so they are build-time only (M2-D-12) |

No regression in replay, live sessions, raw audio, past meetings or settings was seen during this pass.

## 4. Defects

Severity as in the M1 report: **High** breaks an M2 requirement in normal use; **Medium** is wrong or confusing in a situation a user will meet; **Low** is cosmetic, rare or polish.

### Medium

#### M2-D-01 Global hotkeys stay switched off after the window is closed while a shortcut is being recorded

- **Steps:** Settings > Shortcuts, press "Change" on any shortcut (the row shows "Press keys…"). Close the window with the red button or Cmd+W instead of pressing a key or Escape.
- **Expected:** The hotkeys work again once recording is over, however it ended.
- **Actual:** All hotkeys stay unregistered (`globalShortcut.isRegistered` false for each; state "suspended"). Reopening the window does not bring them back; Settings then shows "Paused while recording" on every row with no recorder open. Only starting and finishing another recording, or restarting the app, restores them. Leaving Settings by a tab does restore them.
- **Why it matters:** With the window closed the hotkeys are the main way to reach the app, and nothing tells the user they are off.
- **Suspected component:** `HotkeyService.setSuspended` in `src/main/hotkeys/hotkeyService.ts` is only ever reset by the renderer (`OverlaySettings.tsx`), whose cleanup does not reach the main process when the window is destroyed. The main process should clear the suspension when the window that asked for it closes or reloads.
- **Evidence:** e2e check tagged M2-D-01 ("after the window closed: toggleSession:suspended, toggleOverlay:suspended, translateLatest:suspended").

#### M2-D-02 A Start that fails with only the overlay on screen gives no reason and no way forward

- **Steps:** No API key for the selected speech service (the default state of a new install). Close the full window. Start from the menu-bar item or the start/stop hotkey.
- **Expected:** The reason, and a way to fix it, as the full window's banner gives ("…paste a valid key… Open Settings").
- **Actual:** The overlay appears and shows "Stopped" and "Not listening." The menu-bar item says "Stopped: something went wrong". Neither says what went wrong; the same would happen for a missing microphone or system-audio permission.
- **Suspected component:** `src/renderer/src/overlay/OverlayApp.tsx` renders no error from the session snapshot; `src/main/tray/trayModel.ts` uses one generic label for every error. Opening the full window on a failed start would also do.
- **Evidence:** `19-overlay-error.png`; e2e check tagged M2-D-02.

#### M2-D-03 In a turn being followed, each sentence appears finalized in English, then is rewritten into Chinese

- **Steps:** During a session click 中 on the turn being spoken and keep watching it.
- **Expected:** PRD 6.3: "new sentences appear translated as they finalize." PRD 5: "finalized text never rewrites itself."
- **Actual:** When a sentence finalizes it is shown in English in the normal finalized colour, with nothing to mark it as pending (state `waiting` has the same colour and opacity as `translated`). 0.7 to 0.9 s later it is replaced by Chinese, which is usually shorter, so the line re-wraps. Measured: English at 654 ms, first Chinese at 1,533 ms; next sentence English at 6,204 ms, Chinese at 6,872 ms.
- **Suspected component:** `TurnRow.tsx` and its styles for `data-state="waiting"`. Options: keep the sentence in the grey in-progress style until its translation arrives, or mark it visibly as waiting.
- **Evidence:** The times above come from a log of the turn's sentence states (`waiting`, `streaming`, `translated`) taken with the real backend; reproducible with `english-3-speakers.jsonl` at 1x.

### Low

| ID | Defect | Steps and evidence | Suspected place |
|---|---|---|---|
| M2-D-04 | Half-width punctuation in Chinese when a single sentence is translated | 3 of 28 real translations use `,` or `?` after Chinese characters ("如果我们把它拆开呢?"). All three were one-sentence requests (a followed sentence, or a one-sentence turn); none of the multi-sentence requests did it. The builder saw 1 in 60. | `src/main/translation/prompt.ts`, the one-sentence request shape; or normalise punctuation after the model |
| M2-D-05 | Changing "My language" translates turns without a click | With turns in translated view, switch the preferred language: every such turn of the meeting on screen is sent to the model again for the new language (logged as `auto`). Costs plan usage for a settings change; PRD 6.3 says translation runs on click. | `TranslationService`, reaction to `settings.changed` |
| M2-D-06 | Failed translation leaves the button saying the turn is translated | After an error the turn shows the original plus the message, but the button reads "EN" (pressed), which is the label for "switch back to English". `11-turn-error-nokey.png` | `TurnRow.tsx` |
| M2-D-07 | While following live, switching a turn back to longer text pushes the turns above it up | At the live edge, a turn above that grows by one line (28 px) moves every turn above it up by that much; while paused nothing above moves. TECH_DESIGN 3.8 says toggling must not move the turns above. Seen during a 4x replay, where a new caption line arrived in the same interval (total shift 56 px), so the split between the two causes is my reading. | `CaptionList.tsx`, pin-to-bottom on height change |
| M2-D-08 | A replay requested at launch that cannot be read fails silently | `NOTE_TAKER_REPLAY` with a path relative to `apps/desktop` under `npm run dev:app` (whose working directory is `/`): the window shows the idle screen, the error is only in the log, although a `replay-failed` banner exists. Dev only. | `src/main/index.ts` (startup replay) or `cli.ts` (resolve against the app path) |
| M2-D-09 | The close question's default button stops the meeting | "Stop listening and close?" has "Stop and Close" as the default, so Enter ends the session. The M1 fix for D-11 made Cancel the default elsewhere. | close guard dialog options |
| M2-D-10 | The overlay becomes hard to read over a light background at low opacity | Opacity fades the whole window, text included. Computed from the overlay's colours over white: about 4.3:1 at 60 %, 1.9:1 at the 30 % minimum (13:1 at the default 90 %). Not seen on screen, since I cannot capture the screen. | overlay opacity design (decision 2 in the M2-G hand-over); a higher minimum would be the small fix |
| M2-D-11 | The oldest visible turn's header is cut by the overlay's bar | When three turns do not fit, the top one's speaker label and translate button are partly hidden under the bar, leaving a sliver of a button. `13-overlay.png` | `overlay.css` |
| M2-D-12 | `npm install` still reports 6 moderate advisories | Build-time dependencies only (carry-over from D-17). | `package.json` |

Observations that are not defects: a turn being followed shows Chinese sentences followed by the grey English in-progress line (by design, TECH_DESIGN 3.4); the overlay cannot rename a speaker; a saved overlay position that is off-screen is pulled to the nearest edge rather than bottom-centre as the hand-over says.

## 5. Gaps against M2 scope

M2: "Per-turn translate button, compact overlay, hotkeys."

| Scope item | State |
|---|---|
| Translate a turn (PRD 6.3 P1) | Complete, including following, the hotkey, stored translations and "translate all". Open point: M2-D-03. |
| "Whether that delay is acceptable is evaluated in real meetings" | Not done and cannot be done here: every time above is from sample logs on one evening. |
| Compact overlay | Present with the listening state, last lines, translate button, pause, expand and hide. "Catch me up" is an empty reserved slot (M3). |
| Excluded from screen sharing (TECH_DESIGN 3.8) | **Unproven.** The flag is set and follows the setting; whether sharing apps honour it is not known. |
| Click-through outside its controls (TECH_DESIGN 3.8) | Implemented as an option that is off by default; with it on the window cannot be resized. Not verified with a real mouse. |
| Global hotkeys | Start/stop, overlay, translate latest. Bookmark and Catch me up are not in M2. No "restore defaults" for shortcuts. |
| Menu bar icon shows listening state | Present; error state is generic (M2-D-02). |
| Speech providers | Speechmatics, Soniox and AssemblyAI appear in Settings; none was exercised, like Deepgram in M1. |

## 6. What could not be tested, and why

| Not tested | Why | 1-minute manual check |
|---|---|---|
| **Screen-share exclusion with a real capture** | Screen Recording is not granted to the app or to my tools; triggering the prompt is ruled out. | Open the overlay, press Cmd+Shift+5 and record a few seconds of the screen (or share the screen in a Zoom/Meet test call with a second device). The overlay should be missing from the recording while you can still see it. Repeat with "Hide from screen sharing" off: it should then be in the recording. |
| A real key press reaching the hotkeys | Sending system-wide key events needs Accessibility permission. | With another app in front, press ⌃⌥O (overlay appears), ⌃⌥S (starts; press again to stop), ⌃⌥T during a replay (latest turn switches language). |
| Real clicks on the menu-bar item, and its icon shapes | Same; the handlers were run through the test hook, and I cannot see the menu bar. | Click the icon in each state; check the icon differs between idle and listening. |
| Overlay over another app in full screen | I cannot put another app into full screen without controlling it. | Make a browser window full screen, press ⌃⌥O. |
| Dragging and edge-resizing the overlay by hand; click-through with a real mouse | Native window drags and clicks landing in another app cannot be produced over DevTools. Bounds were set programmatically instead. | Drag by the bar, resize from an edge; turn on "Let clicks pass through" and click text in the window behind the captions. |
| A second display, and a display change | One display. Only the fallbacks for an off-screen or corrupt saved position were tested. | |
| Signed-out state of the subscription | Signing the user out was ruled out. The builder's screenshots cover it. | |
| The API-key backend against the real API | No key, and none was to be entered. Only its "no key" errors were tested. | |
| A real usage-limit rejection | Did not occur in about 25 requests. | |
| Latency and quality in a real meeting | Real speech needs a speech-provider key; all text came from sample logs or the mock provider. | |
| The three new speech providers, and Deepgram | No keys; no audio may be sent out. | |
| The native close dialog itself | Replaced by a stub so that it could be answered; its text and buttons were read from the call. | Start a session, close the window. |
| Shortcut refusal for menu accelerators in the Settings UI | My driver could not produce a Command+Shift+digit that the recorder accepted; the rule has unit tests. | |
| Painting cost with the windows in front | The app was behind other windows for the resource run. | |
| VoiceOver; Windows; the packaged app (and the Claude binary inside it) | Not run. | |

## Triage (master session, 2026-11-29)

| Defect | Decision | Owner |
|---|---|---|
| M2-D-01, M2-D-02, M2-D-07, M2-D-08, M2-D-09, M2-D-10, M2-D-11 | Fix now. D-10: text stays fully opaque, only the background fades | caption UI session |
| M2-D-03 | Fix now: in a followed turn a new sentence stays in the grey in-progress style until its translation arrives; it is never shown as finalized English first | translation session |
| M2-D-04, M2-D-06 | Fix now | translation session |
| M2-D-05 | Fix now: changing "My language" never calls the model; affected turns go back to the original with the button offering the new language | translation session |
| M2-D-12 | Not fixing: build-time dependencies only, no runtime exposure | none |
| Caption list has no defence against out-of-order events (regression note on D-03) | Deferred: the assembler guarantees the order; revisit when more provider adapters have run live | backlog |
