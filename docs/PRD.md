# Meeting Note Taker — PRD and User Workflow

Status: draft for review · 2026-11-26

## 1. Problem

In English-language meetings, a non-native speaker often misses what was said or understands it too late to respond. Once a sentence is missed, there is no way to get it back without interrupting the meeting.

## 2. Target user

- **Initial user:** you — a Chinese native speaker working in English meetings, on a Mac.
- **Later:** any non-native speaker in meetings held in a language they are less fluent in. The product must be easy to onboard (install, grant permission, press Start).

## 3. Goals and non-goals

**Goals**

1. Read what is being said, as it is said, with speaker labels (the core feature).
2. Switch any person's talk into your preferred language with one small button, without cluttering the captions.
3. Recover quickly after losing the thread ("what did I just miss?").
4. Leave the meeting with a usable record: transcript, per-person key points, decisions, action items.
5. Work with any meeting app, and in in-person rooms, without a bot joining the call.

**Non-goals (for now)**

- A meeting bot that joins calls as a participant.
- Mobile app. Windows app (required for the product version in M5, not before).
- Team features (shared workspaces, shared notes, CRM integrations).
- Speaking help (suggesting what to say). Possible later.
- Fully offline / on-device processing.

## 4. Meeting scenarios

| Scenario | Audio source | How speakers are told apart |
|---|---|---|
| **Online** — you join Zoom/Meet/Teams on your Mac | System audio (others) + microphone (you) | Mic channel = "Me"; system audio is split by voice into Speaker 1, 2, … |
| **In-person** — everyone in one room | Microphone only | All voices split by voice |
| **Hybrid** — you are in the room, the meeting link is open on your Mac for remote people | Microphone (room) + system audio (remote people) | Both channels split by voice; echo of remote voices picked up by the mic is removed |

The user picks the scenario with one control at start ("Online / In room / Hybrid"); the app pre-selects a sensible default from whether a meeting app is producing audio.

## 5. Design principle: one primary thing, the rest on demand

You asked for all features without the screen becoming overwhelming. The rule:

- **Always visible:** live captions in the language spoken. Nothing else competes with them. Translation is never shown underneath the original; a turn shows one language at a time.
- **One keystroke or click away:** translation, key points, catch-up, explanations.
- **Nothing moves unless it has to:** finalized text never rewrites itself; only the current in-progress line changes.

## 6. User workflow

### 6.1 First run (onboarding, target under 2 minutes)

1. Install and open the app.
2. Three-step setup: grant microphone permission → grant system-audio permission → choose "my language" (default: Simplified Chinese).
3. A 10-second sound check plays a sample clip and shows it being captioned and translated, so the user sees it working before a real meeting.
4. (Personal build only) paste API keys once. In the product version this step is replaced by sign-in.

### 6.2 Before a meeting

1. Open the app (menu bar icon or global hotkey).
2. Optional: give the meeting a title, pick the scenario, add expected names and jargon (improves recognition of names and project terms).
3. Press **Start**. A visible "listening" indicator stays on for the whole session.

### 6.3 During a meeting

Two view modes, switchable at any time:

**A. Compact overlay (default while in a video call)**
A small always-on-top strip, like subtitles: the last 2–3 lines with speaker label, each with the same small translate button as the full window. Sits over or under the meeting window. Has three small controls: Catch me up, expand to full view, pause.

**B. Full window**

```
┌──────────────────────────────────────────────┬──────────────────────┐
│ Live captions                                │ Key points  (toggle) │
│                                              │                      │
│ Sarah  10:02                           [中]  │ Sarah                │
│ We need to move the launch to Q2 because     │ • Wants launch moved │
│ the vendor contract is not signed yet.       │   to Q2 (vendor)     │
│                                              │                      │
│ Priya  10:02                           [EN]  │ David                │
│ 我同意,不过我们得先通知销售团队。                  │ • Worried about      │
│                                              │   board review date  │
│ David  10:03                           [中]  │                      │
│ I'm worried that pushes us past the board    │ Decisions / Actions  │
│ review …  (in progress, grey)                │ • (none yet)         │
├──────────────────────────────────────────────┴──────────────────────┤
│ [ Catch me up ] [ Ask… ]                               ● Listening   │
└─────────────────────────────────────────────────────────────────────┘
```

In the sketch, Priya's turn has been switched to Chinese; its button now offers to switch back to the original. Sarah's and David's turns are still in the original.

Features, in priority order:

| # | Feature | Behaviour |
|---|---|---|
| P0 | **Live captions** | Words appear as spoken (in-progress line in grey, then finalized). Speaker label and timestamp per turn. Auto-scrolls; scrolling up pauses auto-scroll and shows a "jump to live" button. |
| P0 | **Speaker labels** | "Me" for your mic. Others start as Speaker 1, 2…; click a label to rename once and it applies to the whole meeting. |
| P1 | **Translate a turn** | Each person's turn has a small button showing the preferred language (e.g. 中). Clicking it replaces that turn's text in place with the translation; clicking again switches back to the original. Never shown as a second line under the original. If the turn is still being spoken, it stays in the preferred language and new sentences appear translated as they finalize. A hotkey does the same for the most recent turn. The button is hidden when a turn is already in the preferred language. Translation runs when the button is clicked; whether that delay is acceptable is evaluated in real meetings at the end of M2, with background pre-translation as the fallback. |
| P1 | **Catch me up** | One button or hotkey: a 3–5 bullet Chinese summary of the last ~2 minutes, shown in a dismissible card. This is the direct answer to "I lost the thread." |
| P2 | **Rolling key points** | Side panel, collapsed by default in compact mode. Per-speaker bullets plus a running Decisions / Action items list, refreshed about once a minute. Shown in the preferred language, with a panel-level switch to the meeting's language. |
| P2 | **Explain on demand** | Click any sentence, or select a word or phrase, to get a short Chinese explanation (meaning, idiom, acronym, implied intent) using the surrounding conversation as context. |
| P2 | **Ask** | Free-text question about the meeting so far ("What did David say about the budget?"), answered in the user's language with links to the source lines. |
| P3 | **Bookmark** | Hotkey to mark "this moment matters"; shows up in the notes afterwards. |

### 6.4 After a meeting

1. Press **Stop**. Within about 30 seconds the app produces meeting notes: overall summary, key points per person, decisions, action items with owners, bookmarked moments — in English and/or Chinese.
2. The full transcript stays available: searchable, with speaker names and the same per-turn translate button (plus "translate all" for the saved transcript).
3. Export as Markdown or copy to clipboard. (Later: Google Docs, Notion.)
4. Meeting history list with search across past meetings.

## 7. Requirements

**Quality targets**

| Metric | Target |
|---|---|
| In-progress caption delay | under 0.5 s after the word is spoken |
| Finalized caption delay | under 1.5 s after the sentence ends |
| Translation delay | text starts appearing under 1 s after clicking the button; instant when switching back or re-opening a turn already translated |
| Key points refresh | every 60–90 s |
| Catch me up response | under 4 s |
| Recognition | handles varied English accents, cross-talk and domain jargon well enough that the gist is never lost |
| Session length | stable for 2-hour meetings |

**Privacy and consent**

- Audio is streamed to cloud services for transcription; text is sent to an LLM for translation and summaries. The app says so plainly during onboarding.
- Raw audio is not saved by default. A setting ("Keep raw audio for debugging") turns local saving on; the listening indicator shows when audio is being kept. Transcripts are stored locally on the Mac.
- The app shows a persistent "listening" indicator and a one-line reminder that recording or transcribing may require telling other participants, depending on company policy and local law.
- A meeting and all its data can be deleted in one action.

**Language**

- **P0:** every speaker is assumed to speak English; preferred language is Simplified Chinese.
- **Preferred language** is a user setting from day one, not hard-coded.
- **Source language is designed to vary later**, in three steps, without redesign:
  1. P0 — one fixed source language (English) for the whole meeting.
  2. Later — the user picks the meeting's source language at start.
  3. Later — mixed-language meetings: each turn carries its own detected language (e.g. one person speaks English, another Mandarin).
- Consequences already built into the design: every turn records the language it was spoken in; the translate button appears only when that language differs from the preferred language; key points and notes are always produced in the preferred language regardless of what was spoken.

## 8. Release phases

| Phase | What you can do at the end |
|---|---|
| **M0 — Spike** | Proof that system audio + mic capture works on your Mac and a comparison of 2–3 speech providers on your real meeting audio. |
| **M1 — Live captions** | Start a session in any online or in-person meeting and read live captions with speaker labels; transcript saved. |
| **M2 — Translation + overlay** | Per-turn translate button, compact overlay, hotkeys. |
| **M3 — Understanding** | Catch me up, rolling key points, explain, ask, post-meeting notes, export. |
| **M4 — Onboarding polish** | Guided first run, glossary, history search, hybrid-room echo handling, settings. |
| **M5 — Product** | Sign-in instead of API keys, backend, billing, signed and notarized installer, Windows version, more preferred languages, selectable and mixed source languages. |

## 9. Success measures

- You use it in most of your meetings for two weeks running.
- You report fewer moments of being lost, and Catch me up answers the question when you are.
- A new user gets from install to first live caption in under 2 minutes without help.

## 10. Decisions (answered 2026-11-26)

1. **Employer policy on third-party transcription:** assumed OK while there is a single user; to be revisited before the product phase (M5).
2. **Default target language:** Simplified Chinese.
3. **Raw audio:** a setting, off by default. When on, raw audio is kept locally for debugging (reproducing recognition problems, re-running the pipeline). It is deleted together with its meeting.
4. **Windows:** required for the product version (M5). Until then the app is Mac-only, but Mac-specific code is confined to the audio capture helper so Windows is an addition, not a rewrite.
