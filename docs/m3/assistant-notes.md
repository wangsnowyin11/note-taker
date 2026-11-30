# M3 assistant: Explain and Ask

Status: 2026-11-29 · workstream "Explain and Ask" · macOS 26.7, Electron 45.5 · Claude through
`LlmClient`, subscription backend (Agent SDK 0.3.332) · Explain: `claude-haiku-5-5`, Ask:
`claude-sonnet-5-5`. Requirements: [PRD 6.3](../PRD.md), [TECH_DESIGN 3.6](../TECH_DESIGN.md).
Code: `apps/desktop/src/main/assistant`, `src/renderer/src/components/Assistant.tsx` and
`AskPanel.tsx`, `src/renderer/src/state/assistant.ts`.

## 1. What was built

**Explain.** A short explanation, in the preferred language, of a sentence or of a word or phrase
inside it: what it means here, an idiom's meaning, what an acronym or piece of jargon is, what the
speaker is really saying when that is not obvious. The model gets the 10 sentences before and the
3 after (with speaker names), glossary terms that occur in them, and what to explain. The answer
streams into a popover and is stored per (utterance, selection, language) in the new
`explanations` table; opening it again needs no model.

**Ask.** A free-text question about the meeting on screen (live or saved), answered in the
preferred language from the transcript, with citations. The transcript is sent as numbered lines
`[n] Speaker: text`; the answer cites `[n]`, and the numbers are mapped back to sentences. Each
citation is a button: it scrolls the transcript to that sentence and marks it for a moment. The
model's first line is `FOUND` or `NOT_FOUND` (never shown): a `NOT_FOUND` answer is one sentence
saying it was not mentioned in the meeting, stored with no citations. Questions and answers are
kept per meeting in the new `asks` table and shown as a short history in the panel.

## 2. Interaction design

The caption text already has three uses: reading, selecting to copy, and (in the header, not in
the text) the translate button and the speaker label. Explain was added so that none of them
changes:

- **A plain click on a finished sentence explains that sentence.** The click waits 220 ms first;
  a double-click or a selection cancels it. So selecting a word by double-click, or dragging to
  select, never opens anything. On hover a sentence gets a dotted underline (no layout change) as
  the sign that it can be clicked. The in-progress grey line and sentences still waiting for
  their translation are not clickable.
- **Selecting a word or phrase inside one sentence shows a small "Explain" chip** above the
  selection. Pressing it explains the phrase as used in its sentence; the selection stays, so it
  can still be copied. A selection that spans sentences is for copying and shows no chip.
- **The popover** is in a fixed layer of its own, so it cannot move any caption text. It sits
  above the sentence when there is room (the newest text is below), otherwise under it, never on
  the sentence itself, follows the sentence when the list scrolls, and closes on Escape (which
  then does nothing else), on a click elsewhere, or when the sentence leaves the list. Closing it
  while the answer streams cancels the request.
- **Not in the compact overlay.** Decision: the strip is a few lines tall, a popover would cover
  the captions it exists to show, and with click-through on nothing in it can be clicked at all.
  The overlay's rows render exactly as before; "expand" opens the full window, where Explain is.
- **Ask** is a box in the bottom bar's assist area, enabled when a meeting with captions is on
  screen. Enter asks; the panel opens above the bar with the question, the answer as it streams,
  and earlier questions of that meeting. The panel stays open while the user clicks citations and
  reads the transcript; it closes with its button or Escape. One question at a time.

Known gap: there is no keyboard way to explain a sentence (the chip and the popover are reachable
and closable by keyboard, selecting text with the keyboard works where the text can take a caret,
which caption text cannot). Ask is fully usable from the keyboard.

## 3. Contract and storage (additive)

- Commands: `assistant.explain`, `assistant.ask`, `assistant.cancel`, `assistant.askHistory`
  (the hydration for a meeting's questions). Events: `explain.delta`, `ask.delta` (the last one
  carries the stored entry), `assistant.failed`. All in blocks marked "M3 assistant" in
  `src/shared` (`assistant.ts` is new), `preload/api.ts`, `ipc/validate.ts`, `ipc/handlers.ts`,
  `main/index.ts`, `App.tsx`, `SessionBar.tsx` (the assist slot now takes content), `styles.css`.
- Store: migration 3 adds `explanations (utterance_id, selection, lang, text, created_at)` and
  `asks (id, meeting_id, question, lang, answer, citations_json, not_in_meeting, created_at)`,
  both deleted with their meeting. **If workstream H or the after-meeting workstream also adds a
  migration, the later one to merge must take the next number.**
- `src/main/llm`: one change, an optional `effort` on a request (passed to both backends).
  Needed because `claude-sonnet-5-5` cannot have its thinking switched off; Ask asks for low
  effort so the first text comes quickly. The dev-only fake backend also learned to answer Explain
  and Ask requests recognisably (for `test:e2e`).
- Citation jump (after the merge with workstream H): there is one "show this sentence" mechanism,
  H's. An Ask citation sets the same `focus={{ utteranceId, nonce }}` that key points and the
  catch-up card set (`showSource` in `App.tsx`), so `CaptionList` scrolls, stops following and
  marks the sentence with `sentence-focus`. My own CaptionList block, the `focus` in the assistant
  context and the `sentence-cited` style are gone. `TurnRow.tsx` keeps only the click handler.
  In a saved meeting the scroll lives inside `MeetingTranscript` (H's `showSource`), so that
  component gained one optional prop, `showSentence`, which calls it; this is the only change to
  H's component.
- Key points for Ask are read through H's code: the stored row for the answer language
  (`store.getKeyPoints`), else the first stored one, validated with `readKeyPoints` from
  `src/main/insights/keyPointsState`. When no row exists the transcript alone is used.
- Bottom bar: Catch me up and the Ask box share the `assist` slot. At the minimum window width
  (480 px) the slot wraps to a second row and the Ask input stays at least 120 px wide; at the
  default width the bar is one row. The Ask panel is positioned against the bar, not the Ask box,
  so it stays inside the window at any width. `test:e2e` asserts both.
- `insights.test.tsx` (H's): its fake API was given the `assistant` group, nothing else.

## 4. Ask: budget

The whole transcript is sent when its numbered lines fit in **60,000 characters** (roughly 15,000
tokens, about 90 minutes of talk). A longer meeting sends the stored key points (when there are
any) plus the most recent lines that fit, with their original line numbers, and a line telling the
model that the first N lines are not included. Without key points, questions about the start of a
very long meeting cannot be answered then; the model is told to say so. Not tried on a real long
meeting.

## 5. Latency (real model, subscription backend, sample meetings)

Measured in the window, from sending the command to the first text arriving.

| | n | First text | Complete |
|---|---|---|---|
| Explain, prompt in the cache, helper warm | 3 | 0.59, 0.61, 0.64 s | 1.07 to 1.30 s |
| Explain, first one of a run (prompt not yet cached) | 1 | 1.48 s | 1.91 s |
| Explain, stored (second time) | 2 | 1 ms | |
| Explain with the first, shorter prompt (never cached, see below) | 8 | 1.0 to 3.6 s, median 1.5 s | 1.6 to 4.2 s |
| Ask | 7 | median 0.88 s; 0.62 to 1.05 s, one at 2.9 s | 1.0 to 4.2 s, median 1.7 s |

- A click on a sentence adds its 220 ms wait before the request is sent; the chip adds nothing.
  So the 1 s target is met for a phrase (0.6 s) and for a sentence click (about 0.85 s) once the
  prompt is cached, and missed by the first explanation after a pause of more than about five
  minutes (1.5 s), when Anthropic's prompt cache has expired.
- **Finding: prompt caching decides the first-text time.** The first Explain prompt was about 450
  tokens. Claude Code puts about 590 tokens of its own in front of a system prompt and that part
  was served from the cache, but ours was not (cache read 589 tokens on every request) and first
  text took 1.0 to 2.6 s. After adding rules and illustrations (about 700 tokens) the whole prefix
  is cached (cache read 957) and first text is 0.6 s. The same happened for Ask (cache read 550,
  then 807). A test now keeps both prompts above that size. The translation prompt was always
  long enough, which is why translation never showed this.
- Ask with `effort: 'low'` on Sonnet meets "first text in about a second" for these short
  meetings; no long transcript was measured.

## 6. Output review (Simplified Chinese, real model)

Samples: the English 3-speaker replay meeting and the 18-sentence messy-speech sample from the
translation review (fillers, names, jargon).

**Explain**

| Asked | Explanation |
|---|---|
| phrase "flying blind" in "I don't want us to be, um, flying blind if Datadog alerts start going off at 2 a.m. again." | “Flying blind”字面是“蒙着眼睛飞行”，这里指在没有足够信息或准备的情况下行动。说话人的意思是：如果迁移后半夜告警响起，团队没有SRE团队的支持，就不知道该怎么处理。 |
| phrase "p99" in "The p99 latency went from four hundred milliseconds down to about one twenty…" | P99 指的是第 99 百分位的延迟，也就是 99% 的请求都在这个时间以内完成。这里说延迟从 400 毫秒降到约 120 毫秒… |
| phrase "chase legal" in "And I will chase legal again and send an update by Wednesday." | 在这里，“chase legal”是口语说法，意思是“反复催促法务部门”，即再去跟进法务，确认他们还需要什么、何时能给结论。说话人承诺周三前把进展发给大家。 |
| sentence "I like that, but" (cut off) | 这句话是Speaker 2在表示同意，但语气转折：意思是“这个方案我赞同，不过……”。他接下来要提出顾虑… |
| phrase "ships" in "reporting ships on March the twentieth" | 在这里，"ships"是"发布、正式上线"的意思，指产品或功能交付给用户使用。说话人的意思是报表功能会在3月20日正式上线… |
| sentence "Sales has already told two customers that invoicing is part of the launch." | 这句话的意思是：销售团队已经跟两家客户说过，发票功能是这次上线的一部分。这样一来，如果发票功能推迟，就得先向客户解释… |

- Good: explains the use in context, not a dictionary entry; idiom, acronym, jargon and tone are
  each handled; names and the term itself stay in the original; length is right for a popover.
- Found and addressed: for "SOC 2" the first prompt produced "公司下周期间要接受 SOC 2 审计"
  ("next week"), a date nobody said. The prompt now says to add no facts about this meeting that
  the conversation does not contain, and has an illustration of a cut-off sentence explained
  without inventing its ending. In the runs after that change no invented fact was seen (4
  explanations), which is too few to call it gone.
- Still seen: for the cut-off "I like that, but" the model (first prompt) went on to say what the
  concern was, taking it from the next speaker's sentence: plausible, but an inference presented
  as fact. Quotation marks are sometimes half-width.

**Ask**

| Question | Answer | Citations |
|---|---|---|
| What went wrong with the Stripe invoices, and was anyone charged twice? | 周二，同步 Stripe 发票的 cron job 重复触发了（double fired）[5]。没有任何客户被重复扣款，只是产生了重复的数据行 [7][8]。Dmitri 的脚本已把这些行清理掉了，大约有 340 行 [8]。 | 5, 7, 8: all the right sentences |
| What date did they agree on for the rest of the migration, and who opens the ticket? | 会议中约定的日期是 25 号，18 号作为冲刺目标（stretch goal）… "Me" 会开 Jira ticket 并 @Marcus [13]。但会议没有明确说明是哪个月份的 25 号。 | 15, 16, 13: right; it also says what was left open |
| Who has to do what after this meeting? | - 你（Me）：今天写一份给销售团队的简短说明… [21] - 你（Me）：今天下午向工程团队确认… [24][25] - Speaker 2：再次跟进法务，并在周三前发出更新 [26]。 | 21, 24, 25, 26: right |
| Why can't invoicing launch on the original date? | 因为与支付服务商的合同还没签：对方法务团队周五又返回了一轮意见，主要涉及数据保留，预计月底前无法签署 [5][6][7]… | right |
| What did they decide about the pricing of the enterprise plan? (not in the meeting) | 会议中没有提到企业版套餐定价的决定。 | none; flagged "not in the meeting" |
| How much will the delay cost in lost revenue? (not in the meeting) | 会议中没有提到延迟会造成多少收入损失。 | none; flagged |

- All 7 answers were correct and every citation pointed at a sentence that supports the statement
  it follows (22 citations checked by reading). Both out-of-meeting questions were refused in one
  sentence, with nothing invented.
- Style: brief, answer first, lists only where several things were asked. Terms are sometimes
  kept in English with a Chinese gloss ("冲刺目标（stretch goal）"), which reads fine here.
- Not tried: a question in Chinese, a question whose answer is spread over a long meeting, a
  meeting with key points, a transcript over the budget.

After the merge with workstream H (2026-11-29), in the running app with real input events and the
subscription backend, 3 calls: a click on a sentence (popover shown 235 ms after the click, which
is the 220 ms settle; first text 1.08 s, complete 1.65 s; no caption moved), the "Explain" chip on
a selected phrase (first text 0.74 s, complete 1.2 s; selection kept), one Ask (first text
0.77 s, complete 2.2 s; 4 citations, all supporting; the first one scrolled to and marked its
sentence). One flaw seen: the sentence explanation used half-width commas inside Chinese text;
Explain and Ask do not run the punctuation normaliser that translation has.

## 7. Verified, and how

- Unit and component tests: the service with the fake backend (context, glossary, cache per
  utterance / selection / language, citations, the `FOUND` / `NOT_FOUND` line, budget, failure,
  cancel, deletion, the latency log carrying no text), the two reducers, the answer tokenizer,
  the popover (click, double-click, selection chip, Escape, click away, failure and retry), the
  Ask panel, and a turn row without the assistant layer (the overlay).
- Running app, fake backend (`npm run test:e2e -- --only "assistant:"`, 3 checks): a real mouse
  click on a sentence opens the popover with the streamed text, no caption moves and the list
  does not scroll, the popover does not cover its sentence, Escape closes it and stays on the
  page, the second time is served from the store; a double-click selects a word and opens only
  the chip, the chip explains the phrase, the translate button is unaffected; Ask streams an
  answer, a citation scrolls to and marks the right sentence, an out-of-meeting question is
  flagged, the history is there for the saved meeting, and Explain works on a saved transcript.
- Running app, real backend: the requests in section 6, through the app's own commands and
  events (not through mouse clicks). The whole e2e suite was not run, by instruction.

## 8. Open risks

1. The first explanation after a pause is slow (about 1.5 s) because the prompt cache has
   expired; there is no cheap way to warm that cache through the Agent SDK.
2. An explanation is the model's reading of a sentence; it can state an inference as fact. The
   prompt limits it; it is not verified against anything.
3. Ask on a meeting longer than the budget without key points cannot see the start of it.
4. Sonnet through the subscription shares the plan's limits with Claude Code and costs more of
   them per request than Haiku; each question sends the whole transcript.
5. A plain click on text now does something. The 220 ms wait and the selection rules were
   chosen to keep copy and selection untouched, but whether it gets triggered by accident in real
   use needs the user's judgement; a setting to require the chip only would be a small change.
6. Migration number 3 did not collide: workstream H added no migration.
7. Explain and Ask text is not passed through the full-width punctuation normaliser (section 6).
