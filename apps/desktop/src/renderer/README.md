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
    insights.ts         pure reducer: key points and the catch-up card of one meeting  (test/insightsState.test.ts)
    useInsights.ts      the hook around it: the `keypoints.open` subscription, catch-up, refresh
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
    KeyPointsPanel.tsx  the key-points side panel: per-speaker bullets, decisions, action items (M3-H)
    CatchUp.tsx         the "Catch me up" button and its card (full window and overlay) (M3-H)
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
  title is cut with an ellipsis, the bottom bar stays one row, and the listening indicator and Settings
  stay on screen down to the 480 px minimum (checked by `npm run test:e2e`).
- **Nothing is inserted into the caption flow, and nothing is drawn over the line being spoken**
  (M3 layout pass, M3-D-02 to D-10). The caption column holds the captions and nothing else. Key
  points, the catch-up summary and Ask are the tabs of one side region (`SideRegion.tsx`), one at a
  time; the "meeting has ended" line with its Notes button sits in that region's strip; a bookmark
  is a star in the turn's left margin (absolutely positioned, zero height). On a window of 800 px
  or wider the region is a column whose width is reserved whether it is open or not
  (`clamp(288px, 100% - 760px, 360px)`; captions are at most 760 px wide anyway), so opening it
  re-wraps nothing. Narrower, it is a 36 px strip of tabs under the captions that opens upward
  into a sheet of fixed height (`clamp(120px, 46%, 300px)`); the caption list ends above it and
  stays at its newest line. The e2e check "layout: … move no finished sentence" watches every
  sentence while all of this is opened during a running replay.
- **The bottom bar** (`SessionBar.tsx`): idle, only what starts a meeting (the title field from
  800 px); in session Stop, Bookmark, Catch me up, Ask, status (below 800 px the last two are the
  tabs of the strip right above the bar; below 560 px the bookmark is its star and the elapsed
  time is dropped); on a saved meeting's page no session controls at all.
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

## After the meeting (M3)

- **Bookmarks.** `BookmarkButton` (bottom bar while a session runs, and the overlay's bar) and the
  global hotkey both go through `bookmarks.add`; the list comes back as `bookmarks.changed` on the
  `ui` channel, so every window shows the same markers. `CaptionList` draws a marker above the turn
  a bookmark falls in (`nearestTurnId`), without touching `TurnRow`. Labels are edited in the
  meeting's Bookmarks tab.
- **Notes.** `NotesPanel` shows a meeting's notes per language: written on request, or by
  themselves when a live meeting ends (Settings > Notes). Text streams in through `notes.progress`
  (each event carries the complete text so far, so applying one twice changes nothing).
  `lib/markdown.ts` reads the Markdown into a tree and `Markdown.tsx` renders it: no HTML is ever
  produced from the model's text. A citation is a link `[12:34](#u-<sentence>)`; it renders as a
  button that switches to the transcript and points at that sentence (`CaptionList`'s `focus` prop).
- **Search.** The box on the Meetings page calls `meetings.search`; results are grouped by meeting
  with the places to highlight already computed in the main process (`makeSnippet`), and a result
  opens the saved transcript at its sentence.
- State is in `state/afterMeeting.ts` (two small pure reducers and their hooks), apart from the
  transcript reducer.

## Where later phases go

| Feature | Place | Today |
|---|---|---|
| M2 translate button | `.turn-slot` at the right of each turn header (`TurnRow.tsx`) | **built (M2-F)**, see "Translation" below |
| M3 key points | `KeyPointsPanel` to the right of the captions (`App.tsx`, and `MeetingTranscript.tsx` for a saved meeting) | **built (M3-H)**, see "Key points and Catch me up" below |
| M3 Catch me up / Ask | `.session-bar-slot` in the bottom bar (`SessionBar.tsx`, prop `assist`); in the overlay, `.overlay-slot` in its bar (`OverlayApp.tsx`) | **Catch me up built (M3-H)**; Ask goes next to it in the `assist` fragment in `App.tsx` |
| M3 explain a sentence | each sentence is a `span.sentence[data-utterance-id]` | no handler |

Opening the key-points panel narrows the caption column on a wide window, which re-wraps caption
text once. Below 860 px the panel is a sheet over the captions and nothing re-wraps.

## Key points and Catch me up (M3-H)

- **State.** `state/insights.ts` holds one meeting's key points and its catch-up card, built from
  the `keypoints.*` and `catchup.*` events plus snapshots (`keypoints.open`, `meetings.get`). Every
  action is idempotent; an older state never replaces a newer one; `fresh` names exactly the items
  the last update added or reworded, and an unchanged item keeps its object, so its row is not
  re-rendered. `useInsights(api, meetingId, panelOpen)` wraps it for the full window, the saved
  transcript and the overlay.
- **The panel is the cost switch.** Only while `panelOpen` is true does a window hold the
  `keypoints.open` subscription that lets the main process summarize a running meeting. The full
  window passes "open and on the live view", so a panel nobody can see costs nothing. Collapsed by
  default, in every window, at every launch.
- **Nothing reshuffles.** Items are drawn in the order of the state, and the state only appends
  (the main process applies the model's changes as a patch; ids never change or get reused). A new
  or reworded item fades in where it stands (`data-fresh`, paint only). A new item in an upper
  section does push the sections below it down by its height: that is inherent in grouping by
  speaker, and the panel's own scroll position is not touched.
- **Layout.** The panel is the "Key points" tab of the side region (see "Nothing is inserted into
  the caption flow" above). The summarizer is wanted only while that tab shows, not while the
  region is open on Catch me up or Ask.
- **Showing a source sentence.** `CaptionList` takes `focus={{ utteranceId, nonce }}`: it scrolls to
  that sentence, stops following the live edge (as a scroll up by hand does), and adds the class
  `sentence-focus` to the `span.sentence` for about two seconds. `TurnRow` is not involved. Key
  points, catch-up bullets, and later Ask citations or search hits can all use it.
- **The catch-up card** is a block in the flow at the top of the caption column, never an overlay:
  it takes its height from the top of the list, and the list stays pinned to the newest line, so the
  line being read does not move and is never covered. It stays until dismissed or replaced; a
  summary still being written is cancelled by dismissing it. In the full window a bullet is a button
  to its source sentence.
- **In the overlay** the strip is too small for a card, so the window grows by a fixed 150 px
  (`OVERLAY_CARD_HEIGHT`: a header and five lines) while a card is shown. It grows upward (the main
  process moves the top edge; downward only if the strip is at the top of the screen), and the
  captions are anchored to the bottom, so the caption lines stay where they are on screen. The card
  is drawn only after the window has grown, the height is fixed so streaming text causes no further
  resizing (a longer summary scrolls inside the card), dismissing gives the room back, and the grown
  size is never saved as the overlay's size. Bullets are plain text there (no transcript to jump to).
- **Not built: the panel-level switch to the meeting's language.** It is a second rendering of the
  state by the model (TECH_DESIGN 3.5), so it is not cheap: it would double the cost of every update
  while it is on. Left out; the store already keys key points by language, so it can be added.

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
  inside it reports plain clicks on sentences.
  A window without the layer (the compact overlay) has neither; its rows are unchanged.
- A click explains after `CLICK_SETTLE_MS` unless a double-click or a selection follows; a
  selection inside one sentence shows the "Explain" chip. The popover is `position: fixed`, so
  caption text never moves; Escape and a click elsewhere close it.
- `components/AskPanel.tsx` is the "Ask" tab of the side region: the meeting's questions and
  answers with the question box under them (the bar's "Ask" button opens the tab and focuses the
  box). It stays mounted while another tab shows. A citation calls `onCite`, which uses the same
  "showing a source sentence" mechanism as key points (`focus` on `CaptionList`).
- `state/assistant.ts` has both pure reducers (`explainReducer`, `askReducer`); `lib/askText.ts`
  splits an answer into text and citations.

## Keyboard

Cmd+, Settings (app menu "Settings…"; the menu reaches the page through `menu.subscribe`) ·
Cmd+Plus / Cmd+- / Cmd+0 caption text size (View menu; captions only, remembered) ·
Escape back from Settings (also from inside a field) or a saved transcript · End or Cmd+Down jump
to live · Enter / Escape in a speaker name save / cancel. Every control is a native button, input
or select. After Stop the focus moves to Start.
