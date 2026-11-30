# Renderer (workstream E): the full window

The M1 caption UI. Sandboxed: its only capability is `window.noteTaker`, read through
`useApi()` so tests can pass a fake.

```
src/
  main.tsx              entry: ApiProvider + App + styles.css
  App.tsx               shell: top bar, views (live / meetings / meeting / settings), bottom bar, shortcuts
  features.ts           flags for the reserved M2 / M3 places
  state/
    transcript.ts       pure reducer: AppEvent + hydration -> one meeting's turns, their translations and
                        "Translate all" progress                                 (test/rendererState.test.ts)
    app.ts              session snapshot + the live meeting's transcript
    useLiveSession.ts   the hooks both windows share: session + transcript, settings, overlay visibility
  components/
    CaptionList.tsx     virtualized list, follow / pause / jump to live
    TurnRow.tsx         one turn: label, time, translate button, sentences (source or translation), in-progress line
    SpeakerLabel.tsx    coloured label with inline rename
    EditableTitle.tsx   meeting title renamed in place (top bar, meetings list, saved transcript)
    SessionBar.tsx      Start (scenario, title) / Stop, assist slot, listening indicator
    ErrorBanner.tsx     explanation and next step for a SessionError
    SettingsView.tsx    languages, default scenario, keep raw audio, Claude connection (status, test), write-only API keys
    MeetingsView.tsx    past meetings, delete with confirmation
    MeetingTranscript.tsx  a saved meeting, read-only, in the same CaptionList; "Translate all" bar
    KeyPointsPanel.tsx  empty shell of the M3 side panel
    OverlaySettings.tsx Settings > Overlay and Settings > Shortcuts (records a global hotkey)
  overlay/
    OverlayApp.tsx      the compact overlay window: the same page on `#overlay` (see main.tsx)
    overlay.css         its styles; dark in both appearances
  lib/                  text, time, speaker colours, language lists, error copy, provider key ids,
                        turnDisplay (what a turn shows: source or translation, per sentence),
                        captionZoom (View > Zoom), failures (plain messages for rejected commands)
```

## Rules this code keeps

- **Finalized text never moves.** Rows are in normal flow; text only grows at the end of a turn.
  The in-progress line differs from finalized text in colour only (same font, size, weight), so
  finalizing changes no geometry. A `TurnView` keeps its object identity until that turn changes,
  so other rows do not re-render.
- **A turn that changes height does not move the turns above it**, also at the live edge
  (`lib/followAnchor.ts`). New caption text scrolls the list; a turn switching between its original
  and its translation does not: if it got shorter, the room it gave up stays empty under the last
  line until new text fills it; if it got longer, the turns below it move down. Only the last turn
  growing is followed, because it is the live edge itself.
- **Follow / pause.** While following, the list is pinned to the bottom in the same frame as each
  change. Any upward scroll pauses it at once; scrolling back to the bottom, the "Jump to live"
  button, End or Cmd+Down resumes. Focus changes never scroll the list (`preventScroll`).
- **No English tests.** Separators between sentences are chosen from the characters, the translate
  slot from `sameLang(turn.sourceLang, preferredLang)`, language lists from data in `lib/langs.ts`.
- **Idempotent state.** Every reducer action can be applied twice. Text for a turn that has not
  been seen yet (reload mid-session) is held until the turn arrives.

- **The window never grows with its content.** `.app` has one `minmax(0, 1fr)` column; a long
  title is cut with an ellipsis, the bottom bar wraps, and the listening indicator and Settings
  stay on screen down to the 480 px minimum (checked by `npm run test:e2e`).
- **No transport text.** A rejected command is shown through `failureMessage()`: the action that
  failed plus a reason the user can act on, never "Error invoking remote method …".
- **Confirmations open with the focus on Cancel**, and Escape answers the question it is in
  (a rename, a confirmation, the privacy note) before it leaves a page.

## The compact overlay

One page, two views. The main process opens a second, frameless always-on-top window on
`index.html#overlay`; `main.tsx` renders `OverlayApp` there instead of `App`. Both use
`useLiveSession`, so they read the same event stream through the same reducer and catch up the
same way, and both render turns with the same `TurnRow`: whatever a turn row shows (the M2
translate button) appears in the overlay too. The overlay keeps the last three turns, anchored to
the bottom, under a slim bar with the listening indicator and its controls. "Pause" freezes the
lines on screen for reading; it never stops listening. A turn that does not fit whole is left out
rather than cut through its header (`overlay/overlayFit.ts`). "Background opacity" fades only the
strip's background: the window is transparent, and the bar and each turn keep a backing of at
least 88 % (`TEXT_BACKING_MIN_ALPHA`), so text contrast does not depend on what is behind it. A
session that ended in an error says why in the strip, with a button that opens the full window on
the place to fix it. Opacity, click-through and capture
exclusion are window properties applied by the main process (`src/main/overlay`); text size is a
CSS variable set here from the settings.

## Where later phases go

| Feature | Place | Today |
|---|---|---|
| M2 translate button | `.turn-slot` at the right of each turn header (`TurnRow.tsx`) | **built (M2-F)**, see "Translation" below |
| M3 key points | `KeyPointsPanel` to the right of the captions (`App.tsx`) | not rendered; `FEATURES.keyPointsPanel` shows the collapsible shell |
| M3 Catch me up / Ask | `.session-bar-slot` in the bottom bar (`SessionBar.tsx`); in the overlay, `.overlay-slot` in its bar (`OverlayApp.tsx`) | empty |
| M3 explain a sentence | each sentence is a `span.sentence[data-utterance-id]` | no handler |

Opening the key-points panel narrows the caption column, which re-wraps caption text once. If that
is not acceptable in M3, give the caption column a fixed width instead of `flex: 1`.

## Translation (M2-F)

- **One language at a time.** `turnDisplay(view, preferredLang)` decides what a turn shows from
  `turn.displayLang` and the translations in the view. A sentence is shown either in the source or
  in the translation, never both. While a translation is on its way, a sentence keeps its original
  in the grey in-progress style (`.sentence-waiting`, state `waiting`) until its own translation
  starts to arrive, so the turn never collapses and, in a turn kept in translation, a new sentence
  is never finished source text that is then rewritten. A sentence whose translation failed is
  finished source text (state `failed`) with "Try again". The in-progress line is always source
  language.
- **The button** is in the slot of every turn where `!sameLang(turn.sourceLang, preferredLang)`,
  labelled with the language a click switches to (`langBadge`: "中", or "EN" for the way back).
  It follows what the reader sees (`TurnDisplay.reads`): after a translation failed completely the
  turn shows its original, so the button offers the translation again and a click retries.
  Nothing tests for a particular language.
- **`TurnRow` needs nothing from its parent for this.** It sends `translation.setDisplayLang` /
  `translation.request` itself through `useApi()` and renders what the reducer put in `view`, so the
  overlay can reuse it as it is, as long as it feeds events through `transcriptReducer` and is
  inside `ApiProvider`.
- **The view changes when main says so** (`turn.displayLang`), like a rename: every window agrees.
- **Changing "my language" never translates anything**: main puts every translated turn back to
  its original first, and the buttons then offer the new language.
- **A turn in translated view with sentences nobody is translating** (after a restart in the
  middle of a turn) asks for them itself 150 ms after it is rendered; rows are virtualized, so that
  only happens for turns the user scrolls to. A failure is never retried by itself: the turn shows
  the message and "Try again".
- **Translation events are idempotent.** Deltas carry an `offset`; a repeat changes nothing, a gap
  waits for the final delta, which carries the whole text.
- **In the overlay** the same row and button are used. The strip has a fixed window size and is
  anchored to the bottom, so streaming text cannot resize it or move the newest line; a long turn
  loses its top (and with it its button) first, which is what the hotkey is for. While captions are
  paused the frozen lines keep their text but take each turn's language and translations from the
  live state (`OverlayApp.tsx`), so the button and the hotkey still work during a pause.
- **Scroll.** A toggled turn is in view with its header visible, so the virtualizer does not adjust
  the scroll position: turns above stay put, turns below move by the turn's change in height.
  While following a live session the list stays pinned to the newest line, as for any new text.

## Explain and Ask (M3)

- `components/Assistant.tsx` (`AssistantLayer`) wraps the main area of the full window. It owns
  the explain popover and the selection chip and provides `lib/assistantContext`: a turn row
  inside it reports plain clicks on sentences and marks the sentence an Ask citation points at.
  A window without the layer (the compact overlay) has neither; its rows are unchanged.
- A click explains after `CLICK_SETTLE_MS` unless a double-click or a selection follows; a
  selection inside one sentence shows the "Explain" chip. The popover is `position: fixed`, so
  caption text never moves; Escape and a click elsewhere close it.
- `components/AskPanel.tsx` is the Ask box in the bottom bar's assist slot and its panel. A
  citation calls `onCite`; the app passes it down as `focus`, `CaptionList` scrolls that turn into
  view (and stops following), and the row marks the sentence for a moment.
- `state/assistant.ts` has both pure reducers (`explainReducer`, `askReducer`); `lib/askText.ts`
  splits an answer into text and citations.

## Keyboard

Cmd+, Settings (app menu "Settings…"; the menu reaches the page through `menu.subscribe`) ·
Cmd+Plus / Cmd+- / Cmd+0 caption text size (View menu; captions only, remembered) ·
Escape back from Settings (also from inside a field) or a saved transcript · End or Cmd+Down jump
to live · Enter / Escape in a speaker name save / cancel. Every control is a native button, input
or select. After Stop the focus moves to Start.
