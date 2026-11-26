import { createWriteStream, mkdirSync, type WriteStream } from 'node:fs';
import { join } from 'node:path';
import { once } from 'node:events';
import { pace, realClock, type Clock, type PaceResult } from './audio/pacer.ts';
import { FRAME_MS, type LoadedRecording } from './audio/wav.ts';
import type { BakeoffProvider } from './providers/base.ts';
import type { EndLine, ErrorLine, EventLine, MetaLine } from './log.ts';
import type { SttSegment } from './stt/types.ts';

export type RunOptions = {
  provider: BakeoffProvider;
  recording: LoadedRecording;
  /** Directory for this recording's logs: `<run>/<recording>/`. */
  outDir: string;
  language: string;
  keyterms: string[];
  speed?: number;
  clock?: Clock;
  /** Also write every raw provider message to `<provider>.raw.jsonl`. */
  rawLog?: boolean;
  /** Silence appended after the recording so the last utterance can finalize. */
  tailSilenceMs?: number;
};

export type RunOutcome = { ok: boolean; logPath: string; partials: number; finals: number; errors: string[] };

async function closeStream(s: WriteStream): Promise<void> {
  s.end();
  await once(s, 'finish');
}

/** Streams one recording to one provider at real-time pace and logs every event. */
export async function runProvider(opts: RunOptions): Promise<RunOutcome> {
  const { provider, recording } = opts;
  const clock = opts.clock ?? realClock;
  const speed = opts.speed ?? 1;
  const channels = recording.channels.length as 1 | 2;
  mkdirSync(opts.outDir, { recursive: true });
  const logPath = join(opts.outDir, `${provider.info.id}.jsonl`);
  const log = createWriteStream(logPath);
  const raw = opts.rawLog ? createWriteStream(join(opts.outDir, `${provider.info.id}.raw.jsonl`)) : null;
  const write = (line: MetaLine | EventLine | ErrorLine | EndLine) => log.write(JSON.stringify(line) + '\n');

  let t0: number | null = null;
  let framesSent = 0;
  let partials = 0;
  let finals = 0;
  const errors: string[] = [];
  const wallMs = () => (t0 === null ? 0 : Math.round(clock.now() - t0));

  const onSegment = (seg: SttSegment) => {
    if (seg.isFinal) finals++;
    else partials++;
    write({
      type: seg.isFinal ? 'final' : 'partial',
      wallTime: new Date().toISOString(),
      wallMs: wallMs(),
      audioSentMs: framesSent * FRAME_MS,
      seg,
    });
  };
  provider.on('partial', onSegment);
  provider.on('final', onSegment);
  provider.onError((err) => {
    errors.push(err.message);
    write({ type: 'error', wallTime: new Date().toISOString(), wallMs: wallMs(), message: err.message });
  });
  if (raw) provider.onRaw((msg) => raw.write(JSON.stringify({ wallMs: wallMs(), msg }) + '\n'));

  let paceResult: PaceResult | null = null;
  let started = false;
  try {
    await provider.start({ channels, language: opts.language, keyterms: opts.keyterms });
    started = true;
    write({
      type: 'meta',
      provider: provider.info,
      recording: recording.name,
      channels,
      refDirs: recording.refDirs,
      durationMs: Math.round(recording.durationMs),
      language: opts.language,
      keyterms: opts.keyterms,
      speed,
      startedAt: new Date().toISOString(),
    });
    const tailBytes = Math.round(((opts.tailSilenceMs ?? 1500) / 1000) * 32_000);
    const tail = Buffer.alloc(tailBytes - (tailBytes % 640));
    paceResult = await pace({
      channels: recording.channels.map((c) => Buffer.concat([c, tail])),
      speed,
      clock,
      onFrame: (channel, pcm, index) => {
        if (t0 === null) t0 = clock.now();
        // Count the frame as sent before handing it over, so an event raised
        // synchronously by the provider is stamped with the audio it has seen.
        if (channel === channels - 1) framesSent = index + 1;
        provider.pushAudio(channel, pcm);
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    errors.push(message);
    write({ type: 'error', wallTime: new Date().toISOString(), wallMs: wallMs(), message });
  } finally {
    if (started) {
      try {
        await provider.stop();
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }
  }
  const ok = started && paceResult !== null && finals > 0;
  write({ type: 'end', ok, pace: paceResult, partials, finals, errors: errors.length });
  await closeStream(log);
  if (raw) await closeStream(raw);
  return { ok, logPath, partials, finals, errors };
}
