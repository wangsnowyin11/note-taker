/**
 * Debug record of what the speech provider sent: one JSON line per segment,
 * with the speaker id the provider gave each word. Written only while the
 * user's "keep raw audio" debug setting is on, into the meeting's audio
 * directory (`stt-segments.jsonl`), so it can be read next to `ch0.wav` /
 * `ch1.wav` and is deleted together with the meeting.
 *
 * It answers "did the provider merge two people, or did we?": if two voices
 * carry the same speaker id here, the provider merged them.
 *
 * Line format:
 *   {"ch":1,"final":true,"speaker":"0","lang":"en","startMs":1200,"endMs":2400,
 *    "text":"Hello there.","words":[["Hello",1200,1500,"0"],["there.",1600,2400,"0"]]}
 * A word is [text, startMs, endMs, speaker id or null].
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { SttSegment } from '@shared/stt';
import { createLogger } from '../log';

const log = createLogger('stt');

export const SEGMENT_LOG_FILE = 'stt-segments.jsonl';

export function segmentLogLine(segment: SttSegment): string {
  return JSON.stringify({
    ch: segment.channel,
    final: segment.isFinal,
    speaker: segment.speaker,
    lang: segment.language,
    startMs: segment.startMs,
    endMs: segment.endMs,
    text: segment.text,
    words: segment.words.map((w) => [w.text, w.start, w.end, w.speaker ?? null]),
  });
}

export class SegmentLog {
  private readonly file: string;
  private pending: string[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private broken = false;

  constructor(dir: string, private readonly flushEveryMs = 1000) {
    this.file = join(dir, SEGMENT_LOG_FILE);
    try {
      mkdirSync(dir, { recursive: true });
    } catch (err) {
      this.fail(err);
    }
  }

  /** Never throws: a debug log must not disturb the captions. */
  write(segment: SttSegment): void {
    if (this.broken) return;
    this.pending.push(segmentLogLine(segment));
    if (!this.timer) {
      this.timer = setTimeout(() => this.flush(), this.flushEveryMs);
      this.timer.unref?.();
    }
  }

  close(): void {
    this.flush();
  }

  private flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.broken || this.pending.length === 0) return;
    const text = this.pending.join('\n') + '\n';
    this.pending = [];
    try {
      appendFileSync(this.file, text);
    } catch (err) {
      this.fail(err);
    }
  }

  private fail(err: unknown): void {
    this.broken = true;
    this.pending = [];
    log.warn(`could not write the segment log: ${err instanceof Error ? err.message : String(err)}`);
  }
}
