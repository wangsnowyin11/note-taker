/**
 * `AudioSource` backed by the native capture helper (`native/audio-helper`).
 * Spawns `audio-helper stream --mode <scenario>` and decodes stream protocol
 * v1 from its stdout. Nothing here is OS-specific: a Windows helper speaking
 * the same protocol plugs in through the same binary path.
 */
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import type { Scenario } from '@shared/domain';
import { createLogger } from '../log';
import { PipelineError, type AudioFrame, type AudioSource, type AudioSourceEvent } from '../session/seams';
import { FRAME_BYTES, FRAME_MS, StreamDecoder } from './protocol';

const log = createLogger('audio');

/** Exit codes of the helper (native/audio-helper/README.md). */
export const EXIT_MIC_PERMISSION = 10;
export const EXIT_SYSTEM_AUDIO_PERMISSION = 11;

export type SpawnFn = (command: string, args: string[]) => ChildProcess;

export type HelperAudioSourceOptions = {
  /** Path of the helper binary, or null when it has not been built. Read at `start`. */
  binary: () => string | null;
  /** Test seam; defaults to `child_process.spawn` with stdout and stderr piped. */
  spawn?: SpawnFn;
  /** How long `stop` waits after SIGTERM before SIGKILL. Default 2000 ms. */
  killAfterMs?: number;
  /** Interval of the level log line; 0 turns it off. Default 5000 ms. */
  levelLogMs?: number;
};

const defaultSpawn: SpawnFn = (command, args) => nodeSpawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });

/** The helper's `--mode` values are the scenario names. */
export function helperArgs(scenario: Scenario): string[] {
  return ['stream', '--mode', scenario];
}

/**
 * The error a user sees when the helper exits on its own. One short sentence:
 * what the helper printed and how it exited are in the app log, not here.
 */
export function errorForExit(code: number | null, _signal?: NodeJS.Signals | null): PipelineError {
  if (code === EXIT_MIC_PERMISSION) {
    return new PipelineError('mic-permission', 'Microphone permission is missing.');
  }
  if (code === EXIT_SYSTEM_AUDIO_PERMISSION) {
    return new PipelineError('system-audio-permission', 'System audio recording permission is missing.');
  }
  return new PipelineError('audio-failed', 'Audio capture stopped unexpectedly.');
}

export class HelperAudioSource implements AudioSource {
  private readonly frameListeners: ((frame: AudioFrame) => void)[] = [];
  private readonly eventListeners: ((event: AudioSourceEvent) => void)[] = [];
  private readonly errorListeners: ((err: PipelineError) => void)[] = [];

  private child: ChildProcess | null = null;
  private exited: Promise<void> | null = null;
  private stopping = false;
  private started = false;
  private failed = false;
  private stderrTail: string[] = [];
  /** Per channel: end of the last frame emitted, on the session timeline. */
  private nextMs = new Map<number, number>();
  private meter = new LevelMeter();
  private meterTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly options: HelperAudioSourceOptions) {}

  onFrame(cb: (frame: AudioFrame) => void): void {
    this.frameListeners.push(cb);
  }
  onEvent(cb: (event: AudioSourceEvent) => void): void {
    this.eventListeners.push(cb);
  }
  onError(cb: (err: PipelineError) => void): void {
    this.errorListeners.push(cb);
  }

  start(opts: { scenario: Scenario }): Promise<void> {
    if (this.child) return Promise.reject(new PipelineError('audio-failed', 'The audio source was already started.'));
    if (this.stopping) return Promise.reject(new PipelineError('audio-failed', 'The audio source was stopped.'));
    const binary = this.options.binary();
    if (!binary) {
      return Promise.reject(
        new PipelineError('audio-failed', 'The audio helper has not been built. Run "npm run build:helper" in apps/desktop.'),
      );
    }

    return new Promise<void>((resolve, reject) => {
      let child: ChildProcess;
      try {
        child = (this.options.spawn ?? defaultSpawn)(binary, helperArgs(opts.scenario));
      } catch (err) {
        log.error(`could not start the audio helper: ${messageOf(err)}`);
        reject(new PipelineError('audio-failed', 'Audio capture could not be started.'));
        return;
      }
      this.child = child;
      log.info(`audio helper started (pid ${child.pid ?? '?'}, mode ${opts.scenario})`);

      const decoder = new StreamDecoder();
      let settled = false;
      const settle = (err?: PipelineError): void => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve();
      };
      /** A failure of the stream itself (not an exit): report once and take the helper down. */
      const fail = (err: PipelineError): void => {
        if (this.failed || this.stopping) return;
        this.failed = true;
        if (this.started) this.emitError(err);
        else settle(err);
        this.kill('SIGKILL');
      };

      child.stdout?.on('data', (chunk: Buffer) => {
        if (this.failed) return;
        let items;
        try {
          items = decoder.push(chunk);
        } catch (err) {
          log.error(`audio helper sent a corrupt stream: ${messageOf(err)}`);
          fail(new PipelineError('audio-failed', 'Audio capture stopped because of an internal error.'));
          return;
        }
        for (const item of items) {
          if (item.kind === 'audio') {
            this.emitAligned(item.frame);
          } else {
            if (item.event.event === 'started' && !this.started) {
              this.started = true;
              this.startMeter();
              settle();
            }
            log.info(`helper event: ${JSON.stringify(item.event)}`);
            for (const cb of this.eventListeners) cb(item.event);
          }
        }
      });
      child.stdout?.on('error', () => {
        // The exit handler reports what happened.
      });

      let stderrRest = '';
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (text: string) => {
        const lines = (stderrRest + text).split('\n');
        stderrRest = lines.pop() ?? '';
        for (const line of lines) this.noteStderr(line);
      });

      this.exited = new Promise<void>((exitResolve) => {
        let done = false;
        const onGone = (code: number | null, signal: NodeJS.Signals | null, spawnError?: Error): void => {
          if (done) return;
          done = true;
          if (stderrRest) this.noteStderr(stderrRest);
          this.stopMeter();
          log.info(`audio helper exited (code ${code ?? '-'}, signal ${signal ?? '-'})`);
          if (!this.stopping && !this.failed) {
            this.failed = true;
            const err = spawnError
              ? new PipelineError('audio-failed', 'Audio capture could not be started.')
              : errorForExit(code, signal);
            if (spawnError) {
              log.error(`could not start the audio helper: ${spawnError.message}`);
            } else {
              log.error(`audio helper stopped on its own (code ${code ?? '-'}, signal ${signal ?? '-'}); its last output: ${this.stderrTail.join(' | ') || '(none)'}`);
            }
            if (this.started) this.emitError(err);
            else settle(err);
          }
          // Stopped before capture began: `start` must not stay pending.
          settle(new PipelineError('audio-failed', 'Audio capture was stopped before it started.'));
          exitResolve();
        };
        // 'close' (not 'exit') so that everything the helper wrote has been decoded first.
        child.once('close', (code, signal) => onGone(code, signal));
        child.once('error', (err) => onGone(null, null, err));
      });
    });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.stopMeter();
    const child = this.child;
    if (!child || !this.exited) return;
    if (child.exitCode === null && child.signalCode === null) {
      this.kill('SIGTERM');
      const timer = setTimeout(() => this.kill('SIGKILL'), this.options.killAfterMs ?? 2000);
      await this.exited;
      clearTimeout(timer);
    } else {
      await this.exited;
    }
  }

  private kill(signal: NodeJS.Signals): void {
    try {
      this.child?.kill(signal);
    } catch {
      // Already gone.
    }
  }

  /**
   * The helper's two channels share a clock but do not start at the same
   * moment (up to a few hundred ms apart). Downstream, the position of a
   * sample in a channel's stream IS its time, so each channel is padded with
   * silence up to its first timestamp. After that the helper is gap-free.
   */
  private emitAligned(frame: AudioFrame): void {
    let next = this.nextMs.get(frame.channel);
    if (next === undefined) {
      next = 0;
      const lead = Math.min(Math.round(frame.timestampMs / FRAME_MS), 500);
      for (let i = 0; i < lead; i++) {
        this.emit({ channel: frame.channel, timestampMs: next, pcm: Buffer.alloc(FRAME_BYTES) });
        next += FRAME_MS;
      }
    }
    this.emit({ channel: frame.channel, timestampMs: next, pcm: frame.pcm });
    this.nextMs.set(frame.channel, next + FRAME_MS);
  }

  private emit(frame: AudioFrame): void {
    this.meter.add(frame);
    for (const cb of this.frameListeners) cb(frame);
  }

  private emitError(err: PipelineError): void {
    for (const cb of this.errorListeners) cb(err);
  }

  private noteStderr(line: string): void {
    const text = line.trim();
    if (!text) return;
    log.info(`helper: ${text}`);
    this.stderrTail.push(text);
    if (this.stderrTail.length > 6) this.stderrTail.shift();
  }

  private startMeter(): void {
    const every = this.options.levelLogMs ?? 5000;
    if (every <= 0) return;
    this.meterTimer = setInterval(() => log.info(`levels: ${this.meter.report()}`), every);
    this.meterTimer.unref?.();
  }

  private stopMeter(): void {
    if (this.meterTimer) clearInterval(this.meterTimer);
    this.meterTimer = null;
  }
}

/**
 * Frame counts and peak level per channel since the last report: enough to see
 * in the log whether a channel is flowing and whether it carries any sound.
 * Levels only; never the audio itself.
 */
export class LevelMeter {
  private readonly channels = new Map<number, { frames: number; peak: number }>();

  add(frame: Pick<AudioFrame, 'channel' | 'pcm'>): void {
    let entry = this.channels.get(frame.channel);
    if (!entry) this.channels.set(frame.channel, (entry = { frames: 0, peak: 0 }));
    entry.frames++;
    const pcm = frame.pcm;
    // Every 8th sample is plenty for a peak estimate.
    for (let i = 0; i + 1 < pcm.length; i += 16) {
      const v = Math.abs(pcm.readInt16LE(i));
      if (v > entry.peak) entry.peak = v;
    }
  }

  report(): string {
    const parts: string[] = [];
    for (const [channel, entry] of [...this.channels].sort((a, b) => a[0] - b[0])) {
      const db = entry.peak === 0 ? 'silent' : `${(20 * Math.log10(entry.peak / 32768)).toFixed(0)} dBFS peak`;
      parts.push(`ch${channel} ${entry.frames} frames, ${db}`);
      entry.frames = 0;
      entry.peak = 0;
    }
    return parts.length ? parts.join('; ') : 'no frames';
  }
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
