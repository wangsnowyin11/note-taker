import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { SttSegment, SttStartOptions } from '../stt/types.ts';
import { BaseProvider, type ProviderInfo } from './base.ts';
import { BYTES_PER_SAMPLE, SAMPLE_RATE } from '../audio/wav.ts';

/** One line of a canned event log: release `seg` once `atMs` of audio has been pushed. */
export type MockEvent = { atMs: number; seg: SttSegment };

export const DEFAULT_MOCK_LOG = fileURLToPath(new URL('./mock-events.jsonl', import.meta.url));

export function loadMockEvents(path: string): MockEvent[] {
  return readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.trim() && !l.trim().startsWith('//'))
    .map((l) => JSON.parse(l) as MockEvent)
    .sort((a, b) => a.atMs - b.atMs);
}

export const MOCK_INFO: ProviderInfo = {
  id: 'mock',
  label: 'Mock (canned replay)',
  envVar: null,
  model: 'canned-log',
  usdPerHourPerStream: 0,
  twoChannelBilling: 'per-session',
  nativeMultichannel: true,
  pricingNote: 'no network, no cost',
  pricingSource: '',
};

/**
 * Replays a canned event log, driven purely by how much audio has been
 * pushed (no timers, no network), so runs are deterministic. Used by the
 * tests and to try the harness end to end without any API key.
 */
export class MockProvider extends BaseProvider {
  readonly info = MOCK_INFO;
  readonly supportedLanguages = ['en'] as const;
  readonly supportsAutoDetect = false;

  private readonly events: MockEvent[];
  private next = 0;
  private pushedBytes = 0;
  private channels = 1;

  constructor(events: MockEvent[] = loadMockEvents(DEFAULT_MOCK_LOG)) {
    super();
    this.events = events;
  }

  async start(opts: SttStartOptions): Promise<void> {
    this.next = 0;
    this.pushedBytes = 0;
    this.channels = opts.channels;
  }

  pushAudio(channel: number, pcm: Buffer): void {
    // The last channel of each frame advances the clock, so both channels' audio is "in".
    if (channel !== this.channels - 1) return;
    this.pushedBytes += pcm.length;
    this.release((this.pushedBytes / (SAMPLE_RATE * BYTES_PER_SAMPLE)) * 1000);
  }

  async stop(): Promise<void> {
    this.release(Infinity);
  }

  private release(audioMs: number): void {
    while (this.next < this.events.length && this.events[this.next]!.atMs <= audioMs) {
      const { seg } = this.events[this.next++]!;
      if (seg.channel < this.channels) this.emitSegment(seg);
    }
  }
}
