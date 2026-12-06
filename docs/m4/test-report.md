# M4 end-to-end test report

Tested 2026-12-01 on the merged `main` at `65f5359` ("Merge M4-A: onboarding, setup status, input levels and silent-input hint"), by a session that built none of it.

**Result.** M4 works end to end. Guided setup can be walked, skipped, left and resumed, and it is honest about what it has and has not proven. Input levels and the silent-input hint behave in real sessions. The glossary reaches the speech request and every Claude feature, "This is me" works and can be moved, key points switch language for one small extra request, the transcript can be driven from the keyboard, and search covers notes and key points. An M3 data directory upgrades without loss. All 10 M3 defects stay fixed and the layout rule held in every probe. No crash, hang or data loss.

9 defects: **0 high, 3 medium, 6 low.** The medium ones: a merge error in the stylesheet leaves a "This is me" button permanently visible on every turn in In room and Hybrid (M4-D-01); the Speech service step gives a new user no way to choose a service or get a key (M4-D-02); on the no-account path the sound check plays one sentence and captions a different one (M4-D-03).

**Two judgements (section 6).** PRD 5: the screen is calmer in behaviour than at M3 (nothing moved in any probe) but carries more furniture. PRD 9: a new user reaches a first caption in under 2 minutes only on the no-account path; with a real speech service, not without help.

## 1. Environment

| | |
|---|---|
| Machine | MacBook Pro (Apple silicon), one display, macOS 26.7.3 |
| Toolchain | Node 26.10.0, npm 11.19.1, Swift 6.3.3, Electron 45.5.0 |
| Code | branch `claude/m1-test-report-c82ede` with `main` `65f5359` merged in; no application source changed |
| Setup | `npm install`, `npm run install:electron`, `npm run build:helper`: clean. `npm test` 1186 pass, typecheck clean, once. The full e2e suite was not run; only `--only "m3 pass"` (2) and my new `--only "m4 pass"` (1) |
| App data | throwaway directories; onboarding tests on directories that had never existed |
| Speech | `mock`; the Deepgram adapter only against a fake server on `127.0.0.1` |
| Claude | Fake backend for volume. Real subscription backend for about 15 requests (3 connection checks, 3 translations, 3 key-point updates and 1 meeting-language rendering, 1 catch-up, 1 explanation, 1 question, 1 notes) |
| Permissions | Microphone and System Audio Recording were already granted to the dev app. No macOS prompt appeared; nothing was revoked; the user was not signed out |

## 2. What was tested and how

Driven as in M3 (DevTools and main-process inspector, DOM events for clicks because the window stays behind others). New this time: a **layout-rule probe** that runs one action and reports the caption viewport before and after, how many finalized sentences changed position in the list, their on-screen shift, whether the newest turn is still visible and whether anything covers it.

| Area | What was done | Result |
|---|---|---|
| M3 regression | Section 3 | All 10 fixed |
| Onboarding, no-account path | Fresh directory; every step in order with both audio tests, mock chosen, Claude checked, sound check with translation, Ready, "Start a meeting now" | Pass. Section 4 has the timing and the copy review |
| Onboarding, other paths | Quit at step 3 and relaunch; Back; skip every step; Start with nothing set up; "Check setup" from the error; Claude as API key with no key; Close setup and relaunch; "Set up again"; app-menu entry; returning user | Pass. Resumes at the step it was left on; skipping never blocks; Ready lists "Not ready yet" items with a way to each; "Check setup" opens the Speech step; a closed or finished setup does not reopen; "Set up again" starts at Welcome |
| Speech key check | Onboarding against the local fake: a wrong key, then an accepted one | "Needs attention: Deepgram did not accept this key…" then "Ready: Deepgram accepted the key." The check opens one connection, sends no audio and no terms. The dummy key was removed afterwards and is in no log |
| Input levels and hint | Real sessions, mock speech: Online in silence then with sound; In room in a quiet room, speech, a 20 s pause; Hybrid with the overlay | Meter labels follow the input ("quiet", "sound", "no signal") in the bar and the overlay. Online with nothing playing: the system-audio hint after about 10 s, gone once sound arrived. In room: no hint; none after the pause. The hint moved no caption |
| Glossary | Add, duplicate, blank, edit, import of 528 awkward lines, the 500 limit, per-meeting terms, the speech request, the provider-limit note | Pass with one flaw (M4-D-05). Import: 497 added, 1 updated, 28 skipped at the limit; an 81-plus-character term is cut to 80. Deepgram's request carried exactly 100 `keyterm`s, the meeting's two first. A full glossary is refused with a clear sentence |
| Glossary in Claude output (real) | Terms with a set rendering: "rollback plan = 回滚预案", "staging cluster = 演练集群", "Kubernetes = keep in English" | Honoured in translation, key points, catch-up, the answer to a question, and notes; all three every time |
| "This is me" | In room: mark, remove, move twice; captions, overlay, store, key points, catch-up, notes, export; Online | Works. Labels change on every turn at once, the overlay follows, Claude output says "你" / "我" for that speaker and "发言人 2" for the others, the export header and transcript say "Me". Online offers no such button and keeps its automatic "Me". Appearance: M4-D-01 |
| Key points in the meeting's language | Switch to English and back twice, counting requests | One extra Haiku request (1.2 s) the first time; switching back and forth afterwards costs nothing. See M4-D-04 |
| Keyboard | Up, Enter, Escape, T, End on the caption list during a live session; typing in the Ask field | Pass. The cursor starts on the newest sentence without scrolling; following continued (still at the live edge, no "Jump to live"); Enter explained, T translated, Escape left in two steps; letters typed into a field stay in the field |
| Search | "回滚", "纪", "postponed", in a meeting with notes, key points in two languages and translations | Pass. Hits are grouped "In the transcript / In the key points / In the notes"; one-character Chinese works |
| Upgrade from M3 | The M3 merge commit built in a scratch worktree; one directory with a live meeting, a replay, a translation and a bookmark (killed mid-session), one with a replay only; then the current build on each | Schema 4 to 6. Every count identical before and after (2 meetings, 7 turns, 10 sentences, 3 translations, 1 bookmark); settings kept; the old session's speaker has no "me" mark. The live-meeting directory shows no onboarding; the replay-only one does |
| Spot checks M1 to M3 | Replay, live mock in all three scenarios, translation toggle, overlay, speaker rename field, notes on Stop, export, saved-meeting view | Pass |

Automated check kept: one in `npm run test:e2e`, `--only "m4 pass"`, tagged M4-D-01 (KNOWN today).

Screenshots and tools are in the sessions' shared notes folder under `m4-test-evidence/`.

**States I could not reach, or reached only through fakes:** microphone "not asked" or denied; system audio denied; Claude not signed in; a real speech service accepting or refusing a key (local fake only); a recording as audio input in setup. None of these screens was seen with real state.

## 3. M3 regression

| M3 defect | Now | How it was observed |
|---|---|---|
| M3-D-01 `zh` against `zh-Hans` | Fixed | my e2e check passes; no button on the mock's Chinese turn |
| M3-D-02 last caption hidden at the end | Fixed | probe at 980 and 480 px: 0 px of captions below the view after the meeting ended |
| M3-D-03 Ask over the live edge | Fixed | Ask is a tab of the side region; the newest turn was never covered |
| M3-D-04 Catch me up pushes captions | Fixed | card is in the side region; caption viewport unchanged, 0 sentences moved |
| M3-D-05 bookmark shifts the turn | Fixed | star in the margin; 0 sentences moved |
| M3-D-06 narrow key-points sheet | Fixed | at 480 px the region is a sheet below the captions; the line being spoken stays visible (`13-layout-480.png`) |
| M3-D-07 stale card in the overlay | Fixed as far as seen | no old card in a later session's overlay |
| M3-D-08, D-09 overlay badge and lines | Fixed | `14-overlay.png`: badge clear of the pause button, the strip is filled |
| M3-D-10 idle and saved bars | Fixed | idle: Start, meeting type, title, Terms; saved meeting: status only |

Layout rule, all probes (Catch me up, bookmark, Ask open, a question, switching the region to Key points, translate, translate back, closing, end of meeting; at 980 px and the same from Catch me up to the tab switch plus the end at 480 px): the caption viewport never changed size, no finalized sentence changed position in the list, and the only on-screen shifts were the list following new text.

## 4. Onboarding as a new user

**Time to the first caption, no-account path.** Ten presses: Continue, Continue, Test, Test, Continue, choose "Try without an account", Continue, Continue, "Play the sample", Continue, "Start a meeting now". Waiting time the app adds: each audio test under 1 s, the Claude check 1.0 s, the sample about 12 s, first caption 3.0 s after Start. About 20 s of waiting in all. The seven steps hold roughly 640 words: skimmed, the path fits in 2 minutes; read in full by a non-native reader it is 4 to 5 minutes.

**The real path, honestly.** With a speech key already on the clipboard: about 3 minutes. Without one, the step that needs it offers no link, no recommendation and no price (M4-D-02), so the user leaves the app to choose a company, open an account, confirm an e-mail and find a key page: 5 to 15 minutes at best. If Claude is not signed in, the fix is a command pasted into Terminal, which a non-technical user will not manage alone (that screen was not reachable here).

**Copy read as a non-technical, non-native reader.**

| Where | Text | Problem |
|---|---|---|
| Speech service | "Cloud speech-to-text (Nova-3)", "(stt-rt-v6)", "(STT 3.7 Realtime)" | Model names mean nothing to the reader and are the only difference shown between four choices |
| Speech service | "Not yet tried on a real meeting" on three of four | Honest, but it tells the user three options are unproven without saying which one to pick |
| Speech service | "It needs an account with that service and its API key" | "API key" is never explained; no link to get one |
| Several | "Stand-in", "Working with a stand-in" | An unusual word; "sample captions" or "demo mode" would be understood |
| Ready, Settings | "Audio capture: the part of the app that listens is installed" | Internal detail; a user cannot act on it |
| Status badges | "Not checked", "Not set up", "Needs attention", "Stand-in", "Ready" | Five states; the difference between the first two needs the sentence beside it |
| Microphone and sound | "Your Mac calls this 'System Audio Recording'; your screen is not recorded." | Good: it answers the worry the system prompt creates |
| Claude | "Uses the Claude Code sign-in on this Mac… counts against your Claude plan limits" | Assumes the reader knows Claude Code and plans |
| Failed Start | "The speech service did not accept the API key" | Shown to someone who never entered a key (M4-D-06) |

**Claims without proof.** Two, both mild. The microphone test reports "Working: the microphone is delivering sound" within a second, without asking the user to speak: it proves the input is not silent, not that it hears them (M4-D-09). The sound check on the no-account path ends "Captions appear" after showing text that is not what was played (M4-D-03). Everything else is careful: system audio is "Not checked… Not confirmed yet" until sound was really captured, and Ready separates "Ready", "Working with a stand-in" and "Not ready yet".

## 5. Defects

### Medium

#### M4-D-01 A stylesheet merge error: "This is me" shows on every turn, and the key-points language switch has no selected state

- **Steps:** Start an In room or Hybrid session and wait for captions. Separately, open Key points and look at the 中 / EN switch.
- **Expected:** The button is invisible until its row is hovered or it has keyboard focus (its own comment says so); the selected language looks selected.
- **Actual:** Every turn header carries a grey "This is me" (or "Not me") button at full size all the time. Both language options look the same whichever is selected.
- **Cause:** `src/renderer/src/styles.css` line 2696: `.kp-lang-option[aria-pressed='true'] {` has no body and no closing brace. The browser nests the following `.speaker-me-button { … }` inside it, so neither rule applies. It arrived with the merge of the glossary and deferred-items workstreams (`98caed0` / `d2ee205`).
- **Evidence:** `19-this-is-me.png`; computed opacity 1 and no `.speaker-me-button` rule in the loaded sheet; both options `rgba(0,0,0,0)` on the same colour; e2e check tagged M4-D-01.

#### M4-D-02 The Speech service step leaves a new user with no way forward except the demo

- **Steps:** Fresh install, reach step 4.
- **Expected:** PRD 9 measures install to first live caption in under 2 minutes. The step should say which service to use and where to get its key.
- **Actual:** Four services distinguished by model names, three marked "Not yet tried on a real meeting", no recommendation, no link, no word on cost, and "API key" unexplained. The only path a new user can complete is "Try without an account", which shows scripted text.
- **Suspected component:** the Speech step of the setup page and the provider descriptions in `src/shared/settings.ts` (`STT_PROVIDERS`), which were written for Settings.
- **Evidence:** `03-speech.png`.

#### M4-D-03 On the no-account path the sound check plays one sentence and captions another

- **Steps:** Choose "Try without an account", go to Sound check, press "Play the sample".
- **Expected:** PRD 6.1: the user "sees it working".
- **Actual:** The Mac says "Welcome to Note Taker. This is a short sound check. If you can read these words on your screen, live captions are working." The step prints that sentence under "The sample says:", and the caption below reads "Good morning everyone, let us review the Kubernetes migration…". A line above explains that captions are sample text, but the spoken sentence promises the opposite of what the screen shows, and the step closes with "Captions appear."
- **Suspected component:** the Sound check step. With the stand-in, either do not play a sentence that makes that promise, or have the mock caption the sample's own words.
- **Evidence:** `05-soundcheck.png`.

### Low

| ID | Defect | Steps and evidence | Suspected place |
|---|---|---|---|
| M4-D-04 | The key-points language switch is missing until the tab is reopened | Open Key points before any exist and wait for the first update: no 中 / EN switch. Switch to Ask and back: it is there. Seen in a live In room session | `KeyPointsPanel.tsx`: the first snapshot pushed by an update lacks `meetingLang` |
| M4-D-05 | Adding a term that differs only in case silently replaces the saved one | With "Zanzibar = our billing platform…" saved, add "zanzibar = …": the list now says "zanzibar" with the new note. The spelling is what speech recognition is given | glossary add in the main process: ask, or keep the existing spelling |
| M4-D-06 | A Start with no key says the key was not accepted | New user, no key, press Start: "The speech service did not accept the API key". `08-start-no-key.png` | `lib/errors.ts`: one text for "missing" and "refused" |
| M4-D-07 | The side region is always there, and two of its tabs repeat buttons in the bar | At 980 px a 288 px column with the tabs "Key points / Catch me up / Ask" stays even when empty (29 % of the window), and "Catch me up" and "Ask" are also buttons in the bottom bar. `11-layout-980.png` | layout rework: collapse the empty region to its tab strip or a rail |
| M4-D-08 | Explain speaks of the reader in the third person | With "This is me" set, explaining my own sentence begins "说话人是在请对方说清楚…" and uses straight quotes around 周四; catch-up and notes say 你 / 我 | explain prompt: pass who the reader is, as the others do |
| M4-D-09 | The microphone test passes without the user speaking | "Working: the microphone is delivering sound" appears within a second in a quiet room | setup microphone test: ask for a few words and require a level |

## 6. Judgements

**PRD 5: is the screen still calm?** Calmer in behaviour than at M3, busier in furniture. The rule set after M3 holds: across twenty probes nothing was inserted into the captions, nothing covered the newest line and no finalized sentence moved. The bottom bar is compact again, bookmarks are a star in the margin, the silent-input hint stays out of the caption column. What now competes with the captions:

1. The "This is me" buttons on every turn (M4-D-01), which is a defect, not a design.
2. The permanent side column with its three tabs (M4-D-07). It makes the layout stable, at the price of a third of the window and a second set of the same commands.
3. A level meter beside the listening indicator that moves all the time. It is small and I would keep it, but it is the first thing on the screen that animates without being caption text.
4. "Terms" in the bar, before and during a session.

What I would cut or simplify: hide the side region completely until one of its three things is asked for; keep one way to reach Catch me up and Ask (the bar); move "Terms" into the title field's area before Start and out of the session bar.

**PRD 9: install to first live caption in under 2 minutes, without help?** On the no-account path yes, by a user who skims, and what they see is scripted text. On the real path no. The time goes to things outside the app (an account and a key with a speech company), and the app does not shorten them (M4-D-02). What I would change: recommend one service and link straight to its key page; put the sound check inside the microphone step so one press proves audio; move the Claude step after the first caption, since captions do not need it; cut Welcome and Languages to one screen. Seven steps is a lot to stand between a new user and one caption.

## 7. What could not be tested, and why

| Not tested | Why | 1-minute manual check |
|---|---|---|
| Setup with a permission not yet asked, or denied | Revoking or triggering macOS permissions was ruled out | On a Mac that never ran the app: step 3, press Test, answer the system prompt once with Allow and once with Don't Allow |
| Claude not signed in, inside setup | Signing out was ruled out | |
| A real speech service's answer to a key; the key checks of Speechmatics, Soniox, AssemblyAI | No keys; only Deepgram against a local fake | Paste a real key at step 4 and press "Save and check" |
| Terms in the requests of the other three providers | Only the Deepgram adapter was run against a fake; the others have unit tests | |
| Whether the glossary improves real recognition | Needs a real speech service | |
| Glossary changes in the middle of a session; the 50-term limit per meeting; "Add these lines", "Replace the glossary…" and Copy in the import box | Not exercised (import was run through the command) | Add a term during a meeting and translate the next sentence that uses it |
| "This is me" in Hybrid | Only In room was run | |
| The hint variants for a muted microphone and for "samples but nothing loud"; the hint on a narrow window and as an overlay badge | Only the system-audio variant occurred | Mute the input device, start In room, wait 10 s |
| The "explain the latest sentence" hotkey; real key presses for any hotkey; physical mouse on captions | Unset by default; needs Accessibility; DOM events used | |
| Key points in the meeting's language over a long meeting (one extra request per update while it is shown) | Run for one update | |
| Carried over: screen-share exclusion, overlay over a full-screen app, real speech, long real meetings, VoiceOver, Windows, the packaged app, M2-D-07 | Unchanged reasons | See the M2 and M3 reports |

## Triage (master session, 2026-12-01)

| Item | Decision | Owner |
|---|---|---|
| M4-D-01 stylesheet merge error | Fixed by the master session (restored the lost rule body) | done |
| M4-D-02, D-03, D-06, D-09, the copy problems in section 4, and the length of onboarding | Fix now. Recommend one speech service with a link to its key page; explain "API key" in one sentence; no model names; the no-account sound check captions what it plays; shorter flow: Welcome and Languages on one screen, sound check inside the audio step, Claude after the first caption | onboarding session |
| M4-D-07 and "Terms" in the bar | Fix now: the side region is hidden until one of its views is asked for; one way to reach Catch me up and Ask; Terms moves out of the session bar | caption UI session |
| M4-D-04, D-05, D-08 | Fix now | key points session |
| Level meter animating beside the listening indicator | Keep, as the tester suggests | none |

### Triage follow-up (master session, 2026-12-05)

All triaged items are fixed and merged into `main`: D-01 (master), D-04, D-05, D-08 (key points session), D-02, D-03, D-06, D-09 and the shorter flow (onboarding branch), D-07 and Terms out of the session bar (caption UI branch). The last two branches were finished and merged by the master session after their sessions stopped. On the merged tree: 1211 unit tests, typecheck, and 62 end-to-end checks pass (one overlay check was updated to the new no-key wording from D-06).
