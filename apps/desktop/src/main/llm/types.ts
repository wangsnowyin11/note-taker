/**
 * `LlmClient`: the one small interface every Claude call in the app goes
 * through (TECH_DESIGN, "Claude access"). Streaming text generation only: a
 * system prompt, messages, a model; text deltas out. No tools, no files.
 *
 * Backends: `claude-subscription` (Claude Agent SDK on the Claude Code login),
 * `anthropic-api` (Anthropic SDK with a stored key), and a fake for tests.
 */
import type { LlmError, LlmErrorCode } from '@shared/llm';
import type { LlmBackendId } from '@shared/settings';

export type LlmMessage = { role: 'user' | 'assistant'; content: string };

export type LlmRequest = {
  /** Constant per kind of call (and per language pair for translation), so it can be cached and pre-warmed. */
  system: string;
  /** Must end with a user message. */
  messages: LlmMessage[];
  model: string;
  /** Upper bound on the answer. Backends that cannot set it per request ignore it. */
  maxTokens: number;
  /**
   * `none`: answer directly, no extended thinking (the latency-critical path).
   * `default`: whatever the model does by default.
   */
  reasoning?: 'none' | 'default';
  /**
   * How much effort the model spends when it does reason (`reasoning` not
   * `none`). Omitted: the model's default. Added for M3 "Ask", which uses a
   * model that cannot have its thinking switched off.
   */
  effort?: 'low' | 'medium' | 'high';
  signal?: AbortSignal;
};

export type LlmResult = {
  /** Everything that was streamed, concatenated. */
  text: string;
  /** Milliseconds from `stream()` to the first text delta; null when no text came. */
  firstTokenMs: number | null;
  /** Milliseconds from `stream()` to the end of the answer. */
  totalMs: number;
  /** Backend-specific measurements for the latency log (numbers and flags only, never text). */
  detail: Record<string, number | boolean | string | null>;
};

/** Text deltas as they arrive; `result` settles when the answer is complete (or rejects with an `LlmFailure`). */
export interface LlmStream extends AsyncIterable<string> {
  readonly result: Promise<LlmResult>;
}

export type LlmBackendName = LlmBackendId | 'fake';

export interface LlmClient {
  readonly backend: LlmBackendName;
  stream(req: LlmRequest): LlmStream;
  /**
   * Optional: get ready for requests with this system prompt and model (start
   * a helper process, open a connection). Must be cheap to call repeatedly and
   * must not call the model.
   */
  prepare?(req: Pick<LlmRequest, 'system' | 'model' | 'reasoning' | 'effort'>): void;
  dispose(): Promise<void>;
}

/** The only error an `LlmClient` throws. `message` is written for the user. */
export class LlmFailure extends Error {
  constructor(
    readonly code: LlmErrorCode,
    message?: string,
    /** Developer detail for the log. Never a key, a token or transcript text. */
    readonly detail?: string,
  ) {
    super(message ?? DEFAULT_MESSAGES[code]);
    this.name = 'LlmFailure';
  }
  toLlmError(): LlmError {
    return { code: this.code, message: this.message };
  }
}

export const DEFAULT_MESSAGES: Record<LlmErrorCode, string> = {
  'not-logged-in':
    'Claude is not signed in on this Mac. Sign in to Claude Code once (Settings shows how), or switch to an API key in Settings.',
  'usage-limit': 'Your Claude plan has reached its usage limit. Translation works again when the limit resets, or switch to an API key in Settings.',
  'no-api-key': 'No Claude API key is saved. Add one in Settings, or switch to your Claude subscription there.',
  'invalid-api-key': 'The Claude API key was not accepted. Replace it in Settings.',
  'rate-limited': 'Claude is receiving too many requests right now. Try again in a moment.',
  overloaded: 'Claude is busy or had a problem on its side. Try again in a moment.',
  network: 'Could not reach Claude. Check the internet connection and try again.',
  'backend-unavailable': 'The Claude helper could not be started on this Mac.',
  'bad-output': 'The translation came back in a form the app could not use. Try again.',
  aborted: 'Cancelled.',
  failed: 'The request to Claude failed. Try again.',
};

export function toLlmFailure(err: unknown): LlmFailure {
  if (err instanceof LlmFailure) return err;
  if (isAbortError(err)) return new LlmFailure('aborted');
  return new LlmFailure('failed', undefined, err instanceof Error ? err.message : String(err));
}

export function isAbortError(err: unknown): boolean {
  return err instanceof Error && (err.name === 'AbortError' || err.name === 'APIUserAbortError');
}
