/**
 * The sounds onboarding plays (M4-A). Both are made on this computer, so the
 * app ships no recorded audio: a short tone (computed), and an English sentence
 * spoken by the system's own voice (through the platform module).
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { encodeWav, parseWav } from '../audio/wav';

/** What the sound check says. Plain words a speech service gets right; long enough for two or three captions. */
export const SOUND_CHECK_TEXT =
  'Welcome to Note Taker. This is a short sound check. If you can read these words on your screen, live captions are working.';

const TONE_RATE = 16_000;

/** A soft two-note chime as 16 kHz mono 16-bit PCM: audible, short, and not silence in any sample window. */
export function tonePcm(durationMs = 600, amplitude = 0.25): Buffer {
  const samples = Math.round((TONE_RATE * durationMs) / 1000);
  const pcm = Buffer.alloc(samples * 2);
  const fade = Math.min(samples / 2, TONE_RATE * 0.03);
  for (let i = 0; i < samples; i++) {
    const hz = i < samples / 2 ? 660 : 880;
    const envelope = Math.min(1, i / fade, (samples - 1 - i) / fade);
    pcm.writeInt16LE(Math.round(32767 * amplitude * envelope * Math.sin((2 * Math.PI * hz * i) / TONE_RATE)), i * 2);
  }
  return pcm;
}

export type SampleFile = { file: string; kind: 'speech' | 'tone'; durationMs: number };

export type SampleDeps = {
  /** Directory the files are written to (created when missing). */
  dir: string;
  synthesizeSpeech: (text: string, file: string) => Promise<boolean>;
};

function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true });
}

/** The short tone of the capture test. Written once. */
export function ensureToneFile(dir: string): SampleFile {
  ensureDir(dir);
  const file = join(dir, 'test-tone.wav');
  const pcm = tonePcm();
  if (!existsSync(file)) writeFileSync(file, encodeWav(pcm, 1, TONE_RATE));
  return { file, kind: 'tone', durationMs: Math.round((pcm.length / 2 / TONE_RATE) * 1000) };
}

/**
 * The spoken sample of the sound check, made on first use with the system voice. When this
 * system cannot speak, a longer tone takes its place (and the UI says so).
 */
export async function ensureSpeechSample(deps: SampleDeps): Promise<SampleFile> {
  ensureDir(deps.dir);
  const file = join(deps.dir, 'sound-check.wav');
  const durationOf = (): number | null => {
    try {
      if (statSync(file).size < 1000) return null;
      const wav = parseWav(readFileSync(file));
      const { info, data } = wav;
      const ms = Math.round((data.length / (info.sampleRate * info.channels * (info.bitsPerSample / 8))) * 1000);
      return ms > 500 ? ms : null;
    } catch {
      return null;
    }
  };
  let duration = existsSync(file) ? durationOf() : null;
  if (duration === null && (await deps.synthesizeSpeech(SOUND_CHECK_TEXT, file))) duration = durationOf();
  if (duration !== null) return { file, kind: 'speech', durationMs: duration };

  const toneFile = join(deps.dir, 'sound-check-tone.wav');
  const beep = tonePcm(600);
  const gap = Buffer.alloc(Math.round(TONE_RATE * 0.4) * 2);
  const pcm = Buffer.concat([beep, gap, beep, gap, beep, gap, beep]);
  writeFileSync(toneFile, encodeWav(pcm, 1, TONE_RATE));
  return { file: toneFile, kind: 'tone', durationMs: Math.round((pcm.length / 2 / TONE_RATE) * 1000) };
}
