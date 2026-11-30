import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LLM_ERROR_CODES } from '@shared/llm';
import { AnthropicApiClient } from '../src/main/llm/anthropicApiClient';
import {
  ClaudeSubscriptionClient,
  mapResultError,
  subscriptionEnv,
  textOnlyOptions,
  type AgentSdk,
} from '../src/main/llm/claudeSubscriptionClient';
import { echoTranslation, FakeLlmClient, parseNumberedSentences } from '../src/main/llm/fakeClient';
import { LlmService } from '../src/main/llm/index';
import { createLlmStream } from '../src/main/llm/stream';
import { DEFAULT_MESSAGES, LlmFailure, type LlmRequest } from '../src/main/llm/types';

const REQ: LlmRequest = {
  system: 'You translate.',
  messages: [{ role: 'user', content: 'Hello' }],
  model: 'claude-haiku-5-5',
  maxTokens: 500,
  reasoning: 'none',
};

async function collect(stream: AsyncIterable<string>): Promise<string[]> {
  const out: string[] = [];
  for await (const delta of stream) out.push(delta);
  return out;
}

async function failureOf(promise: Promise<unknown>): Promise<LlmFailure> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof LlmFailure) return err;
    throw new Error(`expected an LlmFailure, got ${String(err)}`);
  }
  throw new Error('expected a failure');
}

describe('createLlmStream', () => {
  it('yields deltas in order and reports time to first token and total time', async () => {
    let t = 0;
    const stream = createLlmStream(
      async (emit) => {
        t = 120;
        emit('a');
        t = 300;
        emit('b');
        t = 450;
        return { n: 1 };
      },
      () => t,
    );
    expect(await collect(stream)).toEqual(['a', 'b']);
    expect(await stream.result).toEqual({ text: 'ab', firstTokenMs: 120, totalMs: 450, detail: { n: 1 } });
  });

  it('reports no first token when no text came', async () => {
    const stream = createLlmStream(async () => undefined);
    expect(await collect(stream)).toEqual([]);
    expect((await stream.result).firstTokenMs).toBeNull();
  });

  it('delivers what arrived, then throws the failure, to the iterator and to result', async () => {
    const stream = createLlmStream(async (emit) => {
      emit('partial');
      throw new LlmFailure('overloaded');
    });
    const seen: string[] = [];
    const err = await failureOf(
      (async () => {
        for await (const delta of stream) seen.push(delta);
      })(),
    );
    expect(seen).toEqual(['partial']);
    expect(err.code).toBe('overloaded');
    expect((await failureOf(stream.result)).code).toBe('overloaded');
  });

  it('turns any other error into an LlmFailure, and an abort into "aborted"', async () => {
    expect((await failureOf(createLlmStream(async () => Promise.reject(new Error('boom'))).result)).code).toBe('failed');
    const abort = Object.assign(new Error('x'), { name: 'AbortError' });
    expect((await failureOf(createLlmStream(async () => Promise.reject(abort)).result)).code).toBe('aborted');
  });

  it('has a user-facing message for every error code', () => {
    for (const code of LLM_ERROR_CODES) expect(DEFAULT_MESSAGES[code].length).toBeGreaterThan(5);
    expect(new LlmFailure('not-logged-in').toLlmError()).toEqual({ code: 'not-logged-in', message: DEFAULT_MESSAGES['not-logged-in'] });
  });
});

describe('FakeLlmClient', () => {
  it('echoes numbered sentences as a marked translation and records the request', async () => {
    const llm = new FakeLlmClient();
    const user = '<sentences from="en" to="zh-Hans" speaker="Speaker 1">\n[1] Hello there.\n[2] Bye.\n</sentences>';
    const stream = llm.stream({ ...REQ, messages: [{ role: 'user', content: user }] });
    expect((await collect(stream)).join('')).toBe('[1] ⟦zh-Hans⟧ Hello there.\n[2] ⟦zh-Hans⟧ Bye.');
    expect(llm.requests).toHaveLength(1);
    expect(parseNumberedSentences(user)).toEqual([{ index: 1, text: 'Hello there.' }, { index: 2, text: 'Bye.' }]);
  });

  it('rejects with "aborted" when the signal fires mid-answer', async () => {
    const llm = new FakeLlmClient(echoTranslation({ firstDelayMs: 200 }));
    const abort = new AbortController();
    const stream = llm.stream({ ...REQ, signal: abort.signal });
    setTimeout(() => abort.abort(), 5);
    expect((await failureOf(stream.result)).code).toBe('aborted');
    expect(llm.active).toBe(0);
  });
});

/* ----------------------------------------------------- anthropic-api backend */

type Seen = { method: string; url: string; headers: IncomingMessage['headers']; body: Record<string, unknown> };

/** A local stand-in for api.anthropic.com: records requests and answers from `respond`. */
async function fakeAnthropic(respond: (seen: Seen, n: number) => { status: number; sse?: string[]; json?: unknown; headers?: Record<string, string> }) {
  const seen: Seen[] = [];
  const server: Server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const entry: Seen = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {} };
      seen.push(entry);
      const answer = respond(entry, seen.length);
      if (answer.sse) {
        res.writeHead(answer.status, { 'content-type': 'text/event-stream', ...answer.headers });
        for (const event of answer.sse) res.write(event);
        res.end();
      } else {
        res.writeHead(answer.status, { 'content-type': 'application/json', ...answer.headers });
        res.end(JSON.stringify(answer.json ?? {}));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { seen, baseURL, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

const sse = (type: string, data: Record<string, unknown>): string => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;

function messageStream(deltas: string[], usage: Record<string, number> = {}): string[] {
  return [
    sse('message_start', {
      message: {
        id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-haiku-5-5', content: [], stop_reason: null, stop_sequence: null,
        usage: { input_tokens: 420, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, ...usage },
      },
    }),
    sse('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
    ...deltas.map((text) => sse('content_block_delta', { index: 0, delta: { type: 'text_delta', text } })),
    sse('content_block_stop', { index: 0 }),
    sse('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 12 } }),
    sse('message_stop', {}),
  ];
}

const apiError = (type: string, message: string) => ({ type: 'error', error: { type, message } });

describe('AnthropicApiClient (against a local fake server; no real key, no network)', () => {
  let close: (() => Promise<void>) | null = null;
  afterEach(async () => {
    await close?.();
    close = null;
    vi.unstubAllEnvs();
  });

  it('streams text and sends the key, the model, a cached system prompt and no thinking', async () => {
    const server = await fakeAnthropic(() => ({ status: 200, sse: messageStream(['[1] 你', '好'], { cache_read_input_tokens: 400 }) }));
    close = server.close;
    const llm = new AnthropicApiClient({ getApiKey: () => 'test-key-not-real', baseURL: server.baseURL });
    const stream = llm.stream(REQ);
    expect(await collect(stream)).toEqual(['[1] 你', '好']);
    const result = await stream.result;
    expect(result.text).toBe('[1] 你好');
    expect(result.firstTokenMs).toBeGreaterThanOrEqual(0);
    expect(result.detail).toMatchObject({ inputTokens: 420, outputTokens: 12, cacheReadTokens: 400, stopReason: 'end_turn' });

    const [request] = server.seen;
    expect(request!.method).toBe('POST');
    expect(request!.url).toBe('/v1/messages');
    // This SDK version sends the API key as a bearer credential.
    expect(request!.headers.authorization).toBe('Bearer test-key-not-real');
    expect(request!.body).toMatchObject({
      model: 'claude-haiku-5-5',
      max_tokens: 500,
      stream: true,
      system: [{ type: 'text', text: 'You translate.', cache_control: { type: 'ephemeral' } }],
      messages: [{ role: 'user', content: 'Hello' }],
      thinking: { type: 'disabled' },
    });
    // Sampling parameters are rejected by this model family.
    expect(request!.body).not.toHaveProperty('temperature');
  });

  it('ignores ANTHROPIC_* variables in the environment: its own key and its own URL', async () => {
    const server = await fakeAnthropic(() => ({ status: 200, sse: messageStream(['ok']) }));
    close = server.close;
    vi.stubEnv('ANTHROPIC_API_KEY', 'stray-env-key');
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'stray-env-token');
    vi.stubEnv('ANTHROPIC_BASE_URL', 'http://127.0.0.1:9/nowhere');
    const llm = new AnthropicApiClient({ getApiKey: () => 'stored-key', baseURL: server.baseURL });
    await llm.stream(REQ).result;
    expect(server.seen).toHaveLength(1); // it went to our URL, not the one in the environment
    expect(server.seen[0]!.headers.authorization).toBe('Bearer stored-key');
    expect(JSON.stringify(server.seen[0]!.headers)).not.toMatch(/stray-env/);
  });

  it('reads the key at each request, so replacing it in Settings takes effect at once', async () => {
    const server = await fakeAnthropic(() => ({ status: 200, sse: messageStream(['ok']) }));
    close = server.close;
    let key = 'first';
    const llm = new AnthropicApiClient({ getApiKey: () => key, baseURL: server.baseURL });
    await llm.stream(REQ).result;
    key = 'second';
    await llm.stream(REQ).result;
    expect(server.seen.map((r) => r.headers.authorization)).toEqual(['Bearer first', 'Bearer second']);
  });

  it('fails with no-api-key without contacting anything when no key is stored', async () => {
    const server = await fakeAnthropic(() => ({ status: 200, sse: messageStream(['ok']) }));
    close = server.close;
    const llm = new AnthropicApiClient({ getApiKey: () => null, baseURL: server.baseURL });
    expect((await failureOf(llm.stream(REQ).result)).code).toBe('no-api-key');
    expect(server.seen).toHaveLength(0);
  });

  it.each([
    [401, 'authentication_error', 'invalid-api-key'],
    [403, 'permission_error', 'invalid-api-key'],
    [400, 'invalid_request_error', 'failed'],
    [500, 'api_error', 'overloaded'],
    [529, 'overloaded_error', 'overloaded'],
  ] as const)('maps HTTP %i (%s) to "%s" and keeps the server text out of the message', async (status, type, code) => {
    const server = await fakeAnthropic(() => ({ status, json: apiError(type, 'SECRET-DETAIL from the server'), headers: { 'x-should-retry': 'false' } }));
    close = server.close;
    const llm = new AnthropicApiClient({ getApiKey: () => 'k', baseURL: server.baseURL });
    const err = await failureOf(llm.stream(REQ).result);
    expect(err.code).toBe(code);
    expect(err.message).not.toContain('SECRET-DETAIL');
    expect(err.detail ?? '').not.toContain('SECRET-DETAIL');
  });

  it('maps HTTP 429 to rate-limited', async () => {
    const server = await fakeAnthropic(() => ({ status: 429, json: apiError('rate_limit_error', 'slow down'), headers: { 'x-should-retry': 'false' } }));
    close = server.close;
    const llm = new AnthropicApiClient({ getApiKey: () => 'k', baseURL: server.baseURL });
    expect((await failureOf(llm.stream(REQ).result)).code).toBe('rate-limited');
  });

  it('maps an unreachable server to "network"', async () => {
    const llm = new AnthropicApiClient({ getApiKey: () => 'k', baseURL: 'http://127.0.0.1:9' });
    expect((await failureOf(llm.stream(REQ).result)).code).toBe('network');
  }, 20_000);

  it('maps an aborted request to "aborted"', async () => {
    const server = await fakeAnthropic(() => ({ status: 200, sse: messageStream(['ok']) }));
    close = server.close;
    const abort = new AbortController();
    abort.abort();
    const llm = new AnthropicApiClient({ getApiKey: () => 'k', baseURL: server.baseURL });
    expect((await failureOf(llm.stream({ ...REQ, signal: abort.signal }).result)).code).toBe('aborted');
  });

  it('reports a refusal as a failure with its own message', async () => {
    const events = messageStream(['']).map((e) => e.replace('"stop_reason":"end_turn"', '"stop_reason":"refusal"'));
    const server = await fakeAnthropic(() => ({ status: 200, sse: events }));
    close = server.close;
    const llm = new AnthropicApiClient({ getApiKey: () => 'k', baseURL: server.baseURL });
    const err = await failureOf(llm.stream(REQ).result);
    expect(err.code).toBe('failed');
    expect(err.message).toMatch(/declined/);
  });
});

/* ------------------------------------------------ claude-subscription backend */

type FakeMessage = Record<string, unknown>;
const textDelta = (text: string): FakeMessage => ({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } });
const init: FakeMessage = { type: 'system', subtype: 'init', apiKeySource: 'none', model: 'claude-haiku-5-5', tools: [], mcp_servers: [] };
const success = (result: string): FakeMessage => ({
  type: 'result', subtype: 'success', is_error: false, result, duration_api_ms: 480, ttft_ms: 300,
  usage: { input_tokens: 400, output_tokens: 9, cache_read_input_tokens: 0 },
});
const errorResult = (result: string): FakeMessage => ({ ...success(result), is_error: true });

/** A stand-in for the Agent SDK's `startup()`: every helper answers from `answer`, and everything done to it is recorded. */
function fakeSdk(answer: (prompt: string, n: number) => FakeMessage[] | Error = () => [init, textDelta('你'), textDelta('好'), success('你好')], startDelayMs = 0) {
  const helpers: { options: Record<string, unknown>; queries: string[]; closed: number; aborted: boolean }[] = [];
  let failStartup: Error | null = null;
  const sdk: AgentSdk = {
    startup: async ({ options }) => {
      const helper = { options: options as Record<string, unknown>, queries: [] as string[], closed: 0, aborted: false };
      helpers.push(helper);
      const controller = options.abortController!;
      controller.signal.addEventListener('abort', () => (helper.aborted = true));
      if (startDelayMs) await new Promise((r) => setTimeout(r, startDelayMs));
      if (failStartup) throw failStartup;
      return {
        query: (prompt: string) => {
          helper.queries.push(prompt);
          const n = helpers.reduce((sum, h) => sum + h.queries.length, 0);
          const messages = answer(prompt, n);
          return Object.assign(
            (async function* () {
              if (messages instanceof Error) throw messages;
              for (const message of messages) {
                await new Promise((r) => setTimeout(r, 1));
                if (controller.signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
                yield message;
              }
            })(),
            { close: () => void helper.closed++ },
          );
        },
        close: () => void helper.closed++,
        [Symbol.asyncDispose]: async () => undefined,
      } as never;
    },
  };
  return { sdk, helpers, failStartupWith: (err: Error | null) => (failStartup = err) };
}

const DIRTY_ENV = {
  HOME: '/Users/someone',
  PATH: '/usr/bin',
  LANG: 'en_US.UTF-8',
  ANTHROPIC_API_KEY: 'stray-key',
  ANTHROPIC_AUTH_TOKEN: 'stray-token',
  ANTHROPIC_BASE_URL: 'https://elsewhere.example',
  CLAUDE_CODE_USE_BEDROCK: '1',
  CLAUDE_CODE_USE_VERTEX: '1',
  AWS_SECRET_ACCESS_KEY: 'aws',
  CLAUDECODE: '1',
  CLAUDE_CODE_ENTRYPOINT: 'desktop',
  CLAUDE_CODE_OAUTH_TOKEN: 'subscription-token-from-setup-token',
  NOTE_TAKER_USER_DATA: '/tmp/x',
};

function subscription(sdk: AgentSdk, extra: Partial<ConstructorParameters<typeof ClaudeSubscriptionClient>[0]> = {}) {
  return new ClaudeSubscriptionClient({ processEnv: DIRTY_ENV, cwd: '/tmp/empty-helper-dir', loadSdk: async () => sdk, ...extra });
}

describe('ClaudeSubscriptionClient', () => {
  it('never lets an API key, an auth token, a base URL or a cloud switch reach the helper', () => {
    const env = subscriptionEnv(DIRTY_ENV);
    expect(Object.keys(env).filter((name) => /ANTHROPIC|AWS|BEDROCK|VERTEX|NOTE_TAKER|^CLAUDECODE$|ENTRYPOINT/.test(name))).toEqual([]);
    expect(env).toMatchObject({ HOME: '/Users/someone', PATH: '/usr/bin', LANG: 'en_US.UTF-8' });
    // The documented subscription credential from `claude setup-token` passes through untouched.
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe('subscription-token-from-setup-token');
    expect(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe('1');
  });

  it('configures the helper as a pure text generator', () => {
    const options = textOnlyOptions(REQ, { env: { HOME: '/h' }, cwd: '/tmp/empty' });
    expect(options).toMatchObject({
      model: 'claude-haiku-5-5',
      systemPrompt: 'You translate.', // ours, replacing Claude Code's own
      tools: [], // no built-in tools: no files, no shell, no web
      mcpServers: {},
      strictMcpConfig: true,
      settingSources: [], // no user/project settings, no CLAUDE.md
      persistSession: false, // nothing written to ~/.claude/projects
      maxTurns: 1,
      includePartialMessages: true,
      thinking: { type: 'disabled' },
      cwd: '/tmp/empty',
      env: { HOME: '/h' },
    });
    expect(options).not.toHaveProperty('pathToClaudeCodeExecutable');
    expect(textOnlyOptions({ ...REQ, reasoning: 'default' }, { env: {}, cwd: '/', executablePath: '/opt/claude' })).toMatchObject({ pathToClaudeCodeExecutable: '/opt/claude' });
    expect(textOnlyOptions({ ...REQ, reasoning: 'default' }, { env: {}, cwd: '/' })).not.toHaveProperty('thinking');
  });

  it('streams the answer and passes the cleaned environment to the helper', async () => {
    const { sdk, helpers } = fakeSdk();
    const llm = subscription(sdk, { poolSize: 0 });
    const stream = llm.stream(REQ);
    expect(await collect(stream)).toEqual(['你', '好']);
    const result = await stream.result;
    expect(result.detail).toMatchObject({ warm: false, apiMs: 480, helperTtftMs: 300, inputTokens: 400 });
    expect(helpers).toHaveLength(1);
    expect(helpers[0]!.queries).toEqual(['Hello']);
    expect(helpers[0]!.options.env).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(helpers[0]!.options.systemPrompt).toBe('You translate.');
    await llm.dispose();
  });

  it('keeps warm helpers ready, uses each for exactly one request, and replaces it', async () => {
    const { sdk, helpers } = fakeSdk();
    const llm = subscription(sdk, { poolSize: 2 });
    llm.prepare(REQ);
    await new Promise((r) => setTimeout(r, 5));
    expect(helpers).toHaveLength(2);
    expect(llm.warmCount()).toBe(2);

    const first = await llm.stream(REQ).result;
    expect(first.detail.warm).toBe(true);
    await llm.stream({ ...REQ, messages: [{ role: 'user', content: 'Second' }] }).result;
    await new Promise((r) => setTimeout(r, 5));

    // Two requests used two different helpers, one prompt each: no conversation can grow across requests.
    const used = helpers.filter((h) => h.queries.length > 0);
    expect(used.map((h) => h.queries)).toEqual([['Hello'], ['Second']]);
    expect(helpers.every((h) => h.queries.length <= 1)).toBe(true);
    // Each used helper was closed, and the pool is full again.
    expect(used.every((h) => h.closed >= 1)).toBe(true);
    expect(llm.warmCount()).toBe(2);
    await llm.dispose();
    expect(llm.warmCount()).toBe(0);
    expect(helpers.filter((h) => h.queries.length === 0).every((h) => h.closed >= 1 || h.aborted)).toBe(true);
  });

  it('closes helpers warmed for another prompt when the prompt changes (another language pair)', async () => {
    const { sdk, helpers } = fakeSdk();
    const llm = subscription(sdk, { poolSize: 1 });
    llm.prepare(REQ);
    await new Promise((r) => setTimeout(r, 5));
    llm.prepare({ ...REQ, system: 'You translate German.' });
    await new Promise((r) => setTimeout(r, 5));
    expect(helpers).toHaveLength(2);
    expect(helpers[0]!.closed + Number(helpers[0]!.aborted)).toBeGreaterThan(0);
    expect(llm.warmCount()).toBe(1);
    await llm.dispose();
  });

  it('closes idle helpers after the idle time', async () => {
    const { sdk, helpers } = fakeSdk();
    const llm = subscription(sdk, { poolSize: 1, idleMs: 20 });
    llm.prepare(REQ);
    await new Promise((r) => setTimeout(r, 60));
    expect(llm.warmCount()).toBe(0);
    expect(helpers[0]!.closed + Number(helpers[0]!.aborted)).toBeGreaterThan(0);
    await llm.dispose();
  });

  it('maps "not logged in" to its own code and message', async () => {
    const { sdk } = fakeSdk(() => [init, { type: 'assistant', error: 'authentication_failed', message: {} }, errorResult('Not logged in · Please run /login')]);
    const llm = subscription(sdk, { poolSize: 0 });
    const err = await failureOf(llm.stream(REQ).result);
    expect(err.code).toBe('not-logged-in');
    expect(err.message).toMatch(/not signed in/i);
    await llm.dispose();
  });

  it('maps a rejected usage limit to its own code, with the reset time when known', async () => {
    const resetsAt = Math.floor(Date.now() / 1000) + 3600;
    const { sdk } = fakeSdk(() => [
      init,
      { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt } },
      { type: 'assistant', error: 'rate_limit', message: {} },
      errorResult("You've hit your session limit · resets 5pm"),
    ]);
    const llm = subscription(sdk, { poolSize: 0 });
    const err = await failureOf(llm.stream(REQ).result);
    expect(err.code).toBe('usage-limit');
    expect(err.message).toMatch(/usage limit/);
    expect(err.message).toMatch(/resets at/);
    await llm.dispose();
  });

  it('tells the failure kinds apart from structured fields and from the documented texts', () => {
    expect(mapResultError(null, null, 'Not logged in · Please run /login').code).toBe('not-logged-in');
    expect(mapResultError(null, null, 'Invalid API key · Please run /login').code).toBe('not-logged-in');
    expect(mapResultError('oauth_org_not_allowed', null, '').code).toBe('not-logged-in');
    expect(mapResultError(null, null, "You've hit your weekly limit").code).toBe('usage-limit');
    expect(mapResultError('rate_limit', null, '').code).toBe('usage-limit');
    expect(mapResultError(null, {}, '').code).toBe('usage-limit');
    expect(mapResultError('overloaded', null, '').code).toBe('overloaded');
    expect(mapResultError('server_error', null, '').code).toBe('overloaded');
    expect(mapResultError('billing_error', null, '').code).toBe('failed');
    expect(mapResultError('unknown', null, 'something else').code).toBe('failed');
    // A usage limit and a missing login are never confused with each other.
    expect(mapResultError('authentication_failed', null, '').code).not.toBe(mapResultError('rate_limit', null, '').code);
  });

  it('a warning that the limit is near is not an error', async () => {
    const { sdk } = fakeSdk(() => [init, { type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning' } }, textDelta('ok'), success('ok')]);
    const llm = subscription(sdk, { poolSize: 0 });
    expect((await llm.stream(REQ).result).text).toBe('ok');
    await llm.dispose();
  });

  it('emits the final text when the helper sent no partial messages', async () => {
    const { sdk } = fakeSdk(() => [init, success('whole answer')]);
    const llm = subscription(sdk, { poolSize: 0 });
    expect(await collect(llm.stream(REQ))).toEqual(['whole answer']);
    await llm.dispose();
  });

  it('reports a helper that cannot start as backend-unavailable, and recovers when it can', async () => {
    const fake = fakeSdk();
    fake.failStartupWith(new Error('spawn claude ENOENT'));
    const llm = subscription(fake.sdk, { poolSize: 1 });
    expect((await failureOf(llm.stream(REQ).result)).code).toBe('backend-unavailable');
    fake.failStartupWith(null);
    await new Promise((r) => setTimeout(r, 5));
    expect((await llm.stream(REQ).result).text).toBe('你好');
    await llm.dispose();
  });

  it('a warm helper that died while waiting is replaced without the request failing', async () => {
    // The first helper (the warm one) cannot be written to any more; later ones work.
    const { sdk, helpers } = fakeSdk((_prompt, n) => (n === 1 ? new Error('ProcessTransport is not ready for writing') : [init, textDelta('你好'), success('你好')]));
    const llm = subscription(sdk, { poolSize: 1 });
    llm.prepare(REQ);
    await new Promise((r) => setTimeout(r, 5));
    const result = await llm.stream(REQ).result;
    expect(result.text).toBe('你好');
    expect(result.detail).toMatchObject({ warm: false, replacedDeadHelper: true });
    expect(helpers.filter((h) => h.queries.length === 1)).toHaveLength(2);
    await llm.dispose();
  });

  it('a helper that stops in the middle of an answer fails the request with its own message; text already shown is not repeated', async () => {
    let calls = 0;
    const sdk: AgentSdk = {
      startup: async () =>
        ({
          query: () => {
            calls++;
            return Object.assign(
              (async function* () {
                yield init as never;
                yield textDelta('[1] 你') as never;
                throw new Error('Claude Code process terminated by signal SIGKILL');
              })(),
              { close: () => undefined },
            );
          },
          close: () => undefined,
        }) as never,
    };
    const llm = subscription(sdk, { poolSize: 1 });
    llm.prepare(REQ);
    await new Promise((r) => setTimeout(r, 5));
    const stream = llm.stream(REQ);
    const seen: string[] = [];
    const err = await failureOf(
      (async () => {
        for await (const delta of stream) seen.push(delta);
      })(),
    );
    expect(err.code).toBe('backend-unavailable');
    expect(err.message).toBe('The Claude helper stopped unexpectedly. Try again.');
    expect(seen).toEqual(['[1] 你']);
    expect(calls).toBe(1); // no silent second attempt once text was shown
    await llm.dispose();
  });

  it('aborts the helper when the request is cancelled', async () => {
    const { sdk, helpers } = fakeSdk(() => [init, textDelta('a'), textDelta('b'), textDelta('c'), success('abc')]);
    const llm = subscription(sdk, { poolSize: 0 });
    const abort = new AbortController();
    const stream = llm.stream({ ...REQ, signal: abort.signal });
    const seen: string[] = [];
    const err = await failureOf(
      (async () => {
        for await (const delta of stream) {
          seen.push(delta);
          abort.abort();
        }
      })(),
    );
    expect(err.code).toBe('aborted');
    expect(seen).toEqual(['a']);
    expect(helpers[0]!.aborted).toBe(true);
    expect(helpers[0]!.closed).toBeGreaterThan(0);
    await llm.dispose();
  });

  it('refuses requests after dispose', async () => {
    const { sdk } = fakeSdk();
    const llm = subscription(sdk, { poolSize: 0 });
    await llm.dispose();
    expect((await failureOf(llm.stream(REQ).result)).code).toBe('backend-unavailable');
  });
});

/* -------------------------------------------------------------- LlmService */

describe('LlmService', () => {
  function service(options: { backend?: 'claude-subscription' | 'anthropic-api'; hasKey?: boolean } = {}) {
    const settings = { llmBackend: options.backend ?? ('claude-subscription' as const) };
    const subscriptionClient = new FakeLlmClient(() => ({ chunks: ['OK'] }));
    const apiClient = new FakeLlmClient(() => ({ chunks: ['OK'] }));
    const created: string[] = [];
    const llm = new LlmService({
      getSettings: () => settings,
      hasApiKey: () => options.hasKey ?? false,
      model: 'claude-haiku-5-5',
      backends: {
        'claude-subscription': () => (created.push('subscription'), subscriptionClient),
        'anthropic-api': () => (created.push('api'), apiClient),
      },
    });
    return { llm, settings, subscriptionClient, apiClient, created };
  }

  it('uses the backend the setting names, from one request to the next, creating each once', async () => {
    const { llm, settings, subscriptionClient, apiClient, created } = service({ hasKey: true });
    expect(llm.backend).toBe('claude-subscription');
    await llm.stream(REQ).result;
    await llm.stream(REQ).result;
    settings.llmBackend = 'anthropic-api' as never;
    expect(llm.backend).toBe('anthropic-api');
    await llm.stream(REQ).result;
    expect(subscriptionClient.requests).toHaveLength(2);
    expect(apiClient.requests).toHaveLength(1);
    expect(created).toEqual(['subscription', 'api']);
  });

  it('status: unknown until tried, ready after a success, the error after a failure, never for a cancel', async () => {
    const { llm, subscriptionClient } = service();
    expect(llm.status()).toEqual({ backend: 'claude-subscription', state: 'unknown', error: null, model: 'claude-haiku-5-5' });
    await llm.stream(REQ).result;
    expect(llm.status().state).toBe('ready');
    subscriptionClient.setScript(() => ({ error: new LlmFailure('not-logged-in') }));
    await failureOf(llm.stream(REQ).result);
    expect(llm.status()).toMatchObject({ state: 'error', error: { code: 'not-logged-in' } });
    subscriptionClient.setScript(() => ({ error: new LlmFailure('aborted') }));
    await failureOf(llm.stream(REQ).result);
    expect(llm.status().error?.code).toBe('not-logged-in');
  });

  it('status: the API backend without a stored key is an error before anything is tried', () => {
    expect(service({ backend: 'anthropic-api', hasKey: false }).llm.status()).toMatchObject({ backend: 'anthropic-api', state: 'error', error: { code: 'no-api-key' } });
    expect(service({ backend: 'anthropic-api', hasKey: true }).llm.status().state).toBe('unknown');
  });

  it('test(): one tiny request; reports timing on success and the error otherwise', async () => {
    const { llm, subscriptionClient } = service();
    const ok = await llm.test();
    expect(ok).toMatchObject({ ok: true, backend: 'claude-subscription', model: 'claude-haiku-5-5' });
    expect(subscriptionClient.requests[0]).toMatchObject({ maxTokens: 16, reasoning: 'none', model: 'claude-haiku-5-5' });
    subscriptionClient.setScript(() => ({ error: new LlmFailure('usage-limit') }));
    expect(await llm.test()).toMatchObject({ ok: false, backend: 'claude-subscription', error: { code: 'usage-limit' } });
    expect(llm.status().state).toBe('error');
  });

  it('an override (the fake backend of dev runs) replaces every backend', async () => {
    const fake = new FakeLlmClient(() => ({ chunks: ['x'] }));
    const llm = new LlmService({
      getSettings: () => ({ llmBackend: 'anthropic-api' }),
      hasApiKey: () => false,
      model: 'm',
      backends: { 'claude-subscription': () => { throw new Error('unused'); }, 'anthropic-api': () => { throw new Error('unused'); } },
      override: fake,
    });
    expect(llm.backend).toBe('fake');
    expect((await llm.stream(REQ).result).text).toBe('x');
    expect(llm.status().state).toBe('ready');
  });
});
