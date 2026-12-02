# M4 workstream C: the items deferred from the M3 test pass

Status: 2026-11-29. Four things the [M3 test report](../m3/test-report.md) (section 6 and the
triage) left for M4. Code is in `apps/desktop`; every edit outside the new files is in a block
marked `M4`.

## 1. Key points in the meeting's language

PRD 6.3: "Shown in the preferred language, with a panel-level switch to the meeting's language."

- **What the reader sees.** A two-button switch at the top of the key-points panel, labelled like
  a turn's translate button (中 / EN) and named in full for a screen reader. It is there only when
  the meeting was held in another language than the reader's (`sameLang`, so `zh` and `zh-Hans` are
  one language and show no switch) and there is at least one key point. Switching keeps every item
  where it is: the same ids in the same order, the texts swap, nothing is marked as new, and an
  item still opens its source sentence. Live meetings and saved meetings both have it.
- **It is a rendering, not a second summary.** The key points are summarized once, in the reader's
  language. The other language is a translation of those items by a small fast model
  (`claude-haiku-5-5`, thinking off), one line per item, with the sentences the item was written
  from sent along (`said: …`) when they were spoken in the target language, so the meeting's own
  words come back ("invoicing", not a new translation of 开票). Code:
  `src/main/insights/keyPointsRendering.ts` (plan, prompt, parser; pure) and
  `InsightsService.render`.
- **Lazy.** Nothing is translated until a window switches (`keypoints.setView`). With the panel on
  the reader's language, a meeting costs exactly what it did before.
- **Cached.** The rendering is its own row of the `keypoints` table (the table is keyed by
  language). Switching back and forth, reopening the meeting or restarting the app asks for nothing.
- **In step while it shows.** After each key-points update, if some window shows the meeting's
  language, only the items that are new or were reworded are translated (one small request); a
  removed item, a changed owner or a new order needs no request. A stored rendering records what it
  was made from (`state.rendering`: the source language and a fingerprint of each item's source
  text), which is how "what changed" is known after a restart too.
- **Never both when one is viewed.** The summarizer only ever runs in the reader's language. The
  meeting's language adds one translation request per update, and only while a window shows it;
  when the last such window switches back or closes the panel it stops, and the stored rendering
  simply falls behind until it is shown again (it then catches up with one request).
- **Which language is "the meeting's".** The meeting's source-language setting; for a meeting with
  detected languages (`auto`), the language most of its sentences are in.
- **Failures.** A failed translation leaves both stored states alone and shows in the panel (only
  in windows on that view) with "Try again". An answer with some lines missing is used: those
  items stay in the reader's language for now and are asked for again at the next pass.
- **Contract (additive).** Command `keypoints.setView { meetingId, view: 'preferred' | 'meeting' }`
  (API `insights.setKeyPointsView`); `KeyPointsSnapshot.meetingLang` and `.view`; an optional
  `view: 'meeting'` on `keypoints.updated`, `keypoints.status` and `keypoints.failed` (a window on
  the reader's language ignores those); `KeyPointsState.rendering` (bookkeeping, like `cursor`).
- **Known limits.** The rendering is also what the search index and "the first stored key points"
  fallbacks of Ask and notes can pick up: it is the same content, so that is harmless. If the
  reader later makes the meeting's language their own, that row becomes the base the summarizer
  continues from. Fake-backend e2e only proves the mechanics; the translation quality was looked at
  in the real-model run below.

## 2. The transcript from the keyboard

- **Sentence cursor.** With the caption list focused (it was already a tab stop), Up and Down move
  a cursor from one finished sentence to the next, across turns. The first press puts it on the
  newest sentence in view and scrolls nothing, so following the live edge goes on; moving up out of
  view scrolls, which pauses following exactly as scrolling by hand does (the same scroll handler),
  and "Jump to live" / End work as before.
- **Keys on the sentence.** Enter or E explains it (at once: the 220 ms wait of a click exists only
  to tell a click from a double-click). T presses the turn's own translate button, so it is the same
  path as a click and does nothing for a turn already in the reader's language. Escape leaves:
  the first Escape closes an open explanation, the next removes the cursor, and only one after that
  reaches the page. Keys with Cmd, Ctrl or Alt, and keys pressed on a button or field inside the
  list, are not touched (Cmd+Down is still "jump to live").
- **Why the focus stays on the list.** Rows of a virtualized list come and go, so a sentence that
  held the focus could vanish with it. The cursor is a class on the sentence (`sentence-cursor`,
  paint only, shown while the list has the focus), and a hidden live line reads the sentence out
  with its speaker. The list describes its keys through `aria-describedby`.
- **Popover for a screen reader.** It is a non-modal dialog named "Explanation of: …", described by
  the explanation text (announced when complete), with a hidden "Press Escape to close".
- **Global hotkey.** `explainLatest` ("Explain the latest sentence") is defined like the others
  (Settings > Shortcuts lists it) and is **unset by default**, so it takes no key combination until
  the user chooses one. It brings the full window to the live view and explains the newest finished
  sentence; the keyboard is then on that sentence.
- **Mouse behaviour is unchanged**: `TurnRow` was not edited; the click path, the selection chip and
  the hover underline are as they were (checked by unit and e2e tests).
- Not done: Explain is still not in the compact overlay (a decision of M3); VoiceOver itself was not
  run, the labels were checked in the DOM only.

## 3. Search over notes and key points

- **Index.** Migration 5 adds `search_docs` (one row per line of notes and per key-point item, per
  language) with the same trigram FTS index as the transcript. The rows are derived data:
  `putNotes` and `putKeyPoints` rewrite the rows of that meeting, kind and language in the same
  transaction; they go with the meeting (`ON DELETE CASCADE`, and the FTS index follows through a
  delete trigger). Existing meetings are filled in by the migration step itself
  (`Store.rebuildSearchDocs`, run once inside the migration's transaction).
- **What is indexed.** Notes: each non-empty line that is not a heading, without Markdown markers
  and without the citation links (their text is a time). Key points: each item's text, with its
  list (point / decision / action item), whose it is (the speaker key: the name is resolved when
  searching, with the helper every prompt uses, so a rename and "This is me" show at the next
  search and the reader is "我" / "Me" as in the item's own language), and its first source sentence.
- **Query.** Unchanged rules: whitespace separates terms, every term must be in the same line or
  item, case-insensitive; a term shorter than three characters uses `LIKE` instead of the trigram
  index, so 开票 and 签 work as they do for transcripts.
- **Results** (`meetings.search`, additive fields `notes`, `keyPoints` and their totals on a
  group). In the list each meeting shows "In the transcript", "In the key points" and "In the
  notes" (the label appears only when a meeting has more than one kind), at most five of each with
  "and N more". A meeting can be found through its notes or key points alone.
- **Opening a hit.** A notes hit opens the meeting on its Notes tab. A key-point hit opens the
  transcript at the item's source sentence and highlights it (the same mechanism as every other
  "show this sentence"); an item without a source sentence opens the meeting.
- Limit: a rendering in the meeting's language is indexed too, so the same key point can be found
  in both languages (each hit says which).

## 4. Term consistency

The tester saw "invoicing" as 开票 in key points and notes and as 发票 in an explanation.

- **One path for terms, shared with the glossary (joined with workstream B at merge).** Every
  Claude feature gets its terms from `promptTerms(store, options)` in
  `src/main/llm/promptContext.ts` and puts them into its prompt with `termsBlock(terms)`:
  - `terms.glossary`: the user's glossary (the meeting's own terms first, then the global ones),
    all of it for a whole-meeting prompt, only the entries that occur for a prompt about a few
    sentences (`about`).
  - `terms.wording`: how this meeting's key points and stored translations already worded what
    the request is about, as pairs "what was said => what the reader saw". This is
    `usedRenderings()` in `src/main/insights/usedWording.ts`, now one input of the helper and
    called from nowhere else. No model is involved and no language is assumed: pairs are chosen by
    word overlap with the request's `focus`.
- **The user's glossary has priority, in three ways.** It comes first in the prompt
  (`<glossary>`, then `<wording_used>`). It is served first from the one budget (`maxChars`, the
  4,000 characters B set for whole-meeting prompts, 1,500 for catch-up): the wording gets what is
  left and never more than its own cap of 700 characters or 8 pairs. And a pair about a term the
  user defined with a note is left out, also when that glossary entry did not fit into the prompt,
  so a prompt never carries two renderings of one term; the block's own first line says the
  glossary wins. A term without a note says nothing about rendering, so the meeting's wording stays.
- **Who passes a focus.** Explain: the sentence and the selection. Ask: the question (it helps
  when the question uses the meeting's words). Catch me up: the minutes being summarized. Key
  points, notes and translation go through the same call without a focus and get the glossary
  alone: key points are where the wording is made, notes are written from the key points, and
  translation keeps its own consistency context (the sentences before, with the translations the
  reader saw) inside a one-second budget. Turning it on for any of them is one argument.
- **No parallel plumbing is left.** The `wording` parameters of the three prompt builders and the
  `usedWording` dependency of the two services are gone; `explainUserMessage`, `askUserMessage`
  and `buildCatchUpPrompt` take `terms`. The system prompts were not edited (B's `GLOSSARY_RULE`
  covers the glossary; the wording block explains itself in its first line).

## Verified with the real model (subscription, `claude-haiku-5-5`, three requests in all)

On the English sample meeting with the Simplified Chinese key points the real summarizer wrote in M3:

- **Rendering into the meeting's language**: one request, 14 texts sent (11 items and 3 deadlines),
  14 usable lines back, 3.0 s. Examples: 合同只卡开票部分，报表页面不涉及服务商 => "Contract only
  blocks invoicing; reporting pages don't involve the provider"; 向工程团队确认拆分是否需要在feature
  flag上额外开发 => "Confirm with engineering whether the split needs extra feature flag work";
  今天下午 => "This afternoon". The meeting's own words came back ("invoicing", "feature flag",
  "board review"); notes style was kept; nothing was added.
- **Term consistency**: Explain of "invoicing" in "Does that block the whole launch, or only the
  invoicing part?". With the wording block (5 pairs from the key points): "在这里，“invoicing”指的是
  开票功能…合同只卡住开票，报表页面不受影响。" Without it: "…指的是开具发票和向客户收费的环节…".
  The block moved the term to the one the key points use. One request each; a single comparison,
  not a measurement.
- Seen in that run: pairs are picked by shared words of four letters or more, so a pair that only
  shares common words ("launch", "that") can take part of the budget. It stays within 700
  characters; ranking puts the pairs with more shared words first.

## Things the master session should know at merge

- **Migration order.** 5 is the glossary's meeting column (workstream B, on main first, so it may
  already have run on a database); 6 is `search_docs` (this work). `SEARCH_DOCS_MIGRATION` is 6 and
  the backfill runs inside that migration's transaction. Tested: a database that already has 5
  upgrades to 6 with its glossary intact and its notes and key points searchable; a database from
  before both gets both in order; a new one ends at the same schema. A database that ran this
  branch's earlier numbering (search as 5) would not upgrade: that numbering only ever ran on
  throwaway test data.
- **Pinned lists that changed:** six hotkey actions (`test/hotkeys.test.ts`,
  `test/settings.test.ts`, the "hotkeys" e2e check), one more menu action (`explain-latest`), one
  more command (`keypoints.setView`).
- Files of other workstreams touched, each in a marked block: `store.ts` and `migrations.ts`
  (search rows), `assistant/prompts.ts` and `assistantService.ts` (the optional wording block),
  `Assistant.tsx` (explain-now for the keyboard, popover labels), `lib/assistantContext.tsx`,
  `MeetingsView.tsx` (grouped results), `notes/meetingActions.ts`, `shell.ts` (one method).

## Fixes from the M4 test pass (2026-12-01)

- **M4-D-04, the language switch missing until the tab is reopened.** A panel opened before any key
  points exist gets no snapshot (there is nothing stored), and the update that then arrives did not
  say what the meeting's language is. Fixed in the data path: every `keypoints.updated` event now
  carries `meetingLang` (the language, or null for "none"), for both views, and the panel's state
  takes it from any update of its meeting. `KeyPointsPanel` itself was not touched.
- **M4-D-05, a glossary term that differs only in capitals.** `glossary.add` on a term that is
  already saved edits that entry and says so (`updatedExisting`); the saved spelling is kept,
  because it is what speech recognition is given, and the response carries the spelling that was
  typed (`typedSpelling`) so the UI can offer it: "Updated the existing term “Zanzibar”. Its
  spelling was kept: it is what speech recognition is given. [Use “zanzibar” instead]". The
  button repeats the request with `replaceSpelling: true`. Same in Settings > Glossary and in a
  meeting's Terms. Also: adding a term again without a note no longer blanks the saved note.
- **M4-D-08, Explain in the third person about the reader, and straight quotes.** Explain now
  gets the `<reader>` line from the shared prompt-context helper (the "This is me" speaker, or the
  microphone speaker Online), as Ask, catch-up and notes do, and a `<said_by_reader>` line when the
  sentence being explained is the reader's own; the system prompt says to address that person as
  "you". Explanations for a language with full-width punctuation go through the shared normaliser
  as they stream, plus straight double quotes become “ ” in opening and closing order. Real model
  (4 Haiku requests): before the `<said_by_reader>` line the reader's own sentence still came
  back as "说话的人是在确认时间…"; with it: "你刚才问对方，“Thursday”是指这个星期四还是下周四。…你是
  在确认具体日期…". A phrase in a request addressed to the reader: "…说话人要求你在对外宣布之前通知
  销售团队…". Stored explanations from before the fix keep their old text.
