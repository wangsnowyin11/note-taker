/**
 * Input levels for the UI, and the "no sound is arriving" hint (M4-A).
 *
 * The audio source of a session is wrapped (`withLevelMonitor`), so the monitor
 * sees exactly the frames the speech service gets. It keeps numbers only: a
 * peak per channel and whether a channel has ever carried anything but zeros.
 * No audio leaves this file.
 *
 * Levels are sent at most every `intervalMs` (a few times per second), driven
 * by the frames themselves: when capture stops, the events stop.
 */
import type { MeetingId, Scenario } from '@shared/domain';
import type { AudioHint, AudioHintCode, AudioState, ChannelLevel } from '@shared/setup';
import type { AudioFrame, PipelineFactory } from '../session/seams';

export const LEVEL_INTERVAL_MS = 200;
/** PRD / TECH_DESIGN 5: "no audio detected for 10 s after start". */
export const SILENCE_HINT_MS = 10_000;
/** A peak below this (about -40 dBFS) is room noise, not speech. */
export const QUIET_PEAK = 0.01;

export type LevelMonitorOptions = {
  /** Called with the levels since the previous call, at most every `intervalMs`. */
  onLevels: (meetingId: MeetingId | null, channels: ChannelLevel[]) => void;
  /** Called when the hint appears, changes or goes away (null). */
  onHint: (hint: AudioHint | null) => void;
  /** Called once per session when the system-audio channel first carries something other than zeros. */
  onSystemAudioHeard?: () => void;
  now?: () => number;
  intervalMs?: number;
  silenceMs?: number;
  quietPeak?: number;
};

type ChannelStats = {
  /** Loudest sample since the last report (0 to 32768). */
  windowPeak: number;
  /** Any sample since the session started was not zero. */
  everNonZero: boolean;
  /** Any sample since the session started was loud enough to be speech. */
  everLoud: boolean;
};

/** Channels a scenario captures: the microphone always, system audio except in a room. */
export function expectedChannels(scenario: Scenario): number[] {
  return scenario === 'room' ? [0] : [0, 1];
}

/**
 * The hint for what was (not) heard so far, or null. Pure, so each state can be tested:
 *  - system audio expected and only zeros so far: nothing is playing, or the permission is missing;
 *  - the microphone delivered only zeros: muted or wrong input device, or no permission;
 *  - samples arrive on every channel but nothing was loud enough to be speech.
 */
export function hintFor(channels: ReadonlyMap<number, Pick<ChannelStats, 'everNonZero' | 'everLoud'>>, expected: readonly number[]): AudioHintCode | null {
  const of = (channel: number): Pick<ChannelStats, 'everNonZero' | 'everLoud'> => channels.get(channel) ?? { everNonZero: false, everLoud: false };
  if (expected.includes(1) && !of(1).everNonZero) return 'system-audio-zeros';
  if (expected.includes(0) && !of(0).everNonZero) return 'mic-zeros';
  if (!expected.some((channel) => of(channel).everLoud)) return 'no-sound';
  return null;
}

export class LevelMonitor {
  private readonly now: () => number;
  private readonly intervalMs: number;
  private readonly silenceMs: number;
  private readonly quietSample: number;

  private meetingId: MeetingId | null = null;
  private expected: number[] = [];
  private running = false;
  private channels = new Map<number, ChannelStats>();
  private startedAt = 0;
  private lastEmitAt = 0;
  private lastLevels: ChannelLevel[] | null = null;
  private hint: AudioHint | null = null;
  private heardSystemAudio = false;

  constructor(private readonly options: LevelMonitorOptions) {
    this.now = options.now ?? Date.now;
    this.intervalMs = options.intervalMs ?? LEVEL_INTERVAL_MS;
    this.silenceMs = options.silenceMs ?? SILENCE_HINT_MS;
    this.quietSample = (options.quietPeak ?? QUIET_PEAK) * 32768;
  }

  /** A session's capture is about to start. The silence clock starts with its first frame. */
  begin(meetingId: MeetingId | null, scenario: Scenario): void {
    this.end();
    this.meetingId = meetingId;
    this.expected = expectedChannels(scenario);
    this.running = true;
    this.channels = new Map(this.expected.map((channel) => [channel, { windowPeak: 0, everNonZero: false, everLoud: false }]));
    this.startedAt = 0;
    this.lastEmitAt = 0;
    this.heardSystemAudio = false;
  }

  /** Capture ended: levels and hint go away. Safe to call when nothing is running. */
  end(): void {
    if (!this.running) return;
    this.running = false;
    this.lastLevels = null;
    this.setHint(null);
  }

  /** Ends monitoring if `meetingId` is the session being monitored. */
  endFor(meetingId: MeetingId | null): void {
    if (this.running && this.meetingId === meetingId) this.end();
  }

  onFrame(frame: Pick<AudioFrame, 'channel' | 'pcm'>): void {
    if (!this.running) return;
    let stats = this.channels.get(frame.channel);
    if (!stats) this.channels.set(frame.channel, (stats = { windowPeak: 0, everNonZero: false, everLoud: false }));
    const pcm = frame.pcm;
    let peak = 0;
    // Every 4th sample: plenty for a meter, and a frame that is not silence is never all zeros there.
    for (let i = 0; i + 1 < pcm.length; i += 8) {
      const v = Math.abs(pcm.readInt16LE(i));
      if (v > peak) peak = v;
    }
    if (peak > stats.windowPeak) stats.windowPeak = peak;
    if (peak > 0) stats.everNonZero = true;
    if (peak >= this.quietSample) stats.everLoud = true;
    if (frame.channel === 1 && peak > 0 && !this.heardSystemAudio) {
      this.heardSystemAudio = true;
      this.options.onSystemAudioHeard?.();
    }

    const now = this.now();
    if (this.startedAt === 0) {
      this.startedAt = now;
      this.lastEmitAt = now;
      return;
    }
    if (now - this.lastEmitAt < this.intervalMs) return;
    this.lastEmitAt = now;
    this.emit(now);
  }

  /** For a window that opens mid-session. */
  state(): AudioState {
    return { levels: this.running ? this.lastLevels : null, hint: this.hint };
  }

  private emit(now: number): void {
    const levels: ChannelLevel[] = [...this.channels]
      .sort((a, b) => a[0] - b[0])
      .map(([channel, stats]) => {
        const level = { channel, peak: Math.min(1, stats.windowPeak / 32768), flat: !stats.everNonZero };
        stats.windowPeak = 0;
        return level;
      });
    this.lastLevels = levels;
    this.options.onLevels(this.meetingId, levels);

    // Before the silence time has passed nothing is said; afterwards the hint follows what was heard
    // since the start, so it can only get milder and then go away, never come back mid-meeting.
    const code = now - this.startedAt >= this.silenceMs ? hintFor(this.channels, this.expected) : null;
    this.setHint(code ? { code, meetingId: this.meetingId } : null);
  }

  private setHint(next: AudioHint | null): void {
    if ((this.hint?.code ?? null) === (next?.code ?? null) && (this.hint?.meetingId ?? null) === (next?.meetingId ?? null)) return;
    this.hint = next;
    this.options.onHint(next);
  }
}

/**
 * Wraps a pipeline factory so that every session's audio source also feeds the monitor.
 * The pipeline itself is not changed: the monitor is one more frame listener.
 */
export function withLevelMonitor(factory: PipelineFactory, monitor: Pick<LevelMonitor, 'begin' | 'onFrame'>): PipelineFactory {
  return {
    createAssembler: (ctx) => factory.createAssembler(ctx),
    createSttProvider: (ctx) => factory.createSttProvider(ctx),
    createAudioSource: (ctx) => {
      const source = factory.createAudioSource(ctx);
      monitor.begin(ctx.meetingId, ctx.scenario);
      source.onFrame((frame) => monitor.onFrame(frame));
      return source;
    },
  };
}
