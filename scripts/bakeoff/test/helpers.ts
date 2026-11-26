import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeWav, SAMPLE_RATE } from '../src/audio/wav.ts';
import type { Clock } from '../src/audio/pacer.ts';

export function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'bakeoff-test-'));
}

/** A sine tone: the synthetic fixture generated at test time (no audio is committed). */
export function tone(durationMs: number, hz = 440): Int16Array {
  const n = Math.round((SAMPLE_RATE * durationMs) / 1000);
  const samples = new Int16Array(n);
  for (let i = 0; i < n; i++) samples[i] = Math.round(8000 * Math.sin((2 * Math.PI * hz * i) / SAMPLE_RATE));
  return samples;
}

export function writeTone(path: string, durationMs: number, hz = 440): void {
  writeFileSync(path, encodeWav(tone(durationMs, hz)));
}

/** A clock that only moves when something sleeps on it. */
export function fakeClock(): Clock & { sleeps: number[] } {
  let t = 1000;
  const sleeps: number[] = [];
  return {
    sleeps,
    now: () => t,
    sleep: async (ms) => {
      sleeps.push(ms);
      t += ms;
    },
  };
}
