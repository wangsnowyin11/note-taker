# M2-F translation: backend findings and latency

Status: 2026-11-29 · workstream F (per-turn translation) · macOS 26.7, Node 26, Electron 45.5 ·
Agent SDK `@anthropic-ai/claude-agent-sdk` 0.3.332 (bundles Claude Code 2.1.332) ·
Anthropic SDK `@anthropic-ai/sdk` 1.14.0 · model `claude-haiku-5-5`.

Design is in [TECH_DESIGN 3.4](../TECH_DESIGN.md); how the code is laid out is in
[apps/desktop/README.md](../../apps/desktop/README.md) ("Translation (M2)").

## 1. What must happen once on this Mac

**The subscription backend cannot work here yet: this Mac has no Claude Code sign-in.**
Checked on 2026-11-29: `claude` is not installed, there is no "Claude Code-credentials" Keychain
item and no `~/.claude/.credentials.json`; the Claude desktop app's own sign-in is not available to
another app. The app reports this correctly ("Claude is not signed in on this Mac", in the turn and
in Settings).

One-time step, run by the user in Terminal (it opens a browser sign-in; choose the Claude
subscription account, not Console / API):

```bash
apps/desktop/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude auth login
```

That is the Claude Code binary the Agent SDK ships and the app starts, so nothing else needs to be
installed. Afterwards: Settings > Claude > "Test connection".

Until then, everything in section 5 marked "real model" is **not measured**.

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
of a real helper confirmed 0 tools and 0 MCP servers. Still read by Claude Code regardless:
managed (MDM) policy settings and `~/.claude.json`.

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
little for its memory; the pool size is 1. Helpers are closed after 10 minutes without a request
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

`not-logged-in` was observed for real (this Mac). `usage-limit` is covered by tests built from the
SDK's types and documented texts only; it has not been seen for real.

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

**Real model, subscription backend: not measured yet** (section 1). To fill in after the sign-in:
cold (first request of a run), warm, and stored time to first text and to complete, for 1, 2 to 3
and longer turns, and for followed sentences. The script that produces them drives the app through
a 1x replay and clicks finished turns and a turn in progress; the numbers land in the latency log.

**Real model, API backend: not measured** (no key stored).

## 6. Translation quality (Simplified Chinese)

**Not reviewed yet: needs the real model** (section 1). The prompt is parameterised by
(source, target), written for speech-recognition output of meetings (fillers and false starts
dropped, cut-off sentences left cut off, names, code and established jargon kept in the original,
numbers exact), and treats everything inside the request as speech to translate, never as an
instruction.

## 7. Open risks

1. **Real latency is unknown** until the sign-in exists. The helper adds about 0.1 s when cold and
   nothing when warm; the rest is the model's time to first token through Claude Code, which this
   document cannot yet state.
2. **Packaged app.** The SDK finds its Claude Code binary in
   `node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64`. A packaged build must ship that
   package unpacked from the asar archive (and the x64 one for Intel Macs); not configured, not
   tried. `NOTE_TAKER_CLAUDE_PATH` exists only for dev runs.
3. **Usage limits are shared with Claude Code.** "Translate all" on a long meeting is many
   requests against the same plan limit; the `usage-limit` path is untested for real.
4. **A separately installed Claude Code's sign-in** is expected to be picked up (same Keychain
   entry) but macOS may ask once whether the bundled binary may read it; not tried.
5. **Memory:** one idle helper is about 175 MB while a session runs or for 10 minutes after the
   last translation.
6. **The Agent SDK is at 0.3.x** and moves fast (it changed its credential and option surface
   several times this year); the dependency is pinned by the lockfile and should be upgraded on
   purpose, with the `test/llm.test.ts` option test as the tripwire.
