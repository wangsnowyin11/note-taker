import type Anthropic from '@anthropic-ai/sdk';
import { createLlmStream } from './stream';
import { LlmFailure, type LlmClient, type LlmRequest, type LlmStream } from './types';

export const ANTHROPIC_API_BASE_URL = 'https://api.anthropic.com';

export type AnthropicApiClientOptions = {
  /** Reads the `anthropic` provider key from secure storage at each request; null when none is stored. Never logged. */
  getApiKey: () => string | null;
  /** Tests point this at a local fake server. The environment is never consulted. */
  baseURL?: string;
  /** Tests inject the SDK; the app loads it on first use. */
  loadSdk?: () => Promise<typeof Anthropic>;
};

/**
 * `anthropic-api` backend: the official Anthropic TypeScript SDK, streaming,
 * with a cache breakpoint on the constant system prompt.
 *
 * The client is built with an explicit key and base URL and no auth token, so
 * nothing from the environment (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`,
 * `ANTHROPIC_BASE_URL`) can change where requests go or who pays for them.
 */
export class AnthropicApiClient implements LlmClient {
  readonly backend = 'anthropic-api' as const;
  private sdk: Promise<typeof Anthropic> | null = null;
  private cached: { key: string; client: Anthropic } | null = null;

  constructor(private readonly options: AnthropicApiClientOptions) {}

  private loadSdk(): Promise<typeof Anthropic> {
    this.sdk ??= this.options.loadSdk ? this.options.loadSdk() : import('@anthropic-ai/sdk').then((m) => m.default);
    return this.sdk;
  }

  prepare(): void {
    // Loading the SDK is the only local cost; the connection opens with the first request.
    void this.loadSdk().catch(() => undefined);
  }

  stream(req: LlmRequest): LlmStream {
    return createLlmStream(async (emit) => {
      const key = this.options.getApiKey();
      if (!key) throw new LlmFailure('no-api-key');
      const Sdk = await this.loadSdk();
      if (this.cached?.key !== key) {
        this.cached = {
          key,
          client: new Sdk({
            apiKey: key,
            authToken: null,
            baseURL: this.options.baseURL ?? ANTHROPIC_API_BASE_URL,
            maxRetries: 1,
            timeout: 60_000,
          }),
        };
      }
      try {
        const stream = this.cached.client.messages.stream(
          {
            model: req.model,
            max_tokens: req.maxTokens,
            // The system prompt is constant per kind of call (per language pair for
            // translation), so everything up to here is one cacheable prefix. Prompts
            // shorter than the model's minimum are simply not cached.
            system: [{ type: 'text', text: req.system, cache_control: { type: 'ephemeral' } }],
            messages: req.messages.map((m) => ({ role: m.role, content: m.content })),
            ...(req.reasoning === 'none' ? { thinking: { type: 'disabled' as const } } : {}),
            ...(req.effort ? { output_config: { effort: req.effort } } : {}),
          },
          { signal: req.signal },
        );
        for await (const event of stream) {
          if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') emit(event.delta.text);
        }
        const message = await stream.finalMessage();
        if (message.stop_reason === 'refusal') throw new LlmFailure('failed', 'Claude declined this request.');
        return {
          inputTokens: message.usage.input_tokens,
          outputTokens: message.usage.output_tokens,
          cacheReadTokens: message.usage.cache_read_input_tokens ?? 0,
          cacheWriteTokens: message.usage.cache_creation_input_tokens ?? 0,
          stopReason: message.stop_reason,
        };
      } catch (err) {
        throw mapApiError(Sdk, err, req.signal);
      }
    });
  }

  async dispose(): Promise<void> {
    this.cached = null;
  }
}

function mapApiError(Sdk: typeof Anthropic, err: unknown, signal?: AbortSignal): LlmFailure {
  if (err instanceof LlmFailure) return err;
  if (err instanceof Sdk.APIUserAbortError || signal?.aborted) return new LlmFailure('aborted');
  // Most specific first. The SDK's messages can quote the request, so only the status reaches the log.
  if (err instanceof Sdk.AuthenticationError) return new LlmFailure('invalid-api-key', undefined, 'HTTP 401');
  if (err instanceof Sdk.PermissionDeniedError) {
    return new LlmFailure('invalid-api-key', 'This Claude API key is not allowed to use the model. Check the key in Settings.', 'HTTP 403');
  }
  if (err instanceof Sdk.RateLimitError) return new LlmFailure('rate-limited', undefined, 'HTTP 429');
  if (err instanceof Sdk.APIConnectionError) return new LlmFailure('network', undefined, err.name);
  if (err instanceof Sdk.APIError) {
    const status = typeof err.status === 'number' ? err.status : 0;
    if (status >= 500) return new LlmFailure('overloaded', undefined, `HTTP ${status}`);
    return new LlmFailure('failed', undefined, `HTTP ${status}`);
  }
  return new LlmFailure('failed', undefined, err instanceof Error ? err.name : 'unknown error');
}
