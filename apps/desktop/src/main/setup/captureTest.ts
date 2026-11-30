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
};

export type CaptureTestOutcome = {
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

  const source = deps.createSource(options.systemAudio ? 'online' : 'room');
  source.onFrame((frame: AudioFrame) => {
    if (frame.channel !== 0 && frame.channel !== 1) return;
    frames[frame.channel]!++;
    const pcm = frame.pcm;
    for (let i = 0; i + 1 < pcm.length; i += 2) {
      const v = Math.abs(pcm.readInt16LE(i));
      if (v > peaks[frame.channel]!) peaks[frame.channel] = v;
    }
  });
  source.onError((err) => {
    run.died = err;
  });

  const result = (mic: CaptureOutcome, system: CaptureOutcome, error: SessionError | null): CaptureTestOutcome => ({
    microphone: { outcome: mic, peak: peaks[0]! / 32768 },
    systemAudio: options.systemAudio ? { outcome: system, peak: peaks[1]! / 32768 } : null,
    error,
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
    const listenMs = options.systemAudio ? (options.expectPrompt ? (options.promptListenMs ?? 30_000) : (options.listenMs ?? 4_000)) : minRunMs;
    const toneGapMs = options.toneGapMs ?? 900;
    let nextToneAt = begun + 300; // let the tap settle before the first tone
    let playing = false;
    while (now() - begun < listenMs && !run.died) {
      if (options.systemAudio) {
        if (peaks[1]! > 0 && now() - begun >= minRunMs) break;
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

    const mic: CaptureOutcome = peaks[0]! > 0 ? 'captured' : frames[0]! > 0 ? 'silent' : 'failed';
    const system: CaptureOutcome = peaks[1]! > 0 ? 'captured' : frames[1]! > 0 ? 'silent' : 'failed';
    return result(mic, system, null);
  } finally {
    tone?.stop();
    await source.stop().catch(() => undefined);
  }
}
