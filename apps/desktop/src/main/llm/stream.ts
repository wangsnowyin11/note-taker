import { toLlmFailure, type LlmResult, type LlmStream } from './types';

/**
 * Builds an `LlmStream` from a producer that calls `emit` for each text delta
 * and resolves with its backend-specific measurements. Timing (first token,
 * total) is measured here, the same way for every backend. The producer starts
 * at once; deltas are buffered until the consumer asks for them.
 */
export function createLlmStream(
  produce: (emit: (delta: string) => void) => Promise<LlmResult['detail'] | void>,
  now: () => number = () => performance.now(),
): LlmStream {
  const startedAt = now();
  const queue: string[] = [];
  let text = '';
  let firstTokenMs: number | null = null;
  let finished = false;
  let failure: Error | null = null;
  let wake: (() => void) | null = null;
  const notify = (): void => {
    wake?.();
    wake = null;
  };

  const result: Promise<LlmResult> = produce((delta) => {
    if (delta === '' || finished) return;
    firstTokenMs ??= now() - startedAt;
    text += delta;
    queue.push(delta);
    notify();
  }).then(
    (detail) => {
      finished = true;
      notify();
      return { text, firstTokenMs, totalMs: now() - startedAt, detail: detail ?? {} };
    },
    (err: unknown) => {
      finished = true;
      failure = toLlmFailure(err);
      notify();
      throw failure;
    },
  );
  // A consumer that only iterates must not cause an unhandled rejection.
  result.catch(() => undefined);

  return {
    result,
    async *[Symbol.asyncIterator]() {
      for (;;) {
        while (queue.length > 0) yield queue.shift()!;
        if (failure) throw failure;
        if (finished) return;
        await new Promise<void>((resolve) => (wake = resolve));
      }
    },
  };
}
