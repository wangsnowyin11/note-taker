/**
 * `AudioSource` that plays recorded audio instead of capturing it: for tests,
 * for recording replay logs, and for running the whole pipeline (including a
 * real STT provider) without a microphone or any macOS permission.
 *
 * Input is either a directory holding `ch0.wav` (mic) and optionally
 * `ch1.wav` (system audio) - exactly what `keepRawAudio` and the helper's
 * `record` command write - or a single WAV file. All files must be 16 kHz
 * 16-bit PCM.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { CHANNEL_MIC, CHANNEL_SYSTEM, type Scenario } from '@shared/domain';
import { PipelineError, type AudioFrame, type AudioSource, type AudioSourceEvent } from '../session/seams';
import { FRAME_BYTES, FRAME_MS } from './protocol';
import { readPipelineWav } from './wav';

export type FileAudioSourceOptions = {
  /** A directory with `ch0.wav` [+ `ch1.wav`], or one `.wav` file. */
  path: string;
  /**
   * 1 = real time (default). Larger is faster. `Infinity` sends everything as
   * fast as the event loop allows, which is what tests use.
   */
  speed?: number;
  /**
   * What happens after the last frame. `stop` (default): frames stop and
   * `finished` resolves. `silence`: silent frames continue in real time until
   * `stop()`, like a meeting where nobody speaks, so a streaming provider's
   * connection stays healthy.
   */
  atEnd?: 'stop' | 'silence';
  /**
   * Channel a single mono file is played on. Default: system audio when the
   * scenario has two channels (a recording of other people is "the remote
   * side"), the microphone in `room`.
   */
  monoChannel?: number;
};

/** Loads the per-channel PCM for a scenario. Index = channel id; a missing channel is silence. */
export function loadChannels(path: string, scenario: Scenario, monoChannel?: number): Buffer[] {
  if (!existsSync(path)) throw new PipelineError('audio-failed', `Audio file not found: ${path}`);
  const channelCount = scenario === 'room' ? 1 : 2;
  let found: (Buffer | undefined)[];
  try {
    if (statSync(path).isDirectory()) {
      const files = [join(path, 'ch0.wav'), join(path, 'ch1.wav')];
      if (!existsSync(files[0]!)) throw new PipelineError('audio-failed', `No ch0.wav in ${path}`);
      found = files.map((file) => (existsSync(file) ? readPipelineWav(readFileSync(file), file)[0] : undefined));
    } else {
      const parts = readPipelineWav(readFileSync(path), path);
      if (parts.length === 2) {
        found = parts;
      } else {
        const target = monoChannel ?? (channelCount === 2 ? CHANNEL_SYSTEM : CHANNEL_MIC);
        found = [];
        found[target] = parts[0];
      }
    }
  } catch (err) {
    if (err instanceof PipelineError) throw err;
    throw new PipelineError('audio-failed', err instanceof Error ? err.message : String(err));
  }
  if (channelCount === 1) {
    // One channel only: use the mic file, or whatever single channel there is.
    return [found[CHANNEL_MIC] ?? found[CHANNEL_SYSTEM] ?? Buffer.alloc(0)];
  }
  const length = Math.max(found[0]?.length ?? 0, found[1]?.length ?? 0);
  return [0, 1].map((ch) => {
    const data = found[ch] ?? Buffer.alloc(0);
    if (data.length === length) return data;
    const padded = Buffer.alloc(length);
    data.copy(padded);
    return padded;
  });
}

export class FileAudioSource implements AudioSource {
  private readonly frameListeners: ((frame: AudioFrame) => void)[] = [];
  private readonly eventListeners: ((event: AudioSourceEvent) => void)[] = [];
  private stopped = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private resolveFinished!: () => void;
  /** Resolves when the last recorded frame has been emitted, or on `stop()`. */
  readonly finished: Promise<void> = new Promise((resolve) => (this.resolveFinished = resolve));

  constructor(private readonly options: FileAudioSourceOptions) {}

  onFrame(cb: (frame: AudioFrame) => void): void {
    this.frameListeners.push(cb);
  }
  onEvent(cb: (event: AudioSourceEvent) => void): void {
    this.eventListeners.push(cb);
  }
  onError(): void {
    // A file cannot fail after it was loaded.
  }

  async start(opts: { scenario: Scenario }): Promise<void> {
    if (this.stopped) throw new PipelineError('audio-failed', 'The audio source was stopped.');
    const speed = this.options.speed ?? 1;
    if (!(speed > 0)) throw new PipelineError('audio-failed', 'Audio file speed must be greater than 0.');
    const channels = loadChannels(this.options.path, opts.scenario, this.options.monoChannel);
    const totalFrames = Math.ceil((channels[0]?.length ?? 0) / FRAME_BYTES);
    this.emitEvent({
      event: 'started',
      mode: opts.scenario,
      channels: channels.length,
      sampleRate: 16000,
      frameMs: FRAME_MS,
      source: 'file',
    });

    const t0 = performance.now();
    let index = 0;
    const emitFrame = (i: number): void => {
      for (let ch = 0; ch < channels.length; ch++) {
        const data = channels[ch]!;
        let pcm: Buffer;
        if (i >= totalFrames) {
          pcm = Buffer.alloc(FRAME_BYTES);
        } else {
          pcm = data.subarray(i * FRAME_BYTES, (i + 1) * FRAME_BYTES);
          if (pcm.length < FRAME_BYTES) {
            const padded = Buffer.alloc(FRAME_BYTES);
            pcm.copy(padded);
            pcm = padded;
          }
        }
        for (const cb of this.frameListeners) cb({ channel: ch, timestampMs: i * FRAME_MS, pcm });
      }
    };

    const paced = Number.isFinite(speed);
    /** Wall time at which the recording ended; silence after it runs in real time. */
    let endedAt: number | null = null;
    const step = (): void => {
      this.timer = null;
      if (this.stopped) return;
      let wait = 5;
      if (index < totalFrames) {
        // Absolute schedule, so timer jitter never accumulates; overdue frames go out at once.
        const due = paced ? Math.floor(((performance.now() - t0) * speed) / FRAME_MS) + 1 : index + 250;
        const limit = Math.min(due, totalFrames);
        while (index < limit && !this.stopped) emitFrame(index++);
        if (!paced) wait = 0;
      }
      if (index >= totalFrames) {
        if (endedAt === null) {
          endedAt = performance.now();
          this.resolveFinished();
        }
        if (this.options.atEnd !== 'silence') return;
        const due = totalFrames + Math.floor((performance.now() - endedAt) / FRAME_MS);
        while (index < due && !this.stopped) emitFrame(index++);
        wait = 10;
      }
      if (!this.stopped) this.timer = setTimeout(step, wait);
    };
    // Not synchronous: the caller finishes wiring before the first frame arrives.
    this.timer = setTimeout(step, 0);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.resolveFinished();
  }

  private emitEvent(event: AudioSourceEvent): void {
    for (const cb of this.eventListeners) cb(event);
  }
}
