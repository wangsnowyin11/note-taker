import { createLlmStream } from './stream';
import { LlmFailure, type LlmClient, type LlmRequest, type LlmStream } from './types';

/** What the fake answers to one request. */
export type FakeAnswer = {
  /** Text deltas, in order. */
  chunks?: string[];
  /** Fail (after `chunks`, if any) with this. */
  error?: LlmFailure;
  /** Wait before the first chunk / between chunks. Honours the abort signal. */
  firstDelayMs?: number;
  chunkDelayMs?: number;
};

export type FakeScript = (req: LlmRequest, callIndex: number) => FakeAnswer | Promise<FakeAnswer>;

/**
 * In-memory `LlmClient` for tests and for `npm run test:e2e`. It records every
 * request and answers from a script. Aborting a request rejects it with
 * `LlmFailure('aborted')`, like the real backends.
 */
export class FakeLlmClient implements LlmClient {
  readonly backend = 'fake' as const;
  readonly requests: LlmRequest[] = [];
  readonly prepared: Pick<LlmRequest, 'system' | 'model'>[] = [];
  /** Requests currently being answered. */
  active = 0;
  maxActive = 0;

  constructor(private script: FakeScript = echoTranslation()) {}

  setScript(script: FakeScript): void {
    this.script = script;
  }

  prepare(req: Pick<LlmRequest, 'system' | 'model'>): void {
    this.prepared.push(req);
  }

  stream(req: LlmRequest): LlmStream {
    const index = this.requests.length;
    this.requests.push(req);
    return createLlmStream(async (emit) => {
      this.active++;
      this.maxActive = Math.max(this.maxActive, this.active);
      try {
        const answer = await this.script(req, index);
        await pause(answer.firstDelayMs ?? 0, req.signal);
        for (const [i, chunk] of (answer.chunks ?? []).entries()) {
          if (i > 0) await pause(answer.chunkDelayMs ?? 0, req.signal);
          if (req.signal?.aborted) throw new LlmFailure('aborted');
          emit(chunk);
        }
        if (answer.error) throw answer.error;
        return { fake: true };
      } finally {
        this.active--;
      }
    });
  }

  async dispose(): Promise<void> {}
}

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new LlmFailure('aborted'));
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new LlmFailure('aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** The numbered sentences of a translation request, as the Translator writes them (`[n] text` inside `<sentences>`). */
export function parseNumberedSentences(userMessage: string): { index: number; text: string }[] {
  const out: { index: number; text: string }[] = [];
  for (const block of userMessage.matchAll(/<sentences\b[^>]*>\n([\s\S]*?)\n<\/sentences>/g)) {
    for (const line of block[1]!.split('\n')) {
      const m = /^\[(\d+)\] (.*)$/.exec(line);
      if (m) out.push({ index: Number(m[1]), text: m[2]! });
    }
  }
  return out;
}

export function targetLangOf(userMessage: string): string {
  return /<sentences\b[^>]*\bto="([^"]+)"/.exec(userMessage)?.[1] ?? '?';
}

/**
 * Default script: a deterministic stand-in for translation. Each sentence
 * comes back as `[n] ⟦lang⟧ original text`, streamed in small pieces, so a UI
 * test can tell translated text from source text and check the mapping.
 */
export function echoTranslation(options: { firstDelayMs?: number; chunkDelayMs?: number; chunkSize?: number } = {}): FakeScript {
  return (req) => {
    const user = req.messages.at(-1)?.content ?? '';
    const lang = targetLangOf(user);
    const sentences = parseNumberedSentences(user);
    // Not a translation request (the connection test): any short answer will do.
    if (sentences.length === 0) return { chunks: ['OK'], firstDelayMs: options.firstDelayMs };
    const full = sentences.map(({ index, text }) => `[${index}] ${fakeTranslate(text, lang)}`).join('\n');
    const size = options.chunkSize ?? 7;
    const chunks: string[] = [];
    for (let i = 0; i < full.length; i += size) chunks.push(full.slice(i, i + size));
    return { chunks, firstDelayMs: options.firstDelayMs, chunkDelayMs: options.chunkDelayMs };
  };
}

export function fakeTranslate(text: string, lang: string): string {
  return `⟦${lang}⟧ ${text}`;
}
