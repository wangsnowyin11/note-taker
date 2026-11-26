import { FRAME_BYTES, FRAME_MS, frameCount } from './wav.ts';

export type Clock = {
  /** Monotonic milliseconds. */
  now(): number;
  sleep(ms: number): Promise<void>;
};

export const realClock: Clock = {
  now: () => performance.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

export type PaceOptions = {
  /** PCM per channel, all the same length. */
  channels: Buffer[];
  /** Called once per frame per channel, in order. */
  onFrame: (channel: number, pcm: Buffer, frameIndex: number) => void;
  /** 1 = real time. Larger values send faster (not valid for latency numbers). */
  speed?: number;
  frameMs?: number;
  frameBytes?: number;
  clock?: Clock;
  signal?: AbortSignal;
};

export type PaceResult = {
  framesSent: number;
  audioMs: number;
  /** Wall time the whole send took. */
  elapsedMs: number;
  /** Largest amount any frame was sent behind schedule. */
  maxLateMs: number;
};

/** When frame `index` is due, in ms after the first frame. */
export function frameDueMs(index: number, frameMs = FRAME_MS, speed = 1): number {
  return (index * frameMs) / speed;
}

/**
 * Sends frames on a fixed schedule: frame i is due at `t0 + i * frameMs / speed`.
 * The schedule is absolute, so timer jitter does not accumulate; if the loop
 * falls behind it sends the overdue frames immediately and catches up.
 */
export async function pace(opts: PaceOptions): Promise<PaceResult> {
  const { channels, onFrame, signal } = opts;
  const speed = opts.speed ?? 1;
  const frameMs = opts.frameMs ?? FRAME_MS;
  const frameBytes = opts.frameBytes ?? FRAME_BYTES;
  const clock = opts.clock ?? realClock;
  if (!(speed > 0)) throw new Error('speed must be > 0');
  const length = channels[0]?.length ?? 0;
  if (channels.some((c) => c.length !== length)) throw new Error('channels must have equal length');

  const total = frameCount(length, frameBytes);
  const t0 = clock.now();
  let maxLateMs = 0;
  let sent = 0;
  for (let i = 0; i < total; i++) {
    if (signal?.aborted) break;
    const wait = t0 + frameDueMs(i, frameMs, speed) - clock.now();
    if (wait > 0) await clock.sleep(wait);
    if (signal?.aborted) break;
    const late = clock.now() - (t0 + frameDueMs(i, frameMs, speed));
    if (late > maxLateMs) maxLateMs = late;
    const off = i * frameBytes;
    for (let ch = 0; ch < channels.length; ch++) {
      const src = channels[ch]!;
      let frame = src.subarray(off, off + frameBytes);
      if (frame.length < frameBytes) {
        const padded = Buffer.alloc(frameBytes);
        frame.copy(padded);
        frame = padded;
      }
      onFrame(ch, frame, i);
    }
    sent++;
  }
  return { framesSent: sent, audioMs: sent * frameMs, elapsedMs: clock.now() - t0, maxLateMs };
}
