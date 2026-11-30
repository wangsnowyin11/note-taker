/**
 * Selects the Claude backend from the `llmBackend` setting and remembers
 * whether the last call worked, for the status line in Settings.
 */
import type { LlmError, LlmStatus, LlmTestResult } from '@shared/llm';
import type { LlmBackendId, Settings } from '@shared/settings';
import { createLogger } from '../log';
import { createLlmStream } from './stream';
import { LlmFailure, toLlmFailure, type LlmBackendName, type LlmClient, type LlmRequest, type LlmStream } from './types';

export * from './types';
export { AnthropicApiClient } from './anthropicApiClient';
export { ClaudeSubscriptionClient } from './claudeSubscriptionClient';
export { FakeLlmClient } from './fakeClient';

const log = createLogger('llm');

export type LlmServiceDeps = {
  getSettings: () => Pick<Settings, 'llmBackend'>;
  /** One client per backend, created on first use. */
  backends: Record<LlmBackendId, () => LlmClient>;
  /** True when an `anthropic` key is stored (its value is not needed here). */
  hasApiKey: () => boolean;
  /** Model the status and the connection test report. */
  model: string;
  /** Replaces every backend (tests, `NOTE_TAKER_LLM_BACKEND=fake` in dev runs). */
  override?: LlmClient;
};

/** The `LlmClient` the rest of the app uses. Follows the setting from one request to the next. */
export class LlmService implements LlmClient {
  private readonly clients = new Map<LlmBackendId, LlmClient>();
  private last: { backend: LlmBackendId; error: LlmError | null } | null = null;

  constructor(private readonly deps: LlmServiceDeps) {}

  get backend(): LlmBackendName {
    return this.deps.override?.backend ?? this.deps.getSettings().llmBackend;
  }

  private selected(): { id: LlmBackendId; client: LlmClient } {
    const id = this.deps.getSettings().llmBackend;
    if (this.deps.override) return { id, client: this.deps.override };
    let client = this.clients.get(id);
    if (!client) {
      client = this.deps.backends[id]();
      this.clients.set(id, client);
    }
    return { id, client };
  }

  prepare(req: Pick<LlmRequest, 'system' | 'model' | 'reasoning' | 'effort'>): void {
    try {
      this.selected().client.prepare?.(req);
    } catch (err) {
      log.warn('could not prepare the Claude backend', err);
    }
  }

  stream(req: LlmRequest): LlmStream {
    const { id, client } = this.selected();
    const inner = client.stream(req);
    return createLlmStream(async (emit) => {
      try {
        for await (const delta of inner) emit(delta);
        const result = await inner.result;
        this.last = { backend: id, error: null };
        return result.detail;
      } catch (err) {
        const failure = toLlmFailure(err);
        if (failure.code !== 'aborted') {
          this.last = { backend: id, error: failure.toLlmError() };
          log.warn(`${id} request failed: ${failure.code}${failure.detail ? ` (${failure.detail})` : ''}`);
        }
        throw failure;
      }
    });
  }

  status(): LlmStatus {
    const backend = this.deps.getSettings().llmBackend;
    const model = this.deps.model;
    if (!this.deps.override && backend === 'anthropic-api' && !this.deps.hasApiKey()) {
      return { backend, state: 'error', error: new LlmFailure('no-api-key').toLlmError(), model };
    }
    if (this.last?.backend !== backend) return { backend, state: 'unknown', error: null, model };
    return { backend, state: this.last.error ? 'error' : 'ready', error: this.last.error, model };
  }

  /** One tiny real request: proves the sign-in or the key works and shows how fast the first text comes. */
  async test(): Promise<LlmTestResult> {
    const backend = this.deps.getSettings().llmBackend;
    const model = this.deps.model;
    try {
      const result = await this.stream({
        system: 'You are a connection test. Reply with the single word OK.',
        messages: [{ role: 'user', content: 'Reply with OK.' }],
        model,
        maxTokens: 16,
        reasoning: 'none',
      }).result;
      if (result.firstTokenMs === null) throw new LlmFailure('failed', 'Claude answered with no text.');
      return { ok: true, backend, model, firstTextMs: Math.round(result.firstTokenMs), totalMs: Math.round(result.totalMs) };
    } catch (err) {
      return { ok: false, backend, error: toLlmFailure(err).toLlmError() };
    }
  }

  async dispose(): Promise<void> {
    await Promise.allSettled([...this.clients.values()].map((client) => client.dispose()));
    this.clients.clear();
  }
}
