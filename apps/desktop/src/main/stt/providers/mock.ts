/**
 * Mock provider: no network, no key. Plays a scripted conversation, released
 * by how much audio has been pushed (never by wall time), so a run is
 * deterministic at any speed. The script loops for as long as audio arrives.
 *
 * Used by the tests, by the replay-log recorder, and to run a live session
 * (real microphone and system audio) before an STT key exists. The captions
 * it produces are canned: they prove the pipeline, not the transcription.
 */
import type { LangCode, SttEvent, SttSegment, SttStartOptions, SttWord } from '@shared/stt';
import { BYTES_PER_MS } from '../../audio/protocol';
import type { SessionSttProvider } from '../../session/seams';

/** Release `seg` once `atMs` of audio has been pushed. */
export type MockEvent = { atMs: number; seg: SttSegment };

/** One scripted piece of speech, expanded into partials and one or more finals. */
export type MockLine = {
  channel: number;
  speaker: string;
  language: LangCode;
  startMs: number;
  text: string;
  /** Per-word speaker, for lines where the provider's label changes mid-segment. Same length as the words. */
  wordSpeakers?: string[];
  /** Word indices after which the provider cuts a final although the sentence continues. */
  cutAfter?: number[];
};

const MS_PER_CHAR = 70;
const MS_BETWEEN_WORDS = 60;
/** Results trail the audio by this much, like a real provider. */
const LATENCY_MS = 350;
/** A final arrives this long after the last word. */
const FINAL_DELAY_MS = 600;
const PARTIAL_EVERY_WORDS = 3;

/** Languages written without spaces between words: one "word" per character. */
function isUnspaced(language: LangCode): boolean {
  return /^(zh|ja|th|yue|cmn)\b/i.test(language);
}

/** Expands scripted lines into the partial / final segments a streaming provider would send. */
export function scriptToEvents(lines: readonly MockLine[]): MockEvent[] {
  const events: MockEvent[] = [];
  for (const line of lines) {
    const unspaced = isUnspaced(line.language);
    const tokens = unspaced ? [...line.text.replace(/\s+/g, '')] : line.text.split(/\s+/).filter(Boolean);
    let t = line.startMs;
    const words: SttWord[] = tokens.map((text, i) => {
      const start = t;
      const end = start + Math.max(120, text.length * (unspaced ? 220 : MS_PER_CHAR));
      t = end + (unspaced ? 0 : MS_BETWEEN_WORDS);
      return { text, start, end, speaker: line.wordSpeakers?.[i] ?? line.speaker };
    });
    const join = (ws: SttWord[]): string => ws.map((w) => w.text).join(unspaced ? '' : ' ');
    const segment = (ws: SttWord[], isFinal: boolean): SttSegment => ({
      channel: line.channel,
      speaker: dominantSpeaker(ws) ?? line.speaker,
      language: line.language,
      text: join(ws),
      words: ws,
      isFinal,
      startMs: ws[0]!.start,
      endMs: ws[ws.length - 1]!.end,
    });
    const cuts = [...(line.cutAfter ?? []), words.length - 1];
    let from = 0;
    for (const cut of cuts) {
      const chunk = words.slice(from, cut + 1);
      if (chunk.length === 0) continue;
      for (let n = PARTIAL_EVERY_WORDS; n < chunk.length; n += PARTIAL_EVERY_WORDS) {
        const shown = chunk.slice(0, n);
        events.push({ atMs: shown[shown.length - 1]!.end + LATENCY_MS, seg: segment(shown, false) });
      }
      events.push({ atMs: chunk[chunk.length - 1]!.end + FINAL_DELAY_MS, seg: segment(chunk, true) });
      from = cut + 1;
    }
  }
  return events.sort((a, b) => a.atMs - b.atMs);
}

function dominantSpeaker(words: SttWord[]): string | null {
  const counts = new Map<string, number>();
  for (const w of words) if (w.speaker !== undefined) counts.set(w.speaker, (counts.get(w.speaker) ?? 0) + 1);
  let best: string | null = null;
  let max = 0;
  for (const [id, n] of counts) {
    if (n > max) {
      max = n;
      best = id;
    }
  }
  return best;
}

/**
 * The built-in conversation: the user on the microphone (channel 0) and two
 * remote speakers on system audio (channel 1). It covers what the assembler
 * must handle: a final cut mid-sentence, two sentences in one final, a speaker
 * label that changes inside one segment, an interruption on the other channel,
 * a pause, and a change of language.
 */
export const DEFAULT_MOCK_SCRIPT: readonly MockLine[] = [
  { channel: 1, speaker: '0', language: 'en', startMs: 1000, text: 'Good morning everyone, let us review the Kubernetes migration before we talk about the launch date.', cutAfter: [7] },
  { channel: 1, speaker: '0', language: 'en', startMs: 8600, text: 'The staging cluster moved last week. Production is planned for Thursday.' },
  { channel: 0, speaker: '0', language: 'en', startMs: 14200, text: 'Sorry, could you say which Thursday you mean?' },
  { channel: 1, speaker: '1', language: 'en', startMs: 18000, text: 'This Thursday, the twelfth. We need a rollback plan first.' },
  {
    channel: 1,
    speaker: '0',
    language: 'en',
    startMs: 23200,
    text: 'I can write that today. Great, thank you.',
    wordSpeakers: ['0', '0', '0', '0', '0', '1', '1', '1'],
  },
  { channel: 0, speaker: '0', language: 'en', startMs: 25200, text: 'Okay.' },
  { channel: 1, speaker: '1', language: 'en', startMs: 30500, text: 'One more thing about the budget review.' },
  { channel: 1, speaker: '1', language: 'zh', startMs: 34600, text: '我们下周再讨论预算。' },
  { channel: 0, speaker: '0', language: 'en', startMs: 39000, text: 'Sounds good, I will send the notes after the meeting.' },
];

/**
 * Overlapping speech, for the rule that text is only ever added at the bottom:
 * a remote speaker who keeps talking across the user's short "Right.", two
 * people in progress at once where the first to start finishes first, and the
 * user being answered before their question is over.
 */
export const OVERLAP_MOCK_SCRIPT: readonly MockLine[] = [
  {
    channel: 1,
    speaker: '0',
    language: 'en',
    startMs: 1000,
    text: 'So the plan has three parts. First we move the database to the new region, which takes about two weeks because every table has to be copied and checked.',
    cutAfter: [5],
  },
  { channel: 0, speaker: '0', language: 'en', startMs: 6000, text: 'Right.' },
  { channel: 1, speaker: '0', language: 'en', startMs: 17000, text: 'Second, we switch the billing service over during the weekend.' },
  { channel: 0, speaker: '0', language: 'en', startMs: 19000, text: 'Could we do that on a Sunday instead, when there is less traffic?' },
  { channel: 0, speaker: '0', language: 'en', startMs: 28000, text: 'And who is going to tell the support team about the downtime?' },
  { channel: 1, speaker: '1', language: 'en', startMs: 30000, text: 'I will.' },
  { channel: 1, speaker: '0', language: 'en', startMs: 35000, text: 'Third, we turn off the old cluster.' },
];
export const OVERLAP_MOCK_LOOP_MS = 40_000;

/** Length of one pass of the default script before it repeats. */
export const DEFAULT_MOCK_LOOP_MS = 46_000;

export type MockProviderOptions = {
  events?: MockEvent[];
  /** Repeat the events every `loopMs` of audio. 0 or undefined: play once. */
  loopMs?: number;
};

export class MockSttProvider implements SessionSttProvider {
  readonly supportedLanguages: readonly LangCode[] = ['en', 'zh'];
  readonly supportsAutoDetect = true;

  private readonly listeners: Record<SttEvent, ((seg: SttSegment) => void)[]> = { partial: [], final: [] };
  private readonly events: MockEvent[];
  private readonly loopMs: number;
  private next = 0;
  private loop = 0;
  private pushedBytes = 0;
  private channels = 1;
  private running = false;

  constructor(options: MockProviderOptions = {}) {
    this.events = (options.events ?? scriptToEvents(DEFAULT_MOCK_SCRIPT)).slice().sort((a, b) => a.atMs - b.atMs);
    this.loopMs = options.loopMs ?? 0;
  }

  on(event: SttEvent, cb: (seg: SttSegment) => void): void {
    this.listeners[event].push(cb);
  }

  async start(opts: SttStartOptions): Promise<void> {
    this.next = 0;
    this.loop = 0;
    this.pushedBytes = 0;
    this.channels = opts.channels;
    this.running = true;
  }

  pushAudio(channel: number, pcm: Buffer): void {
    // Channel 0 is the clock: it is present in every scenario.
    if (!this.running || channel !== 0) return;
    this.pushedBytes += pcm.length;
    this.release(this.pushedBytes / BYTES_PER_MS);
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    // Like a real provider's final flush: what was already being spoken is finalized.
    const audioMs = this.pushedBytes / BYTES_PER_MS;
    this.release(audioMs + FINAL_DELAY_MS, true);
  }

  private release(audioMs: number, finalsOnly = false): void {
    for (;;) {
      if (this.next >= this.events.length) {
        if (this.loopMs <= 0 || this.events.length === 0) return;
        if (audioMs < (this.loop + 1) * this.loopMs) return;
        this.loop++;
        this.next = 0;
      }
      const shift = this.loop * this.loopMs;
      const event = this.events[this.next]!;
      if (event.atMs + shift > audioMs) return;
      this.next++;
      if (finalsOnly && !event.seg.isFinal) continue;
      // With one channel (room), everyone is heard on the microphone.
      const channel = this.channels === 1 ? 0 : event.seg.channel;
      const speaker =
        this.channels === 1 && event.seg.channel === 1 ? remap(event.seg.speaker) : event.seg.speaker;
      const seg: SttSegment = {
        ...event.seg,
        channel,
        speaker,
        startMs: event.seg.startMs + shift,
        endMs: event.seg.endMs + shift,
        words: event.seg.words.map((w) => ({
          ...w,
          start: w.start + shift,
          end: w.end + shift,
          ...(w.speaker !== undefined && this.channels === 1 && event.seg.channel === 1
            ? { speaker: remap(w.speaker)! }
            : {}),
        })),
      };
      for (const cb of this.listeners[seg.isFinal ? 'final' : 'partial']) cb(seg);
    }
  }
}

/** In one-channel mode the remote speakers get ids that do not collide with the microphone's speaker 0. */
function remap(speaker: string | null): string | null {
  return speaker === null ? null : String(Number(speaker) + 1);
}
