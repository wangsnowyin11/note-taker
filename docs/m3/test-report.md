# M3 end-to-end test report

Tested 2026-11-29 on the merged `main` at `0bcb69f` ("Merge M3 after the meeting: bookmarks, notes, search, export"), by a session that built none of it.

**Result.** M3 works end to end. Key points, Catch me up, Explain, Ask, bookmarks, notes, export and search all do what PRD 6.3 and 6.4 describe, with the real Claude backend answering quickly and in good Chinese. The three workstreams run together without colliding: a live session with the key-points panel, the Ask panel, an Explain popover, a followed translation, the overlay and bookmarks all open at once stopped cleanly and produced notes. No crash, hang or data loss, including on quit during notes and during a catch-up. No regression was found.

10 defects: **0 high, 3 medium, 7 low.** The medium ones: a Chinese turn tagged `zh` by the speech provider gets a "translate to Chinese" button (M3-D-01); when a meeting ends, the new "meeting has ended" line pushes the last caption out of view (M3-D-02); the Ask panel sits on top of the newest caption lines (M3-D-03).

**On PRD section 5 (is the screen still calm?):** yes when nothing is opened, but the on-demand layers do not all respect the live line, and the bottom bar is at its limit. Details in section 5.

## 1. Environment

| | |
|---|---|
| Machine | MacBook Pro (Apple silicon), one display, macOS 26.7.3 |
| Toolchain | Node 26.10.0, npm 11.19.1, Swift 6.3.3, Electron 45.5.0 |
| Code | branch `claude/m1-test-report-c82ede` with `main` `0bcb69f` merged in; no application source changed |
| Setup | `npm install`, `npm run install:electron`, `npm run build:helper`: clean. `npm test` 874 pass, typecheck clean, once. The full e2e suite was not run (per the rule for this pass); only my two new checks were |
| App data | throwaway directories via `NOTE_TAKER_USER_DATA` |
| Speech | `mock` provider only |
| Claude | Fake backend for volume. Real subscription backend for about 17 requests: 5 key-point or catch-up, 2 explanations, 3 questions, 3 notes (one cancelled by quitting), 3 translations, 1 catch-up cut off by quitting. The user was not signed out; no key was entered |
| Permissions | No macOS prompt appeared |

## 2. What was tested and how

**How the app was driven.** As in M2: `npm run dev:app` with DevTools and main-process inspector ports, tray and hotkeys through the test hook. Two differences this time:

- The app window stayed behind other windows, and DevTools mouse events did not reach it. Clicks on sentences, the selection chip and hover were therefore produced as DOM events (a `click` with `detail: 1`, a programmatic selection plus `mouseup`). The handlers are the real ones, but a physical click, double-click or drag was not performed (section 7).
- The save dialog of "Export…" and the close question were replaced by stubs that record the call and answer it.

| Area | What was done | Result |
|---|---|---|
| M2 regression | Each "fix now" defect re-observed (section 3); live mock session, translation toggle (fake and real), overlay, the five hotkey handlers, meeting list | All hold; one not re-observed (M2-D-07) |
| Key points | Panel opened during a replay and a live session, fake and real; first timed update; final update on Stop; item order before and after; click on an item; saved meeting | Pass. Nothing is requested with the panel closed (0 requests in a 10-minute session). First update about 78 s in. After the final update all 7 earlier items were unchanged and in the same order, 5 added. A click scrolls to the source sentence and marks it. Stored and shown again for the saved meeting. No language switch in the panel (section 6) |
| Catch me up | Button in the full window (live, replay, real and fake), hotkey with the overlay up | Works. Real: first text 0.74 and 0.79 s. In the overlay the strip grows from 148 to 298 px and the newest turn stays visible. In the full window see M3-D-04 |
| Explain | Click on a finished sentence; selection of a word (chip); with the translate button, a translated sentence, speaker rename, Escape | Pass. Popover is in a fixed layer above the sentence, 0 caption movement, Escape closes only the popover. A selection shows the chip and no popover; using the chip keeps the selection. Clicking the translate button closes the popover and translates; a translated sentence can be explained; rename opens normally |
| Ask | Three real questions (answerable, not in the meeting, asked in Chinese); citations; history | Pass. Answers cite sentences; the unanswerable one got "会议中没有提到这一点。" with no citation; history is stored per meeting and shown again in the saved view. Panel placement: M3-D-03 |
| Bookmarks | Bottom-bar button, overlay button, hotkey handler; label; remove control; show in transcript; export | Pass from all three entry points; label "Budget decision 预算" stored and shown on the marker. Marker placement: M3-D-05 |
| Notes | Automatic on Stop of a live session (fake); on demand for a replay (real, zh-Hans then English); auto-notes setting off; both-languages setting; quit 2 s into a real generation | Pass. Real: first text 0.8 s, done in 4.5 s (zh-Hans) and 4.0 s (English). Replays get no automatic notes. Setting off: no request on Stop. Quit mid-generation: nothing stored, no helper left, notes can be written afterwards |
| Notes view and export | Tabs, citation chips, "with the full transcript", Export to a file | Pass. Citation jumps to the sentence and marks it. The file has title, date, speakers, the notes, bookmarked moments, the transcript with speaker and time, stored translations as quotes under their turn, bookmarks in place. Explanations and questions are not in the export |
| Search | English, case, two words, 2- and 1-character Chinese, text of a stored translation, title, `%`, a quote, no hits; then a store with 403 meetings and 23,312 sentences | Pass. "预算" and "周" find the Chinese sentences. With 403 meetings every query answered in 1 to 33 ms; results stop at the 50 newest meetings and say so. The list of 403 meetings loads in 4 ms |
| Everything at once | Live mock session with key-points panel, Ask panel, Explain popover, a followed translation, the overlay, two bookmarks; then Stop, notes, export | Pass, apart from the placement defects. Notes were written, the export contains the translation and both bookmarks |
| Narrow window | 480 x 360 during a session, with and without the key-points panel | Nothing leaves the window; the bottom bar wraps to two rows, leaving about five caption lines. The panel becomes a sheet over the captions (M3-D-06) |
| Restart and quit | Quit during notes; quit 0.4 s into a catch-up | Clean both times: meeting saved, no error in the log, no process left |
| Missing permission (unplanned) | A session started from a shell-launched copy ended in `system-audio-permission` | The banner, its steps and "Open System Settings" appeared; no prompt |

Automated checks kept: two in `npm run test:e2e`, selectable with `--only "m3 pass"`, tagged M3-D-01 and M3-D-02. Both report KNOWN today.

Screenshots and tools are in the sessions' shared notes folder under `m3-test-evidence/`.

## 3. M2 regression

| M2 defect | Now | How it was observed |
|---|---|---|
| M2-D-01 hotkeys left off | Fixed | Suspend, close the window: all five "registered" |
| M2-D-02 overlay silent on failed Start | Fixed | Overlay: "The speech service key is missing or was not accepted. Add a valid key in Settings." with "Open Settings"; menu-bar label names the cause |
| M2-D-03 followed sentence shown final, then rewritten | Fixed | State log: the sentence stays in the grey in-progress colour while `waiting`, then turns final as the Chinese arrives |
| M2-D-04 half-width punctuation | Fixed | Three real one-sentence translations, all with full-width punctuation |
| M2-D-05 language change calls the model | Fixed | Changing "My language" twice: 0 requests; turns go back to the original with the new button label |
| M2-D-06 button label after an error | Fixed | After "No Claude API key": button "中", not pressed |
| M2-D-07 growth while following | Not re-observed | Needs a real height change at the live edge at the right moment; I did not reproduce the setup this time |
| M2-D-08 relative replay path | Fixed | The same relative path now plays |
| M2-D-09 close question default | Fixed | Default and cancel button are both "Cancel" |
| M2-D-10 overlay at low opacity | Fixed | Background fades (30 %), caption text sits on its own solid backing (`01-overlay-30pct.png`) |
| M2-D-11 clipped header | Fixed | No partly hidden turn; see M3-D-09 for a side effect |
| M2-D-12 | Declined | Unchanged |

## 4. Defects

### Medium

#### M3-D-01 A Chinese turn tagged `zh` gets a "Show this turn in Simplified Chinese" button

- **Steps:** "My language" is Simplified Chinese (the default). Run a live session with the mock provider, or replay `fixtures/replay/pipeline-mock.jsonl`. Look at the Chinese turn "我们下周再讨论预算。".
- **Expected:** PRD 6.3: "The button is hidden when a turn is already in the preferred language."
- **Actual:** The turn has a 中 button, in the full window and the overlay. Clicking it sends Chinese to the model to be translated into Chinese; "Translate all" would include such turns too.
- **Why it matters:** Speech providers report plain codes such as `zh` (the mock does, and so does the Deepgram adapter's language list). The user's own language is the one case where this must be right. `en-US` against `en` would fail the same way.
- **Suspected component:** `sameLang` in `src/shared/lang.ts` compares the two codes as whole strings. Not new in M3: the M1 and M2 passes used a fixture tagged `zh-Hans` and missed it.
- **Evidence:** `08-overlay-with-catchup.png`; e2e check tagged M3-D-01.

#### M3-D-02 When the meeting ends, the last caption is pushed out of view

- **Steps:** Run any session until it stops (Stop, or a replay reaching its end) with the caption list full.
- **Expected:** The last thing said stays on screen.
- **Actual:** The line "The meeting has ended…" with its Notes button is inserted above the captions. The list becomes shorter but is not scrolled back to its end: 61 px of captions (two lines) are below the visible area, and there is no "Jump to live" button because the session is over. With a Catch me up card open as well it was 116 px.
- **Suspected component:** the ended line in the Live view (`App.tsx` / the after-the-meeting banner) and `CaptionList.tsx`, which pins to the bottom only while following a running session.
- **Evidence:** `09-after-stop.png`, `03-catchup-full.png`; e2e check tagged M3-D-02 ("61 px of captions are below the visible list").

#### M3-D-03 The Ask panel covers the newest caption lines

- **Steps:** During a session type a question in the bottom bar and press Enter. Keep following the meeting.
- **Expected:** PRD 5: live captions are always visible; "nothing else competes with them".
- **Actual:** The panel opens above the bar at the right, about 440 px wide, on top of the caption area exactly where new text arrives. It stays open by design while the answer is read, grows with each further question, and with the key-points panel closed it hides roughly the right half of the newest lines.
- **Suspected component:** `AskPanel.tsx` and its positioning (`position: absolute` above the bar). Explain's popover avoids its own sentence and Catch me up in the overlay grows the window instead; Ask has no such rule.
- **Evidence:** `07-everything-open.png`, `06-ask-panel-live.png` (measured: panel 528 to 968 px wide at 536 to 636 px; newest turn at 549 to 621 px).

### Low

| ID | Defect | Steps and evidence | Suspected place |
|---|---|---|---|
| M3-D-04 | Catch me up moves the captions in the full window | The card is in the page flow above the list. Early in a meeting, when the list is not yet full, every caption jumps down as the card opens and again as it fills (newest line from 327 px to 406 px to 553 px). With a full list the bottom stays put. `04-catchup-live.png` | `CatchUp.tsx` placement; the overlay solves the same problem by growing upward |
| M3-D-05 | Adding a bookmark shifts the turn being read | The marker is a 20 px row inserted above the current turn, so that turn's finalized sentences move down 20 px at the press. Measured on two sentences. | `Bookmarks.tsx` marker in the list flow |
| M3-D-06 | In a narrow window the key-points panel covers most of the captions | Below about 800 px the panel is a 340 px sheet over the caption column: at 480 px it hides 70 % of it, including the line being spoken. Deliberate (an e2e check names it), but it is the one place where an M3 surface fully hides live text. `15-narrow-keypoints.png` | `KeyPointsPanel` narrow layout |
| M3-D-07 | A dismissed or old Catch me up card comes back in the overlay | Close the card in the full window, open the overlay minutes later: it shows that card, still titled "the last 2 minutes", and stays enlarged for it. `08-overlay-with-catchup.png` | catch-up state shared between windows without the dismissal |
| M3-D-08 | Overlay bar: the bookmark count touches the pause button | With one or more bookmarks the count badge sits against the pause icon. `08-overlay-with-catchup.png` | `overlay.css` |
| M3-D-09 | The overlay shows one turn where two would fit | Since the fix for M2-D-11 only whole turns are shown; at the default 148 px height a two-line turn leaves the rest of the strip empty. PRD 6.3 asks for "the last 2 to 3 lines". `01-overlay-30pct.png` | `OverlayApp.tsx` row selection |
| M3-D-10 | Idle and saved-meeting views keep session controls that do nothing useful | With no session running the bottom bar shows Start, the three meeting types, the title field, Catch me up, the Ask box and its button, the status and the info button. At 980 px the Ask placeholder is cut ("Ask about this mee"); Catch me up is offered on a finished meeting. `03-catchup-full.png`, `16-saved-meeting.png` | `SessionBar.tsx` |

Observations that are not defects: opening the key-points panel re-wraps every caption once (944 to 666 px wide); the Explain popover never covers its own sentence but does cover the lines after it; "invoicing" is "开票" in key points, notes and catch-up but "发票" in an explanation.

## 5. Is the screen still calm? (PRD section 5)

**Frank judgement: calm by default, and at its limit.** With nothing opened, a session shows the captions, a top bar and a bottom bar, and nothing moves except the grey in-progress line (`02-keypoints-panel.png` left half, `14-narrow-live.png`). Key points, Catch me up, Explain, Ask and notes are each one action away and none appears by itself. That is the principle kept.

What now competes with the captions or moves without the user meaning it:

1. **The Ask panel over the live edge** (M3-D-03). The worst of them, because it stays open.
2. **The end-of-meeting line hiding the last words** (M3-D-02).
3. **Catch me up pushing captions down** early in a meeting (M3-D-04), and **a bookmark nudging the current turn** (M3-D-05). Small, but both are exactly "finalized text moved".
4. **The bottom bar.** During a session: Stop, Bookmark, Catch me up, the Ask box, Ask, status, info. It reads as a toolbar now, and at 480 px it takes two rows and a quarter of the window. Idle, it is fuller still (M3-D-10).
5. **Per-turn chrome.** Every turn carries a 中 button and, on hover, every sentence gets a dotted underline. Each is quiet; together the caption area is no longer plain text.
6. **Everything open** (`07-everything-open.png`) is busy: panel, popover, Ask panel and bookmark markers at once. That is the user's doing, but nothing closes anything else.

What stays right: Explain is in its own layer and moved nothing (0 position changes); key-point items never reshuffled; the overlay grows upward for Catch me up instead of covering lines; the key-points panel is closed by default.

## 6. Cost discipline and gaps

**Model requests in a 10-minute live meeting** (mock speech, 157 sentences, about 950 words; fake backend, counted from the request logs):

| Settings | Requests | What they were |
|---|---|---|
| Defaults, user does nothing | **1** | the notes on Stop (Sonnet) |
| Everything on: key-points panel open, background key points, notes in both languages, overlay | **11** | 8 timed key-point updates, 1 final one on Stop, 2 notes |

The mock speaks slowly (about 95 words a minute); real speech would reach the 250-word trigger sooner, but the 20-second and 75-second spacing caps key points at roughly one request a minute either way. Translation, Catch me up, Explain and Ask made no request without a press.

**Does anything call the model without a user action that the PRD does not ask for?** No. The two automatic callers are the notes on Stop (PRD 6.4 asks for them; replays are exempt; the setting turns it off, verified) and key points while the panel is open (PRD 6.3 asks for a rolling refresh; nothing ran with the panel closed). The remaining automatic request is the M2 one: a turn left half-translated by a quit is completed when its meeting is next opened.

**Simplified Chinese, real model.** Judged on one key-points state (12 items), two catch-ups, two explanations, three answers and one set of notes for the sample meeting.

- **Key points and notes:** accurate, compact, natural. Dates are normalised ("3月20日" from "March the twentieth"); the reader's own turns are written as "我"; decisions and action items carry owner and due time ("我：今天下午向工程团队确认…"). Nothing invented; every citation resolved.
- **Catch me up:** addresses the reader as "你" and leads with what they owe ("你今天要写一份给销售团队的简短说明"), which is the right priority. One bullet starts "Speaker 1 请你…": unnamed speakers stay as English labels inside Chinese sentences, which reads awkwardly until speakers are renamed.
- **Explain:** the sentence explanation of "nothing live" and the phrase explanation of "feature flags" were both correct, short and tied to the meeting ("所以发言人请我去问工程师是否需要为此额外开发").
- **Ask:** correct with citations; refused the question the meeting does not answer ("会议中没有提到这一点。"); answered a Chinese question in Chinese.
- **Wrong or unnatural:** only the term drift noted above (开票 / 发票 for "invoicing"), and "合同最快也要到月底之后才能签下来", slightly more definite than "we will not have a signature before the end of the month".

**Gaps against M3 scope.**

| Scope item | State |
|---|---|
| Key points: "panel-level switch to the meeting's language" (PRD 6.3) | Missing. The panel is in the preferred language only |
| Explain from the keyboard | Missing (the builder's stated gap) |
| Explain in the overlay | Left out on purpose |
| Notes "within about 30 seconds" | 4 to 5 s on a 2-minute sample; unmeasured on a long meeting |
| Export "or copy to clipboard" | Copy button present, not verified here |
| Search | Titles, transcript and stored translations. Notes text and key points are not searched |
| Replay / live marking | Present in the list and the meeting header |

## 7. What could not be tested, and why

| Not tested | Why | 1-minute manual check |
|---|---|---|
| Physical mouse on captions: click to explain, hover underline, double-click and drag to select, the chip | DevTools mouse events did not reach the occluded window; DOM events were used | Click a sentence (popover after a short pause). Double-click a word (chip, no popover). Drag across two sentences (no chip; copy works). Hover (dotted underline) |
| Real key presses for ⌃⌥B and ⌃⌥C, real menu-bar clicks | Needs Accessibility to synthesize | In another app during a session press ⌃⌥B, then ⌃⌥C with the overlay up |
| The native Export dialog and the Copy button | Dialog stubbed; clipboard not read | Notes > Export…, open the file; Copy, paste into a text editor |
| Opening a search result at its sentence; "Write again"; removing a bookmark | Not exercised in this pass (the controls are present) | Search a word, click a hit; press "Write again"; remove a bookmark |
| Key points over a long real meeting (drift, reshuffling, cost per hour) | Real runs were on a 2-minute sample; the 10-minute run used the fake backend | Leave the panel open for a whole real meeting and watch whether old items change |
| Notes for transcripts over the one-request budget (about 3 hours) | Would cost many real requests; the builder ran it on the fake backend only | |
| Background key points with the panel closed, in isolation; "panel open but window on Settings" | The everything-on run had both the panel and the setting on | Turn the setting on, keep the panel closed, check the panel after a few minutes |
| A real usage-limit or signed-out error in the new features | Did not occur; signing out was ruled out | |
| M2-D-07 after its fix | Setup not reproduced | While following, switch a translated turn above the live edge back to English and watch the lines above it |
| Carried over from M2: screen-share exclusion, overlay over a full-screen app, drag and resize by hand, click-through, second display | Unchanged reasons | See `docs/m2/test-report.md` section 6 |
| Real speech (all four cloud providers), latency in a real meeting | No speech key; no audio may be sent out | |
| VoiceOver; Windows; the packaged app | Not run | |

## Triage (master session, 2026-11-29)

| Item | Decision | Owner |
|---|---|---|
| M3-D-01 language matching (`zh` vs `zh-Hans`, `en-US` vs `en`) | Fix now | translation session |
| M3-D-02, D-04, D-05: surfaces that push or hide captions | Fix now. Rule: nothing is inserted into the caption flow; cards and markers live in their own layer or region | caption UI session |
| M3-D-03, D-06: Ask panel and narrow key-points sheet over the live edge | Fix now. Ask docks in the side region with key points (one region, switchable), never over captions; on narrow windows the side region becomes a sheet that leaves the line being spoken visible | caption UI session |
| M3-D-07, D-08, D-09: overlay | Fix now | caption UI session |
| M3-D-10 and the crowded bottom bar | Fix now: idle shows only what starts a meeting; in session the bar is compact; saved meetings show no session controls | caption UI session |
| Key points switch to the meeting's language; Explain from the keyboard; search over notes and key points; unnamed "Speaker 1" inside Chinese sentences | Deferred to M4 | backlog |
