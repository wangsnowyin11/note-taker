import type { Options, SDKMessage, WarmQuery } from '@anthropic-ai/claude-agent-sdk';
import { createLogger } from '../log';
import { createLlmStream } from './stream';
import { isAbortError, LlmFailure, type LlmClient, type LlmRequest, type LlmStream } from './types';

const log = createLogger('llm-subscription');

/** The part of the Agent SDK this backend uses; tests inject a fake. */
export type AgentSdk = {
  startup(params: { options: Options; initializeTimeoutMs?: number }): Promise<WarmQuery>;
};

export type ClaudeSubscriptionClientOptions = {
  /** The app's own environment; only an allowlist of it reaches the helper (see `subscriptionEnv`). */
  processEnv: NodeJS.ProcessEnv;
  /** An empty directory the helper runs in, so no project files or settings are near it. */
  cwd: string;
  /** Override for the Claude Code executable; default is the one bundled with the SDK. */
  executablePath?: string;
  /** Warm helpers kept ready per (model, system prompt). Default 1: a helper idles at about 175 MB and starts in about 0.1 s. */
  poolSize?: number;
  /** Warm helpers are closed after this long without a request. Default 10 minutes. */
  idleMs?: number;
  loadSdk?: () => Promise<AgentSdk>;
  now?: () => number;
};

/**
 * Environment variables the helper process may inherit. Everything else is
 * dropped, which is what guarantees that a stray `ANTHROPIC_API_KEY`,
 * `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL` or cloud-provider switch in the
 * app's environment can never take precedence over the subscription login
 * (Claude Code prefers all of those to the login when it sees them).
 *
 * `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`) and `CLAUDE_CONFIG_DIR`
 * are documented subscription credential sources and pass through untouched.
 */
const ENV_ALLOWLIST: readonly string[] = [
  'HOME', 'USER', 'LOGNAME', 'PATH', 'SHELL', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ',
  'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE',
  'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'SystemRoot', 'TEMP', 'TMP', // Windows equivalents
  'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR',
];

export function subscriptionEnv(processEnv: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of ENV_ALLOWLIST) {
    const value = processEnv[name];
    if (typeof value === 'string' && value !== '') env[name] = value;
  }
  // A text generator needs none of Claude Code's background traffic or memory files.
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
  env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1';
  env.CLAUDE_CODE_DISABLE_CLAUDE_MDS = '1';
  env.CLAUDE_AGENT_SDK_CLIENT_APP = 'note-taker-desktop';
  return env;
}

/**
 * Options that make the Claude Code helper a pure text generator: our own
 * system prompt (replacing Claude Code's), no built-in tools, no MCP servers,
 * no settings files or CLAUDE.md, nothing written to `~/.claude/projects`, one
 * model turn, and never a permission prompt.
 */
export function textOnlyOptions(
  req: Pick<LlmRequest, 'system' | 'model' | 'reasoning' | 'effort'>,
  base: { env: Record<string, string>; cwd: string; executablePath?: string },
): Options {
  return {
    model: req.model,
    systemPrompt: req.system,
    tools: [],
    mcpServers: {},
    strictMcpConfig: true,
    settingSources: [],
    persistSession: false,
    maxTurns: 1,
    permissionMode: 'dontAsk',
    includePartialMessages: true,
    cwd: base.cwd,
    env: base.env,
    ...(req.reasoning === 'none' ? { thinking: { type: 'disabled' } } : {}),
    ...(req.effort ? { effort: req.effort } : {}),
    ...(base.executablePath ? { pathToClaudeCodeExecutable: base.executablePath } : {}),
  };
}

const HELPER_STOPPED = 'The Claude helper stopped unexpectedly. Try again.';

type Warm = { ready: Promise<WarmQuery>; settled: boolean; spawnMs: number | null; abort: AbortController };

/**
 * `claude-subscription` backend: the Claude Agent SDK, authenticated by the
 * Claude Code login on this computer. No API key is involved.
 *
 * Latency and context. Every SDK query runs in a helper process. This client
 * keeps a small pool of helpers that are already started and initialised
 * (`startup()`), one request each: a request takes a warm helper, sends its one
 * prompt, reads the answer, and the helper exits; a replacement is started in
 * the background. Because a helper never serves a second request, unrelated
 * translations cannot accumulate in one conversation: context does not grow,
 * and nothing from one request can leak into the next.
 */
export class ClaudeSubscriptionClient implements LlmClient {
  readonly backend = 'claude-subscription' as const;
  private sdk: Promise<AgentSdk> | null = null;
  private readonly pools = new Map<string, Warm[]>();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private readonly env: Record<string, string>;
  private readonly poolSize: number;
  private readonly idleMs: number;
  private readonly now: () => number;

  constructor(private readonly options: ClaudeSubscriptionClientOptions) {
    this.env = subscriptionEnv(options.processEnv);
    this.poolSize = options.poolSize ?? 1;
    this.idleMs = options.idleMs ?? 10 * 60_000;
    this.now = options.now ?? (() => performance.now());
  }

  private loadSdk(): Promise<AgentSdk> {
    this.sdk ??= this.options.loadSdk ? this.options.loadSdk() : import('@anthropic-ai/claude-agent-sdk');
    return this.sdk;
  }

  /** Number of helpers started and not yet used (for tests and the log). */
  warmCount(): number {
    let n = 0;
    for (const pool of this.pools.values()) n += pool.length;
    return n;
  }

  prepare(req: Pick<LlmRequest, 'system' | 'model' | 'reasoning' | 'effort'>): void {
    if (this.disposed) return;
    this.fill(req);
    this.touch();
  }

  stream(req: LlmRequest): LlmStream {
    return createLlmStream(async (emit) => {
      if (this.disposed) throw new LlmFailure('backend-unavailable');
      if (req.signal?.aborted) throw new LlmFailure('aborted');
      this.touch();

      const taken = this.pools.get(poolKey(req))?.shift();
      this.fill(req); // replace the helper this request uses

      let emitted = false;
      const emitOnce = (delta: string): void => {
        emitted = true;
        emit(delta);
      };
      try {
        return await this.answer(req, taken ?? this.spawn(req), taken?.settled === true, emitOnce);
      } catch (err) {
        // A helper that was kept warm can have died while it waited (killed, crashed, the Mac slept).
        // If it failed before producing any text, the request has lost nothing: run it once on a fresh helper.
        const died = err instanceof LlmFailure && err.code === 'backend-unavailable';
        if (!taken || !died || emitted || req.signal?.aborted || this.disposed) throw err;
        log.warn(`a warm helper was no longer usable (${err.detail ?? 'no detail'}); starting a fresh one`);
        const retried = await this.answer(req, this.spawn(req), false, emitOnce);
        return { ...retried, replacedDeadHelper: true };
      }
    });
  }

  /** One request on one helper. Throws `LlmFailure`; `backend-unavailable` when the helper could not start or stopped. */
  private async answer(req: LlmRequest, warm: Warm, wasReady: boolean, emit: (delta: string) => void): Promise<Record<string, number | boolean | string | null>> {
    const onAbort = (): void => warm.abort.abort();
    req.signal?.addEventListener('abort', onAbort, { once: true });
    const startedAt = this.now();
    let query: ReturnType<WarmQuery['query']> | null = null;
    try {
      let handle: WarmQuery;
      try {
        handle = await warm.ready;
      } catch (err) {
        if (req.signal?.aborted || isAbortError(err)) throw new LlmFailure('aborted');
        throw new LlmFailure('backend-unavailable', undefined, describe(err));
      }
      if (req.signal?.aborted) {
        handle.close();
        throw new LlmFailure('aborted');
      }
      const waitedForHelperMs = this.now() - startedAt;
      query = handle.query(promptOf(req));
      const outcome = await readAnswer(query, emit);
      return {
        warm: wasReady,
        helperStartMs: warm.spawnMs === null ? null : Math.round(warm.spawnMs),
        waitedForHelperMs: Math.round(waitedForHelperMs),
        ...outcome,
      };
    } catch (err) {
      if (err instanceof LlmFailure) throw err;
      if (req.signal?.aborted || isAbortError(err)) throw new LlmFailure('aborted');
      // It had started: this is a helper that stopped while answering (or before it could be written to).
      throw new LlmFailure('backend-unavailable', HELPER_STOPPED, describe(err));
    } finally {
      req.signal?.removeEventListener('abort', onAbort);
      // One request per helper: make sure it is gone whatever happened.
      try {
        query?.close();
      } catch {
        /* already closed */
      }
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.closeAll();
  }

  private spawn(req: Pick<LlmRequest, 'system' | 'model' | 'reasoning' | 'effort'>): Warm {
    const abort = new AbortController();
    const startedAt = this.now();
    const warm: Warm = { settled: false, spawnMs: null, abort, ready: null as never };
    warm.ready = this.loadSdk()
      .then((sdk) =>
        sdk.startup({
          options: {
            ...textOnlyOptions(req, { env: this.env, cwd: this.options.cwd, executablePath: this.options.executablePath }),
            abortController: abort,
            // The helper's own diagnostics; they describe its state, not the conversation.
            stderr: (data) => log.debug(`helper: ${data.trimEnd().slice(0, 300)}`),
          },
          initializeTimeoutMs: 30_000,
        }),
      )
      .then((handle) => {
        warm.settled = true;
        warm.spawnMs = this.now() - startedAt;
        return handle;
      });
    warm.ready.catch(() => undefined);
    return warm;
  }

  /** Tops the pool for this (model, system prompt) up to `poolSize`; pools for other prompts are closed. */
  private fill(req: Pick<LlmRequest, 'system' | 'model' | 'reasoning' | 'effort'>): void {
    if (this.disposed) return;
    const key = poolKey(req);
    for (const [other, pool] of this.pools) {
      if (other !== key) {
        closePool(pool);
        this.pools.delete(other);
      }
    }
    const pool = this.pools.get(key) ?? [];
    this.pools.set(key, pool);
    while (pool.length < this.poolSize) {
      const warm = this.spawn(req);
      pool.push(warm);
      // A helper that failed to start must not sit in the pool: the next request then starts its own and reports why.
      warm.ready.catch(() => {
        const at = pool.indexOf(warm);
        if (at !== -1) pool.splice(at, 1);
      });
    }
  }

  private touch(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.closeAll(), this.idleMs);
    this.idleTimer.unref?.();
  }

  private closeAll(): void {
    for (const pool of this.pools.values()) closePool(pool);
    this.pools.clear();
  }
}

function closePool(pool: Warm[]): void {
  for (const warm of pool.splice(0)) {
    warm.ready.then((handle) => handle.close()).catch(() => undefined);
    warm.abort.abort();
  }
}

function poolKey(req: Pick<LlmRequest, 'system' | 'model' | 'reasoning' | 'effort'>): string {
  return `${req.model}\u0000${req.reasoning ?? 'default'}\u0000${req.effort ?? ''}\u0000${req.system}`;
}

/** The SDK takes one prompt. A multi-message request is rendered as one user message with the turns labelled. */
function promptOf(req: LlmRequest): string {
  if (req.messages.length === 1) return req.messages[0]!.content;
  return req.messages.map((m) => `<${m.role}>\n${m.content}\n</${m.role}>`).join('\n');
}

function describe(err: unknown): string {
  return (err instanceof Error ? `${err.name}: ${err.message}` : String(err)).slice(0, 300);
}

type Outcome = { apiMs: number | null; helperTtftMs: number | null; inputTokens: number | null; outputTokens: number | null; cacheReadTokens: number | null };

/**
 * Reads one answer. Text arrives as `stream_event` deltas; the `result`
 * message ends the turn and says whether it failed. Failures are mapped to the
 * app's error codes here, from the SDK's structured fields first and from the
 * documented error texts second.
 */
export async function readAnswer(messages: AsyncIterable<SDKMessage>, emit: (delta: string) => void): Promise<Outcome> {
  let streamed = false;
  let assistantError: string | null = null;
  let rejectedLimit: { resetsAt?: number } | null = null;

  for await (const message of messages) {
    switch (message.type) {
      case 'system':
        if (message.subtype === 'init') log.debug(`helper ready (credential source: ${message.apiKeySource}, model ${message.model})`);
        break;
      case 'stream_event': {
        const event = message.event;
        if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
          streamed = true;
          emit(event.delta.text);
        }
        break;
      }
      case 'assistant':
        if (message.error) assistantError = message.error;
        break;
      case 'rate_limit_event':
        if (message.rate_limit_info.status === 'rejected') rejectedLimit = { resetsAt: message.rate_limit_info.resetsAt };
        break;
      case 'result': {
        const text = message.subtype === 'success' ? message.result : message.errors.join(' ');
        if (message.is_error || message.subtype !== 'success') throw mapResultError(assistantError, rejectedLimit, text);
        if (!streamed && text) emit(text);
        return {
          apiMs: message.duration_api_ms,
          helperTtftMs: message.ttft_ms ?? null,
          inputTokens: message.usage.input_tokens ?? null,
          outputTokens: message.usage.output_tokens ?? null,
          cacheReadTokens: message.usage.cache_read_input_tokens ?? null,
        };
      }
      default:
        break;
    }
  }
  throw new LlmFailure('backend-unavailable', HELPER_STOPPED, 'the helper ended without a result');
}

const NOT_LOGGED_IN = /not logged in|please run \/login|invalid api key|login reached its time limit|oauth token (has )?(expired|revoked)|authentication_error/i;
const USAGE_LIMIT = /hit your .{0,24}limit|usage limit|limit reached|out of extra usage/i;

export function mapResultError(assistantError: string | null, rejectedLimit: { resetsAt?: number } | null, text: string): LlmFailure {
  // The helper's error text names the cause but never the conversation; keep a short piece for the log.
  const detail = `${assistantError ?? 'no error kind'}: ${text.slice(0, 120)}`;
  if (rejectedLimit || assistantError === 'rate_limit' || USAGE_LIMIT.test(text)) {
    return new LlmFailure('usage-limit', usageLimitMessage(rejectedLimit?.resetsAt), detail);
  }
  if (assistantError === 'authentication_failed' || assistantError === 'oauth_org_not_allowed' || NOT_LOGGED_IN.test(text)) {
    return new LlmFailure('not-logged-in', undefined, detail);
  }
  if (assistantError === 'billing_error' || assistantError === 'account_on_hold' || assistantError === 'verification_required') {
    return new LlmFailure('failed', 'Your Claude account needs attention (billing or verification). Check it at claude.ai, then try again.', detail);
  }
  if (assistantError === 'overloaded' || assistantError === 'server_error') return new LlmFailure('overloaded', undefined, detail);
  if (assistantError === 'model_not_found') {
    return new LlmFailure('failed', 'Your Claude plan does not offer the model this app uses for translation.', detail);
  }
  return new LlmFailure('failed', undefined, detail);
}

function usageLimitMessage(resetsAt?: number): string {
  const base = 'Your Claude plan has reached its usage limit.';
  const tail = ' Or switch to an API key in Settings.';
  if (!resetsAt) return `${base} Translation works again when the limit resets.${tail}`;
  // `resetsAt` is epoch seconds.
  const when = new Date(resetsAt * 1000);
  const time = when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const sameDay = when.toDateString() === new Date().toDateString();
  return `${base} It resets at ${sameDay ? time : `${when.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${time}`}.${tail}`;
}
