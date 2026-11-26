import type { SessionContext, TranscriptSink, TranscriptSource } from '../session/seams';
import { rebaseEvent, type ReplayLog } from './replayLog';

export type ReplayTimers = {
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
};

const REAL_TIMERS: ReplayTimers = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

export type ReplayOptions = {
  /** 1 = real time, 4 = four times faster, `Infinity` = as fast as possible. Default 1. */
  speed?: number;
  timers?: ReplayTimers;
};

/**
 * Plays a saved event log through the same sink a live pipeline uses.
 * Events are emitted in file order, each no earlier than `atMs / speed` after
 * the start; when the last one has been emitted the session ends by itself.
 *
 * Timing is anchored to the start time rather than chained from event to
 * event, so timer jitter does not accumulate over a long log.
 */
export class ReplaySource implements TranscriptSource {
  private readonly speed: number;
  private readonly timers: ReplayTimers;
  private handle: unknown = null;
  private stopped = false;

  constructor(
    private readonly log: ReplayLog,
    options: ReplayOptions = {},
  ) {
    const speed = options.speed ?? 1;
    if (!(speed > 0)) throw new Error('Replay speed must be greater than zero.');
    this.speed = speed;
    this.timers = options.timers ?? REAL_TIMERS;
  }

  async start(ctx: SessionContext, sink: TranscriptSink): Promise<void> {
    const startedAt = this.timers.now();
    const { records } = this.log;
    let next = 0;

    const pump = (): void => {
      this.handle = null;
      while (!this.stopped && next < records.length) {
        const record = records[next]!;
        const wait = startedAt + record.atMs / this.speed - this.timers.now();
        if (wait > 0) {
          this.handle = this.timers.setTimeout(pump, wait);
          return;
        }
        next++;
        sink.emit(rebaseEvent(record.event, ctx.meetingId));
      }
      if (!this.stopped) sink.end();
    };

    // Always asynchronous, so the controller reaches `listening` before the first event.
    this.handle = this.timers.setTimeout(pump, 0);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.handle !== null) this.timers.clearTimeout(this.handle);
    this.handle = null;
  }
}
