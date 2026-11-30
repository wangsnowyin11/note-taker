/**
 * Bounded concurrency with priorities: at most `max` holders; when a slot
 * frees, the waiter with the lowest priority number gets it (first come first
 * served within a priority). A waiter whose signal aborts leaves the queue.
 */
export class PrioritySemaphore {
  private active = 0;
  private seq = 0;
  private readonly waiting: { priority: number; seq: number; grant: () => void }[] = [];

  constructor(private readonly max: number) {}

  /** Resolves with the release function. Rejects with the signal's reason if aborted while waiting. */
  acquire(priority: number, signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    if (this.active < this.max) {
      this.active++;
      return Promise.resolve(this.releaser());
    }
    return new Promise((resolve, reject) => {
      const entry = {
        priority,
        seq: this.seq++,
        grant: () => {
          signal?.removeEventListener('abort', onAbort);
          resolve(this.releaser());
        },
      };
      const onAbort = (): void => {
        const at = this.waiting.indexOf(entry);
        if (at !== -1) this.waiting.splice(at, 1);
        reject(abortReason(signal!));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiting.push(entry);
    });
  }

  get inUse(): number {
    return this.active;
  }

  private releaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiting.sort((a, b) => a.priority - b.priority || a.seq - b.seq).shift();
      // The slot passes straight to the next waiter; `active` only drops when nobody waits.
      if (next) next.grant();
      else this.active--;
    };
  }
}

function abortReason(signal: AbortSignal): Error {
  const err = new Error('Aborted');
  err.name = 'AbortError';
  return signal.reason instanceof Error ? signal.reason : err;
}
