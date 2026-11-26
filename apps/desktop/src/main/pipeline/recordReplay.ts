/**
 * Records a run of the real pipeline (audio frames -> STT provider ->
 * TranscriptAssembler) as a replay log (`src/shared/replay.ts`), so the UI
 * can be developed against real assembler output without a meeting.
 *
 * `atMs` of each record is the position on the audio timeline at which the
 * event was produced, so a replay at 1x shows the events with the timing a
 * live session would have had.
 */
import type { Scenario } from '@shared/domain';
import type { TranscriptEvent } from '@shared/events';
import type { SourceLangSetting } from '@shared/lang';
import { REPLAY_FORMAT_VERSION, type ReplayHeader, type ReplayRecord } from '@shared/replay';
import { FRAME_BYTES, FRAME_MS } from '../audio/protocol';
import { loadChannels } from '../audio/fileAudioSource';
import type { SessionSttProvider } from '../session/seams';
import { LiveTranscriptAssembler, type AssemblerOptions } from './assembler';

export type RecordReplayOptions = {
  provider: SessionSttProvider;
  scenario: Scenario;
  sourceLang: SourceLangSetting;
  title?: string;
  /** A recording to play (directory with `ch0.wav` [+ `ch1.wav`], or one WAV). Omit to feed silence. */
  audioPath?: string;
  /** Length of the run when there is no recording, or to cut a recording short. */
  durationMs?: number;
  /** 0 (default) runs as fast as possible; use 1 for a provider that needs real-time audio. */
  speed?: number;
  assembler?: Partial<AssemblerOptions>;
};

export type RecordReplayResult = { header: ReplayHeader; records: ReplayRecord[]; text: string };

export async function recordReplayLog(options: RecordReplayOptions): Promise<RecordReplayResult> {
  const { provider, scenario } = options;
  const channelCount = scenario === 'room' ? 1 : 2;
  const recorded = options.audioPath ? loadChannels(options.audioPath, scenario) : null;
  const recordedMs = recorded ? Math.ceil((recorded[0]?.length ?? 0) / FRAME_BYTES) * FRAME_MS : 0;
  const durationMs = options.durationMs ?? recordedMs;
  if (!(durationMs > 0)) throw new Error('Nothing to record: give a recording or a duration.');

  // Opaque ids while running; renamed to t1, t2, ... / u1, u2, ... below. Replay rewrites them anyway.
  let minted = 0;
  const assembler = new LiveTranscriptAssembler({
    meetingId: 'replay',
    scenario,
    ...options.assembler,
    newId: () => `x${++minted}`,
  });

  let nowMs = 0;
  const raw: { atMs: number; event: TranscriptEvent }[] = [];
  assembler.onEvent((event) => raw.push({ atMs: nowMs, event }));
  provider.on('partial', (segment) => assembler.push(segment));
  provider.on('final', (segment) => assembler.push(segment));

  await provider.start({ channels: channelCount, language: options.sourceLang, keyterms: [] });
  const speed = options.speed ?? 0;
  const t0 = performance.now();
  const silence = Buffer.alloc(FRAME_BYTES);
  for (let i = 0; i * FRAME_MS < durationMs; i++) {
    if (speed > 0) {
      const wait = t0 + (i * FRAME_MS) / speed - performance.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    } else if (i % 500 === 0) {
      // Let a network provider's messages in.
      await new Promise((resolve) => setImmediate(resolve));
    }
    nowMs = (i + 1) * FRAME_MS;
    assembler.advance(nowMs);
    for (let ch = 0; ch < channelCount; ch++) {
      const data = recorded?.[ch];
      let pcm = data ? data.subarray(i * FRAME_BYTES, (i + 1) * FRAME_BYTES) : silence;
      if (pcm.length < FRAME_BYTES) pcm = Buffer.concat([pcm, silence.subarray(pcm.length)]);
      provider.pushAudio(ch, pcm);
    }
  }
  await provider.stop();
  assembler.flush();

  // Rename the opaque ids to t1, t2, ... and u1, u2, ... in order of appearance.
  const names = new Map<string, string>();
  let turnCount = 0;
  let utteranceCount = 0;
  for (const { event } of raw) {
    if (event.type === 'turn.started' && !names.has(event.turn.id)) names.set(event.turn.id, `t${++turnCount}`);
    if (event.type === 'utterance.final' && !names.has(event.utterance.id)) names.set(event.utterance.id, `u${++utteranceCount}`);
  }
  const rename = (id: string): string => names.get(id) ?? id;
  const records: ReplayRecord[] = raw.map(({ atMs, event }) => {
    switch (event.type) {
      case 'turn.started':
        return { atMs, event: { ...event, turn: { ...event.turn, id: rename(event.turn.id) } } };
      case 'utterance.partial':
        return { atMs, event: { ...event, turnId: rename(event.turnId) } };
      case 'utterance.final':
        return {
          atMs,
          event: {
            ...event,
            turnId: rename(event.turnId),
            utterance: { ...event.utterance, id: rename(event.utterance.id), turnId: rename(event.utterance.turnId) },
          },
        };
      default:
        return { atMs, event };
    }
  });

  const header: ReplayHeader = {
    replay: REPLAY_FORMAT_VERSION,
    ...(options.title ? { title: options.title } : {}),
    scenario,
    sourceLang: options.sourceLang,
  };
  const text = [JSON.stringify(header), ...records.map((record) => JSON.stringify(record))].join('\n') + '\n';
  return { header, records, text };
}
