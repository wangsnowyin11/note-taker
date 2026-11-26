# Renderer (workstream E): the full window

The M1 caption UI. Sandboxed: its only capability is `window.noteTaker`, read through
`useApi()` so tests can pass a fake.

```
src/
  main.tsx              entry: ApiProvider + App + styles.css
  App.tsx               shell: top bar, views (live / meetings / meeting / settings), bottom bar, shortcuts
  features.ts           flags for the reserved M2 / M3 places
  state/
    transcript.ts       pure reducer: AppEvent + hydration -> one meeting's turns   (test/rendererState.test.ts)
    app.ts              session snapshot + the live meeting's transcript
  components/
    CaptionList.tsx     virtualized list, follow / pause / jump to live
    TurnRow.tsx         one turn: label, time, translate slot, sentences, in-progress line
    SpeakerLabel.tsx    coloured label with inline rename
    SessionBar.tsx      Start (scenario, title) / Stop, assist slot, listening indicator
    ErrorBanner.tsx     explanation and next step for a SessionError
    SettingsView.tsx    languages, default scenario, keep raw audio, write-only API keys
    MeetingsView.tsx    past meetings, delete with confirmation
    MeetingTranscript.tsx  a saved meeting, read-only, in the same CaptionList
    KeyPointsPanel.tsx  empty shell of the M3 side panel
  lib/                  text, time, speaker colours, language lists, error copy, provider key ids
```

## Rules this code keeps

- **Finalized text never moves.** Rows are in normal flow; text only grows at the end of a turn.
  The in-progress line differs from finalized text in colour only (same font, size, weight), so
  finalizing changes no geometry. A `TurnView` keeps its object identity until that turn changes,
  so other rows do not re-render.
- **Follow / pause.** While following, the list is pinned to the bottom in the same frame as each
  change. Any upward scroll pauses it at once; scrolling back to the bottom, the "Jump to live"
  button, End or Cmd+Down resumes. Focus changes never scroll the list (`preventScroll`).
- **No English tests.** Separators between sentences are chosen from the characters, the translate
  slot from `sameLang(turn.sourceLang, preferredLang)`, language lists from data in `lib/langs.ts`.
- **Idempotent state.** Every reducer action can be applied twice. Text for a turn that has not
  been seen yet (reload mid-session) is held until the turn arrives.

## Where later phases go

| Feature | Place | Today |
|---|---|---|
| M2 translate button | `.turn-slot` at the right of each turn header (`TurnRow.tsx`) | fixed-width empty slot; `FEATURES.translateButton` shows a disabled button |
| M3 key points | `KeyPointsPanel` to the right of the captions (`App.tsx`) | not rendered; `FEATURES.keyPointsPanel` shows the collapsible shell |
| M3 Catch me up / Ask | `.session-bar-slot` in the bottom bar (`SessionBar.tsx`) | empty |
| M3 explain a sentence | each sentence is a `span.sentence[data-utterance-id]` | no handler |

Opening the key-points panel narrows the caption column, which re-wraps caption text once. If that
is not acceptable in M3, give the caption column a fixed width instead of `flex: 1`.

## Keyboard

Cmd+, Settings · Escape back from Settings or a saved transcript · End or Cmd+Down jump to live ·
Enter / Escape in a speaker name save / cancel. Every control is a native button, input or select.
