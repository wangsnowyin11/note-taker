/**
 * The capture test of onboarding (M4-A): a few seconds of real capture through
 * the same audio source a session uses. Starting it is what makes the system
 * ask for the microphone and for system audio; what arrives is the only proof
 * that system audio works, so a short tone is played and listened for.
 *
 * Outcomes are what was observed, nothing more:
 *   captured  samples that are not zero arrived
 *   silent    capture ran, but only zeros arrived
 *   denied    the capture helper reported the permission as refused
 *   waiting   the system prompt was still open when the test gave up
 *   failed    capture could not run for another reason
 */
import type { SessionError } from '@shared/domain';
import type { CaptureOutcome } from '@shared/setup';
import { toSessionError, type AudioFrame, type AudioSource, type PipelineError } from '../session/seams';
import type { Playback } from '../platform';

export type CaptureTestDeps = {
  /** The session's own audio source, for `online` (both channels) or `room` (microphone only). */
  createSource: (scenario: 'online' | 'room') => AudioSource;
  /** Plays the test tone through the speakers. */
  playTone: () => Playback;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

export type CaptureTestOptions = {
  systemAudio: boolean;
  /** The system-audio permission is not decided: a prompt will appear, so the tone is repeated for longer. */
  expectPrompt: boolean;
  /** How long to wait for capture to start (the microphone prompt is answered in this time). Default 60 s. */
  startTimeoutMs?: number;
  /** How long to listen for the tone when no prompt is expected. Default 4 s. */
  listenMs?: number;
  /** How long to keep trying while a prompt may be open. Default 30 s. */
  promptListenMs?: number;
  /** Minimum time capture runs, so the microphone has delivered something. Default 800 ms. */
  minRunMs?: number;
  /** Pause between two tones. Default 900 ms. */
  toneGapMs?: number;
  /**
   * The user was asked to say a few words: the microphone passes only when its level rises clearly
   * above the room's own noise (see `SpeechDetector`). Otherwise the outcome is `unheard`.
   */
  requireSpeech?: boolean;
  /** How long the user has to speak. Default 8 s. */
  speechTimeoutMs?: number;
};

/**
 * Tells a voice from a room. The room's noise floor is the level most frames stay near (the 20th
 * percentile of the frame peaks so far); a voice is several frames within a second that are well
 * above it AND loud enough in absolute terms. So a quiet room does not pass on its hiss, and a
 * steady hum, however loud, does not pass either: only a rise does.
 */
export class SpeechDetector {
  private readonly peaks: number[] = [];
  private skipped = 0;
  private started = false;
  /** A frame counts when it is this many times the floor (about 12 dB) ... */
  static readonly RISE = 4;
  /** ... and at least this loud (about -30 dBFS), 0 to 1. A voice at a laptop peaks well above it; a quiet room does not reach it. */
  static readonly MIN_PEAK = 0.03;
  /** Frames (20 ms each) that must count within the last second: 0.3 s of sound, more than a click, a cough or a key press. */
  static readonly NEEDED = 15;
  /** Frames of real sound to hear before judging (1 s): the floor needs something to stand on. */
  static readonly WARM_UP = 50;
  /** Frames dropped after the microphone starts delivering (0.3 s): devices open with a click or a ramp. */
  static readonly SETTLE = 15;

  /** Adds the peak (0 to 1) of one 20 ms frame. */
  add(peak: number): void {
    // Capture begins with padded silence until the device delivers; that is not the room and must not become the floor.
    if (!this.started) {
      if (peak === 0) return;
      this.started = true;
    }
    if (this.skipped < SpeechDetector.SETTLE) {
      this.skipped++;
      return;
    }
    this.peaks.push(peak);
  }

  floor(): number {
    if (this.peaks.length === 0) return 0;
    const sorted = [...this.peaks].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length * 0.2)]!;
  }

  heard(): boolean {
    if (this.peaks.length < SpeechDetector.WARM_UP) return false;
    const threshold = Math.max(this.floor() * SpeechDetector.RISE, SpeechDetector.MIN_PEAK);
    return this.peaks.slice(-50).filter((peak) => peak >= threshold).length >= SpeechDetector.NEEDED;
  }
}

export type CaptureTestOutcome = {
  /** With `requireSpeech`: the room's noise floor the voice was measured against (0 to 1), for the log. */
  noiseFloor?: number;
  microphone: { outcome: CaptureOutcome; peak: number };
  systemAudio: { outcome: CaptureOutcome; peak: number } | null;
  error: SessionError | null;
};

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function runCaptureTest(deps: CaptureTestDeps, options: CaptureTestOptions): Promise<CaptureTestOutcome> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? defaultSleep;
  const peaks = [0, 0];
  const frames = [0, 0];
  /** Capture ended by itself after it had started. In an object: it is set from a callback. */
  const run: { died: PipelineError | null } = { died: null };

  const speech = new SpeechDetector();
  const source = deps.createSource(options.systemAudio ? 'online' : 'room');
  source.onFrame((frame: AudioFrame) => {
    if (frame.channel !== 0 && frame.channel !== 1) return;
    frames[frame.channel]!++;
    const pcm = frame.pcm;
    let framePeak = 0;
    for (let i = 0; i + 1 < pcm.length; i += 2) {
      const v = Math.abs(pcm.readInt16LE(i));
      if (v > framePeak) framePeak = v;
    }
    if (framePeak > peaks[frame.channel]!) peaks[frame.channel] = framePeak;
    if (frame.channel === 0) speech.add(framePeak / 32768);
  });
  source.onError((err) => {
    run.died = err;
  });

  const result = (mic: CaptureOutcome, system: CaptureOutcome, error: SessionError | null): CaptureTestOutcome => ({
    microphone: { outcome: mic, peak: peaks[0]! / 32768 },
    systemAudio: options.systemAudio ? { outcome: system, peak: peaks[1]! / 32768 } : null,
    error,
    ...(options.requireSpeech ? { noiseFloor: speech.floor() } : {}),
  });
  const fromError = (error: SessionError): CaptureTestOutcome => {
    // The helper checks the microphone first: a system-audio refusal means the microphone passed.
    if (error.code === 'mic-permission') return result('denied', 'failed', error);
    if (error.code === 'system-audio-permission') return result(peaks[0]! > 0 ? 'captured' : 'failed', 'denied', error);
    return result('failed', 'failed', error);
  };

  let tone: Playback | null = null;
  try {
    // Starting resolves once the helper captures, which is after the microphone prompt was answered.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const started = await Promise.race([
      source.start({ scenario: options.systemAudio ? 'online' : 'room' }).then(
        () => 'started' as const,
        (err: unknown) => toSessionError(err, 'audio-failed'),
      ),
      new Promise<'timeout'>((resolve) => (timer = setTimeout(() => resolve('timeout'), options.startTimeoutMs ?? 60_000))),
    ]);
    clearTimeout(timer);
    if (started === 'timeout') return result('waiting', 'waiting', null);
    if (started !== 'started') return fromError(started);

    const begun = now();
    const minRunMs = options.minRunMs ?? 800;
    const speechMs = options.requireSpeech ? (options.speechTimeoutMs ?? 8_000) : 0;
    const listenMs = Math.max(speechMs, options.systemAudio ? (options.expectPrompt ? (options.promptListenMs ?? 30_000) : (options.listenMs ?? 4_000)) : minRunMs);
    const toneGapMs = options.toneGapMs ?? 900;
    let nextToneAt = begun + 300; // let the tap settle before the first tone
    let playing = false;
    while (now() - begun < listenMs && !run.died) {
      const systemDone = !options.systemAudio || peaks[1]! > 0;
      const speechDone = !options.requireSpeech || speech.heard();
      if (systemDone && speechDone && now() - begun >= minRunMs && (options.systemAudio || options.requireSpeech)) break;
      if (options.systemAudio) {
        if (!playing && now() >= nextToneAt) {
          playing = true;
          tone = deps.playTone();
          void tone.done.then(() => {
            playing = false;
            nextToneAt = now() + toneGapMs;
          });
        }
      }
      await sleep(50);
    }
    if (run.died) return fromError(toSessionError(run.died, 'audio-failed'));

    const mic: CaptureOutcome = peaks[0]! > 0 ? (options.requireSpeech && !speech.heard() ? 'unheard' : 'captured') : frames[0]! > 0 ? 'silent' : 'failed';
    const system: CaptureOutcome = peaks[1]! > 0 ? 'captured' : frames[1]! > 0 ? 'silent' : 'failed';
    return result(mic, system, null);
  } finally {
    tone?.stop();
    await source.stop().catch(() => undefined);
  }
}
