import type { SttSegment } from '@shared/stt';
import { RawAudioWriter } from '../audio/rawAudioWriter';
import { SegmentLog } from '../stt/segmentLog';
import { toSessionError, type PipelineFactory, type SessionContext, type TranscriptSink, type TranscriptSource } from './seams';

/**
 * Wires the three live components together:
 *
 *   AudioSource --frames--> SttProvider --segments--> TranscriptAssembler --events--> sink
 *
 * This is only plumbing. The components themselves come from the
 * `PipelineFactory` that workstream D supplies.
 *
 * When `ctx.rawAudioDir` is set (the user turned `keepRawAudio` on), the
 * frames are also written to `ch0.wav` / `ch1.wav` there (TECH_DESIGN 3.7,
 * "Raw audio"). When it is null no audio touches the disk.
 *
 * The same debug setting also keeps `stt-segments.jsonl` there: every segment
 * the provider sent, with the speaker id it gave each word, so "who said
 * what" can be checked against the audio afterwards. It is deleted with the
 * meeting, like the audio.
 */
export class LiveSource implements TranscriptSource {
  private stopFns: (() => Promise<void> | void)[] = [];
  private stopped = false;

  constructor(private readonly factory: PipelineFactory) {}

  async start(ctx: SessionContext, sink: TranscriptSink): Promise<void> {
    const assembler = this.factory.createAssembler(ctx);
    const stt = this.factory.createSttProvider(ctx);
    const audio = this.factory.createAudioSource(ctx);
    // Stop order: no new audio first, then let the provider flush its last
    // finals into the assembler, then close the in-progress lines.
    const rawAudio = ctx.rawAudioDir ? new RawAudioWriter(ctx.rawAudioDir) : null;
    const segmentLog = ctx.rawAudioDir ? new SegmentLog(ctx.rawAudioDir) : null;
    this.stopFns = [
      () => audio.stop(),
      () => rawAudio?.close(),
      () => stt.stop(),
      () => assembler.flush(),
      () => segmentLog?.close(),
    ];

    // Callbacks that must go quiet once stop() was called.
    const guard =
      <A extends unknown[]>(fn: (...args: A) => void) =>
      (...args: A): void => {
        if (!this.stopped) fn(...args);
      };
    // Not guarded: segments that arrive while stopping (the provider's final flush) still count.
    const push = (segment: SttSegment): void => {
      segmentLog?.write(segment);
      assembler.push(segment);
    };

    assembler.onEvent((event) => sink.emit(event));
    stt.on('partial', push);
    stt.on('final', push);
    stt.onStatus?.(guard((status) => sink.status(status === 'connected' ? 'listening' : 'reconnecting')));
    stt.onError?.(guard((err) => sink.fail(toSessionError(err, 'stt-failed'))));
    audio.onFrame(guard((frame) => stt.pushAudio(frame.channel, frame.pcm)));
    if (rawAudio) audio.onFrame(guard((frame) => rawAudio.write(frame)));
    audio.onError(guard((err) => sink.fail(toSessionError(err, 'audio-failed'))));

    await stt.start({
      channels: ctx.scenario === 'room' ? 1 : 2,
      language: ctx.sourceLang,
      keyterms: ctx.keyterms,
      ...(ctx.keytermSoundsLike && Object.keys(ctx.keytermSoundsLike).length > 0 ? { soundsLike: ctx.keytermSoundsLike } : {}),
    });
    await audio.start({ scenario: ctx.scenario });
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    for (const stop of this.stopFns) {
      try {
        await stop();
      } catch {
        // Keep stopping the remaining components; the session is ending anyway.
      }
    }
  }
}
