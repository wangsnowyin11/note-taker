/**
 * What the renderer may know about the Claude connection (M2-F): which backend
 * is selected, whether it works, and why not. No credential ever appears here.
 */
import type { LlmBackendId } from './settings';

/**
 * Stable codes for a failed model call. The UI maps a code to an action
 * (sign in, add a key, wait, retry); `message` is the sentence shown to the user.
 */
export type LlmErrorCode =
  /** Subscription backend: no Claude Code sign-in on this computer (or it expired). */
  | 'not-logged-in'
  /** Subscription backend: the plan's usage limit is used up until it resets. */
  | 'usage-limit'
  /** API backend: no `anthropic` key is stored. */
  | 'no-api-key'
  /** API backend: the key was refused. */
  | 'invalid-api-key'
  /** Too many requests right now; retrying shortly usually works. */
  | 'rate-limited'
  /** The service is overloaded or had a server error. */
  | 'overloaded'
  /** No connection to the service. */
  | 'network'
  /** The backend could not be started (helper process missing or crashed). */
  | 'backend-unavailable'
  /** The model returned text that could not be matched to the sentences asked for. */
  | 'bad-output'
  /** Cancelled on purpose. Not shown as an error. */
  | 'aborted'
  | 'failed';

export const LLM_ERROR_CODES = [
  'not-logged-in',
  'usage-limit',
  'no-api-key',
  'invalid-api-key',
  'rate-limited',
  'overloaded',
  'network',
  'backend-unavailable',
  'bad-output',
  'aborted',
  'failed',
] as const satisfies readonly LlmErrorCode[];

export type LlmError = {
  code: LlmErrorCode;
  /** One or two plain sentences for the user. Never contains a key, a token or transcript text. */
  message: string;
};

/** `llm.getStatus`: a cheap look, no model call. */
export type LlmStatus = {
  backend: LlmBackendId;
  /**
   * `ready`: the last call or test worked. `unknown`: not tried yet in this
   * run. `error`: the last call or test failed, or a requirement is visibly
   * missing (no key stored for the API backend).
   */
  state: 'ready' | 'unknown' | 'error';
  error: LlmError | null;
  /** Model used for translation. */
  model: string;
};

/** `llm.test`: one tiny real request. */
export type LlmTestResult =
  | {
      ok: true;
      backend: LlmBackendId;
      model: string;
      /** Milliseconds from the request to the first text. */
      firstTextMs: number;
      totalMs: number;
    }
  | { ok: false; backend: LlmBackendId; error: LlmError };
