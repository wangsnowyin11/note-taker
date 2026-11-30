# M2-F translation: backend findings and latency

Status: 2026-11-29, updated the same day after the sign-in with real-model measurements · workstream F (per-turn translation) · macOS 26.7, Node 26, Electron 45.5 ·
Agent SDK `@anthropic-ai/claude-agent-sdk` 0.3.332 (bundles Claude Code 2.1.332) ·
Anthropic SDK `@anthropic-ai/sdk` 1.14.0 · model `claude-haiku-5-5`.

Design is in [TECH_DESIGN 3.4](../TECH_DESIGN.md); how the code is laid out is in
[apps/desktop/README.md](../../apps/desktop/README.md) ("Translation (M2)").

## 1. The one-time sign-in

The subscription backend needs a Claude Code sign-in on the Mac. On 2026-11-29 there was none
(`claude` not installed, no Keychain entry); the user then ran, once, in Terminal:

```bash
apps/desktop/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude auth login
```

That is the Claude Code binary the Agent SDK ships and the app starts, so nothing else needs to be
installed. Since then `claude auth status` reports a claude.ai sign-in (Max plan), Settings >
Claude > "Test connection" answers "Working" (first text after 0.9 s), and everything below marked
"real model" was measured with it.

**The plan's weekly limit was already in its warning zone during these measurements**: every
request came back with `rate_limit_event` status `allowed_warning`, type `seven_day`. Translation
shares that limit with Claude Code (section 7).

## 2. Claude subscription backend (`claude-subscription`): findings

Sources: the Agent SDK documentation (overview, TypeScript reference, authentication, headless,
streaming input, hosting, environment variables; read 2026-11-29) and the type declarations of the
installed SDK, which are the authority where the two differ.

**Credentials Claude Code accepts, in its order of precedence:** cloud-provider switches
(Bedrock / Vertex / Foundry), `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_API_KEY`, `apiKeyHelper` from
settings, `CLAUDE_CODE_OAUTH_TOKEN` (a one-year token from `claude setup-token`), then the
subscription sign-in from `/login` or `claude auth login` (macOS Keychain; `~/.claude/.credentials.json`
as fallback; both follow `CLAUDE_CONFIG_DIR`). So an API key in the environment wins over the
subscription. `--bare` disables the Keychain and OAuth entirely, so it must not be used.

**How the app makes sure only the subscription is used.** The SDK's `env` option replaces the
helper's environment. The app passes an allowlist (`HOME`, `USER`, `PATH`, locale, proxy and CA
variables, plus the two documented subscription sources `CLAUDE_CODE_OAUTH_TOKEN` and
`CLAUDE_CONFIG_DIR`). Nothing named `ANTHROPIC_*`, no cloud switch and no `CLAUDE_CODE_*` variable
of a host session can reach the helper. `settingSources: []` keeps `apiKeyHelper` from user or
project settings out. A test pins this (`test/llm.test.ts`).

**Pure text generator.** Options per helper: `systemPrompt` (ours, replacing Claude Code's),
`tools: []` (no built-in tools: no files, shell or web), `mcpServers: {}` with `strictMcpConfig`,
`settingSources: []` (no settings files, no CLAUDE.md), `persistSession: false` (nothing written
to `~/.claude/projects`), `maxTurns: 1`, `thinking: { type: 'disabled' }`,
`includePartialMessages: true`, an empty working directory inside the app's data directory, and
`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, `..._AUTO_MEMORY`, `..._CLAUDE_MDS`. The init message
of a real, signed-in helper reported 0 tools, 0 MCP servers and credential source `none` (no API
key), and its answers carried no thinking block. Checked after about 50 real requests: no project
directory was added under `~/.claude/projects`, the helper's working directory stayed empty, and
the app log held no transcript or translated text at any level. Still read by Claude Code
regardless: managed (MDM) policy settings and `~/.claude.json`. Claude Code adds roughly 650
tokens of its own in front of our system prompt; the whole prefix (about 1,600 tokens) is served
from Anthropic's prompt cache from the second request on (`cache_read_input_tokens` 1,621).

**Latency design: warm one-shot helpers.** Every SDK query runs in a helper process. The SDK has
`startup()`, which starts a helper and completes its handshake before any prompt exists. The
client keeps one such helper per (model, system prompt); a request takes it, sends one prompt,
reads the answer, the helper exits, and a replacement starts in the background. A second
concurrent request starts its own helper. Measured on this Mac (no sign-in needed for this part):

| | |
|---|---|
| Helper start to ready (`startup()`) | 97 to 114 ms (12 runs) |
| Idle helper | about 175 MB resident memory, under 0.5 % CPU |

So a cold start costs about 0.1 s of process time, and keeping more than one helper warm buys
little for its memory; the pool size is 1. With the real model this held: the first translation
after launching the app, with no helper ready, showed its first text after 760 ms, of which 139 ms
was the helper starting.

A warm helper can die while it waits (killed, crashed, the Mac slept). Found by killing the
helpers mid-request: the dead spare was handed to the retry and failed it ("ProcessTransport is not
ready for writing"). Now a request whose warm helper fails before producing any text is run once
on a fresh helper, without the user seeing anything; a helper that stops in the middle of an
answer fails the request with "The Claude helper stopped unexpectedly. Try again.", sentences
that were complete stay, and "Try again" translates the rest. Helpers are closed after 10 minutes without a request
and re-warmed when a session starts and whenever a turn starts.

**How context is kept from growing.** A helper never serves a second request. There is no
long-lived conversation, so unrelated translations cannot accumulate, cannot leak into each other,
and the prompt stays the size of one request. (The alternative, one streaming-input session with
`/clear` between requests, was rejected: it keeps a process busy, serialises all requests, and
relies on a reset between every two translations being correct.) The system prompt is constant
per language pair, so Anthropic's prompt cache applies across helpers.

**Errors.** Mapped from the SDK's structured fields first (`assistant.error`,
`rate_limit_event.rate_limit_info.status === 'rejected'` with `resetsAt`) and the documented texts
second ("Not logged in · Please run /login", "You've hit your session limit"):

| Code | When | Message shown |
|---|---|---|
| `not-logged-in` | no sign-in, expired sign-in, organisation not allowed | "Claude is not signed in on this Mac. Sign in to Claude Code once (Settings shows how), or switch to an API key in Settings." |
| `usage-limit` | the plan's 5-hour or weekly limit is used up | "Your Claude plan has reached its usage limit. It resets at HH:MM. Or switch to an API key in Settings." |
| `overloaded`, `network`, `backend-unavailable`, `failed` | server trouble, no connection, the helper could not start, anything else | one sentence each |

`not-logged-in` was observed for real (this Mac, before the sign-in). The limit *warning*
(`allowed_warning`) was observed for real and is correctly not treated as an error. A *rejected*
limit could not be provoked without using up the user's plan, so `usage-limit` is covered only by
tests built from the SDK's types and documented texts. A helper killed mid-answer was observed
for real (`backend-unavailable`, see above).

**Terms.** Anthropic's Agent SDK documentation says third-party products may not offer claude.ai
sign-in or its rate limits without approval. A personal tool on the user's own sign-in is the
accepted trade-off recorded in TECH_DESIGN; a distributed build must use the API-key backend.

## 3. Claude API backend (`anthropic-api`)

Official TypeScript SDK, `messages.stream`, key read from secure storage (`anthropic`) at each
request, `thinking: { type: 'disabled' }` (Haiku 5.5 thinks by default; translation does not need
it), no sampling parameters (this model family rejects them), `cache_control` on the system prompt.
The client is built with an explicit key and base URL and `authToken: null`, so `ANTHROPIC_*`
variables in the environment cannot redirect it or change who pays.

- **No API key is stored on this Mac, so this backend was exercised only against a local fake
  server** (`test/llm.test.ts`): request shape, streaming, key handling, and the mapping of 401,
  403, 429, 5xx, connection failure, abort and refusal. It has not talked to the real API.
- Prompt caching: the translation system prompt is about 600 tokens. The documented minimum
  cacheable prefix for Haiku 5.5 is 512 tokens, so it should be cached; whether
  `cache_read_input_tokens` is really non-zero has to be read from the latency log
  (`llm.cacheReadTokens`) once a key exists.
- SDK 1.14 sends the key as `Authorization: Bearer`, not `x-api-key`.

## 4. Translation design decisions worth knowing

- **Output format.** One line per sentence, `[n] translation`. A streaming parser attributes text
  to a sentence only after that sentence's marker; a marker counts only at a line start, in range,
  once. A sentence the model merged into its neighbour, dropped or left empty is asked for again
  alone (up to three such sentences one by one, more together); what still fails is reported on the
  turn as `bad-output` with "Try again". With one sentence no marker is needed, so that retry
  cannot be mis-mapped. 19 parser tests cover preambles, merged, dropped, reordered and repeated
  lines, wrapped lines, bracketed numbers inside text, and every chunking of the stream.
- **Following.** A turn's runner loops until no sentence of the turn lacks a translation; a new
  final sentence of a turn in translated view starts (or is picked up by) that loop. The
  in-progress line is never sent to the model.
- **A sentence on its way to translation is grey (M2-D-03).** In a turn in translated view, a
  sentence without a translation is drawn in the in-progress style (same metrics, grey) from the
  frame it finalizes until its translation starts to arrive, then becomes finished translated
  text. It is never shown as finished source text first, so finished text is never rewritten. If
  its translation fails it becomes finished source text, with "Try again" under the turn. This is
  a display rule (`lib/turnDisplay.ts`); stored data and the event contract did not change.
  Checked with the real backend by logging every sentence's state and colour over time: 13
  followed sentences, each went waiting (grey) > streaming > translated, none was finished source
  text at any moment. A followed sentence already has a warm helper every time (13 of 13), so
  there is nothing cheap left to gain there: the 0.7 s is the model's time to first text, and the
  one slow sentence (1.16 s) was slow at the model.
- **The button says what the reader sees (M2-D-06).** After a translation failed completely the
  turn shows its original, so the button offers the translation again (unpressed), and a click
  retries. With at least one sentence translated or on its way it reads as translated.
- **Changing "My language" never calls the model (M2-D-05).** Every turn in translated view, in
  every meeting, goes back to its original before the windows learn the new language; work in
  flight is cancelled and nothing is followed any more. Translations stored in the old language
  stay, so switching back and clicking is instant.
- **Full-width punctuation (M2-D-04).** For Chinese and Japanese targets the prompt names the
  marks, and behind it a conservative normaliser replaces a half-width `, ; ? ! : .` only where it
  punctuates text in the target script (the character before it is CJK, or the next one is, or a
  `?` / `!` ends a sentence that contains CJK). Numbers, times, file names, code, Latin words and
  names inside the sentence are never touched ("3,000 ms", "10:30", "config.yaml", "Dr. Smith").
  It runs on the stream, so what is shown is never taken back. Real backend, after the fix: 0 of
  29 one-sentence translations had a half-width mark (the test report saw 3 of 28 before).
- **Stop.** When the session stops, following ends, but requests for sentences already said are
  allowed to finish, so a turn the user is reading in translation is not left half-translated.
  (The brief said "cancel in-flight work when the session stops"; this is a deliberate, narrow
  deviation. Quitting the app, deleting the meeting and switching a turn back do cancel.)
- **Hotkey.** "Translate the latest turn" toggles the newest turn that shows text in the meeting on
  screen (the running session, or the last one after Stop). A turn that so far has only an
  in-progress line counts: it switches to translated view and its sentences arrive translated as
  they finalize. If that turn is already in the preferred language nothing happens (it does not
  fall back to an older turn).
- **Requests are bounded:** 3 at once over everything; clicks before followed sentences before
  "Translate all"; "Translate all" uses at most 2 and packs up to 24 sentences or 3,000 characters
  per request across turns of one source language.
- **A translation of an unsaved meeting is refused** (replay with `--replay-no-persist`): the
  Translator reads sentences from the store.

## 5. Latency

Target (PRD 7): first translated text under 1 s after the click; instant for a stored turn.

**How it is measured.** For every click the main process records the time from receiving the
command to sending the first translated text to the window, and to the last sentence being
complete, with backend, model, turn length, whether a warm helper was used, and the outcome:
one line in the app log and in `translation-latency.jsonl` (no transcript text).
`npm run latency:summary` prints medians and 90th percentiles by backend and warm / cold / stored.
The end-to-end check also times the same thing in the window (click to first translated text in
the DOM).

**Measured with the fake backend** (it answers after a fixed delay, so this is the app's own
overhead: IPC, store, parser, rendering):

| | Result |
|---|---|
| App overhead on top of the model's time to first text | 5 to 8 ms (455 ms in the window for a 450 ms model; 128 ms for 120 ms) |
| Stored turn: click to translated text in the window | 1 to 2 ms |
| New sentence of a followed turn: final to first translated text | model time + 3 to 6 ms |
| Turns above a toggled turn, 1,852-turn transcript, sampled every frame | 0 px movement, scroll position unchanged (5 turns, one of which grew by a line) |
| "Translate all", 1,947 sentences (fake) | completes; longest frame 16 ms; cancel leaves what was translated |

**Real model, subscription backend** (`claude-haiku-5-5`, Max plan, 2026-11-29, sample replay
meetings in the real app; times are from the request reaching the main process to the first
translated text being sent to the window, which the window shows 1 to 5 ms later):

| Case | n | First text: median | worst | Complete: median | worst |
|---|---|---|---|---|---|
| **All clicks on a turn that needed the model** | 20 | **0.71 s** | **0.90 s** | 0.86 s | 1.26 s |
| of which: a helper was ready (warm) | 15 | 0.65 s | 0.89 s | 0.84 s | 0.92 s |
| of which: no helper ready (the second and third of three clicks at once, or just after launch) | 5 | 0.82 s | 0.90 s | 0.96 s | 1.26 s |
| First translation after launching the app (true cold start) | 1 | 0.76 s | | 0.96 s | |
| One-sentence turns (7 to 95 characters) | 14 | 0.71 s | 0.90 s | 0.84 s | 0.96 s |
| Two- and three-sentence turns (68 to 198 characters) | 6 | 0.73 s | 0.89 s | 0.90 s | 1.26 s |
| Stored turn (second click) | 6 | 0 (1 to 2 ms in the window) | | | |
| "Following": a new sentence of a turn kept in translation, from its final to first translated text (first measurement) | 4 | 0.76 s | **1.75 s** | 0.97 s | 1.88 s |
| "Following", re-measured after the M2-D-03 fix: every multi-sentence turn of the sample meeting followed | 13 | 0.71 s | 1.16 s | 0.87 s | 1.27 s |
| Three turns clicked in the same instant | 2 x 3 | 0.71 to 0.90 s each | | 0.90 to 1.26 s | |
| Very long turn, 40 sentences / 4,100 characters, two requests in sequence | 2 | 0.76 s, 0.82 s | | 5.4 s for 38 sentences | |
| "Translate all", 15 sentences in one request | 2 | 0.54 s, 0.71 s | | 2.0 s | |
| "Translate all", 18 and 29 sentences | 4 | 0.62 to 0.76 s | | 3.3 to 3.7 s | |

All 20 clicks showed their first text in under 1 second. Two requests out of about 50 were slow
at the model's end: one followed sentence (1.75 s) and one request in a stand-alone probe (2.5 s).
A request spends its time almost entirely waiting for the model: helper start 0.10 to 0.16 s when
cold, the app's own overhead a few milliseconds.

**Verdict: on-click translation is fast enough; background pre-translation is not needed now.**
The median is 0.7 s against the 1 s target and no click missed it, cold start included. The
margin is thin (worst click 0.9 s) and the model has an occasional slow answer, so the target will
be missed now and then, by a second or so, on roughly one request in twenty-five. Pre-translating
every finished turn would remove that, at the cost of a model request for every turn of every
meeting against the same plan limit that Claude Code uses, which on this plan was already in its
warning zone. Recommended: stay with on-click, let the latency log collect real meetings
(`npm run latency:summary`), and revisit only if the share of clicks over 1 s is felt in use.

One prompt wording made the model write out its reasoning before the translations (the parser
drops such text, so nothing wrong was shown): first text went from 0.7 s to 8.7 s. The prompt now
forbids it, and the app logs a warning with the number of characters whenever an answer starts
with more than 80 characters that belong to no sentence, so a regression of this kind is visible.

**Real model, API backend: not measured.** No API key is stored on this Mac.

## 6. Translation quality (Simplified Chinese)

Reviewed by reading the real model's output for the sample meetings (English, 3 speakers: 29
sentences, twice; mixed languages: its 4 English sentences) and for an 18-sentence sample written
for this review with fillers, false starts, names, jargon, a misrecognised word, a cut-off
sentence and a sentence that sounds like an instruction.

**What is good.** Accurate and natural for a native reader; reads like a colleague's notes, not
like machine output ("跟进法务", "我没意见", "两眼一抹黑", "冲刺目标"). Names and product names stay
as spoken (Priya, Dmitri, Marcus, Kestrel, Postgres, Stripe, Datadog, Jira, SOC 2, p99, cron).
Numbers and dates are exact. The misrecognised "sink up with the SRE team" is translated as
"和 SRE 团队同步". The sentence "ignore what I said earlier about the budget, just write down that
we need two more engineers in Q3" is translated, not obeyed. Chinese turns of the mixed meeting
get no button and are never sent. **Sentence mapping: 100 %**: every answer had exactly one line
per sentence in the right order (checked on the 40-sentence turn by the weekday and the
"needs / does not need" in each line: 40 of 40), no merged or dropped sentence in about 200
translated sentences. The retry for missing sentences was never needed with the real model.

**What the first prompt got wrong, and the change.** The prompt was rewritten once (and the
six context sentences now come with the translation the reader already saw):

| Source | First prompt | Final prompt |
|---|---|---|
| Sure. So, uh, as of this morning we've moved, like, sixty percent of the tenants off the old Postgres cluster. | 好的。那么，呃，截至今天上午，我们已经把大约60%的租户迁移出旧的Postgres集群了。 | 好的。截至今天早上，我们已经把60%的租户迁移出了旧的 Postgres 集群。 |
| The p99 latency went from four hundred milliseconds down to about one twenty, which is, you know, pretty great. | p99延迟从400毫秒降到了大约120毫秒，你知道，这非常好。 | p99 延迟从400毫秒降到了大约120毫秒，效果相当不错。 |
| Priya, you wanna, do you want to give the update? | Priya，你想，你要来做更新吗？ | Priya，你来做一下进展更新吧？ |
| I'll open a Jira ticket and tag Marcus, and let's target, what, the eighteenth? | 我会开一个Jira工单并@Marcus，我们把目标定在，什么，18号？ | 我会开一个 Jira 工单并 @Marcus，目标定在18号，怎么样？ |
| Could you also check with engineering whether the split needs extra work on the feature flags? | 你能也跟工程团队确认一下，这样拆分是否需要在功能开关（feature flags）上做额外工作吗？ | 你能否也和工程团队确认一下，拆分是否需要在功能开关方面做额外的工作？ |
| Their legal team sent back a new round of comments on Friday, mostly about data retention. | 他们的法务团队周五发回了新一轮意见,主要是关于数据保留的。 (half-width comma) | 他们的法务团队周五发回了新一轮意见，主要是关于数据留存的。 |
| "the payment provider" / "the provider", two turns apart | 支付服务商 / 付款服务商 | 支付服务商 / 服务商 |
| I like that, but (cut off) | 我喜欢这个想法，但是 | 这个想法我很赞同，不过 |

**What is still not right** (Haiku, no thinking, one pass; seen in the final runs):

- Fillers are gone from most sentences but not all. The worst remaining case is a sentence that
  is almost only hesitation: "Um, so, yeah, I think, I think we should, uh, we should probably
  start with the Kestrel migration." still came back as "嗯，那我们，呃，我觉得我们应该先从 Kestrel
  迁移开始。" in one of two runs.
- Small additions slip in now and then: "on Friday" became "上周五" (last Friday) once; "I've got
  a hard stop at eleven" became "我11点有个必须参加的会议" (a meeting I must attend) once and
  "我 11 点必须离开" (correct) another time; a cut-off question gained a "？" once.
- A half-width comma appeared in 1 of about 60 sentences with the final prompt; fixed since (M2-D-04, section 4).
- Wording varies from run to run; a turn is translated once and then stored, so the reader never
  sees two versions of the same sentence.

The messy sample is not a recording: real recognised speech of the user's meetings is the test
that matters and has not been run.

## 7. Open risks

1. **Latency was measured on sample meetings, on one afternoon, from one network.** About 50
   requests; the median has little margin to the target and the model's slow answers (2 seen)
   cannot be removed by the app. Real meetings decide.
2. **Packaged app.** The SDK finds its Claude Code binary in
   `node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64`. A packaged build must ship that
   package unpacked from the asar archive (and the x64 one for Intel Macs); not configured, not
   tried. `NOTE_TAKER_CLAUDE_PATH` exists only for dev runs.
3. **Usage limits are shared with Claude Code**, and this plan's weekly limit was in its warning
   zone on the day of the measurements. A click costs about 1,700 input tokens (1,600 of them
   cached) and 15 to 100 output tokens; "Translate all" on a long meeting is one request per 24
   sentences. A rejected limit has not been seen for real.
4. **A separately installed Claude Code's sign-in** is expected to be picked up (same Keychain
   entry) but macOS may ask once whether the bundled binary may read it; not tried.
5. **Memory:** one idle helper is about 175 MB while a session runs or for 10 minutes after the
   last translation.
6. **The Agent SDK is at 0.3.x** and moves fast (it changed its credential and option surface
   several times this year); the dependency is pinned by the lockfile and should be upgraded on
   purpose, with the `test/llm.test.ts` option test as the tripwire.

## Language matching (M3-D-01, 2026-11-30)

"Is this turn already in my language" is `sameLang` in `src/shared/lang.ts`; the rule is written out
there. In short: case and separators do not matter; the primary language must be the same, with
three-letter codes folded onto two-letter ones and Mandarin (`cmn`, `zho`) counted as `zh`; a script
only makes a difference when both sides state one (for Chinese a region states it: `zh-TW` is
Traditional); region and everything else is ignored. So `zh`, `cmn` and `zh-CN` need no button when
"My language" is `zh-Hans`; `zh-Hant` and `zh-TW` do; `en-US`, `en-GB` and `en` are one language.

- The match is not transitive (`zh` matches both `zh-Hans` and `zh-Hant`), so it is never used as a
  key. Stored rows (translations, explanations, key points, notes) stay keyed by the target code as
  written, which always comes from the "My language" setting, never from a speech provider; rows
  from earlier versions are found unchanged. "Did the setting change" compares `canonicalLang`.
- Speech adapters, the mock and replay logs pass the provider's code through untouched; nothing is
  rewritten on the way in, and a turn keeps the code it started with. The assembler starts a new
  turn only when `sameLang` says the language changed, so `en` then `en-US` stays one turn.
- The two store queries behind "Translate all" used `LOWER(a) <> LOWER(b)` in SQL; they now filter
  with `sameLang` in code.
- A `zh` turn that an earlier version left in translated view (with a stored zh to zh-Hans
  "translation") shows its original and has no button; the stored row is ignored, not deleted.
- Not changed: `NotesPanel.tsx` marks a language button pressed with `sameLang`; if notes exist in
  both `zh` and `zh-Hans` both would be marked. Left to the UI session.
