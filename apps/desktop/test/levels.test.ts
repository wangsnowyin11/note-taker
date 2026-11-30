import { describe, expect, it, vi } from 'vitest';
import type { AudioHint, ChannelLevel } from '@shared/setup';
import { expectedChannels, hintFor, LevelMonitor, withLevelMonitor } from '../src/main/audio/levels';
import { FRAME_BYTES } from '../src/main/audio/protocol';
import type { AudioFrame, AudioSource, PipelineFactory, SessionContext } from '../src/main/session/seams';

/** One 20 ms frame whose every sample is `value` (0 = digital silence). */
function frame(channel: number, value: number): Pick<AudioFrame, 'channel' | 'pcm'> {
  const pcm = Buffer.alloc(FRAME_BYTES);
  for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(value, i);
  return { channel, pcm };
}

function monitor(options: { silenceMs?: number; intervalMs?: number } = {}) {
  let now = 1_000;
  const levels: { meetingId: string | null; channels: ChannelLevel[] }[] = [];
  const hints: (AudioHint | null)[] = [];
  const heard = vi.fn();
  const m = new LevelMonitor({
    onLevels: (meetingId, channels) => levels.push({ meetingId, channels }),
    onHint: (hint) => hints.push(hint),
    onSystemAudioHeard: heard,
    now: () => now,
    intervalMs: options.intervalMs ?? 200,
    silenceMs: options.silenceMs ?? 10_000,
  });
  /** Feeds `ms` of audio, 20 ms at a time, with the given sample value per channel. */
  const feed = (ms: number, values: Record<number, number>): void => {
    for (let t = 0; t < ms; t += 20) {
      now += 20;
      for (const [channel, value] of Object.entries(values)) m.onFrame(frame(Number(channel), value));
    }
  };
  return { m, levels, hints, heard, feed, advance: (ms: number) => (now += ms) };
}

describe('level events', () => {
  it('are throttled to one per interval however many frames arrive', () => {
    const t = monitor();
    t.m.begin('m1', 'online');
    t.feed(2_000, { 0: 3000, 1: 0 }); // 100 frames per channel
    // 2 s at 200 ms: at most 10 events, never one per frame.
    expect(t.levels.length).toBeGreaterThanOrEqual(8);
    expect(t.levels.length).toBeLessThanOrEqual(10);
    expect(t.levels.every((l) => l.meetingId === 'm1')).toBe(true);
  });

  it('carry the peak of each channel since the previous event, and whether the channel was ever anything but zeros', () => {
    const t = monitor();
    t.m.begin('m1', 'online');
    t.feed(400, { 0: 16384, 1: 0 });
    const last = t.levels.at(-1)!.channels;
    expect(last).toEqual([
      { channel: 0, peak: 0.5, flat: false },
      { channel: 1, peak: 0, flat: true },
    ]);
    // The peak is per window: a loud moment does not stick.
    t.feed(400, { 0: 328, 1: 0 });
    expect(t.levels.at(-1)!.channels[0]!.peak).toBeCloseTo(0.01, 2);
  });

  it('names only the channels the scenario captures', () => {
    expect(expectedChannels('room')).toEqual([0]);
    expect(expectedChannels('online')).toEqual([0, 1]);
    expect(expectedChannels('hybrid')).toEqual([0, 1]);
    const t = monitor();
    t.m.begin('m1', 'room');
    t.feed(400, { 0: 100 });
    expect(t.levels.at(-1)!.channels.map((c) => c.channel)).toEqual([0]);
  });

  it('stop when capture ends, and nothing is reported for frames that arrive afterwards', () => {
    const t = monitor();
    t.m.begin('m1', 'room');
    t.feed(400, { 0: 100 });
    const count = t.levels.length;
    t.m.end();
    t.feed(400, { 0: 100 });
    expect(t.levels.length).toBe(count);
    expect(t.m.state()).toEqual({ levels: null, hint: null });
  });

  it('give a window that opens mid-session the latest levels and hint', () => {
    const t = monitor({ silenceMs: 1_000 });
    t.m.begin('m1', 'room');
    t.feed(1_400, { 0: 0 });
    expect(t.m.state().levels).toEqual([{ channel: 0, peak: 0, flat: true }]);
    expect(t.m.state().hint).toEqual({ code: 'mic-zeros', meetingId: 'm1' });
  });

  it('report system audio as heard once per session, at the first sample that is not zero', () => {
    const t = monitor();
    t.m.begin('m1', 'online');
    t.feed(200, { 0: 500, 1: 0 });
    expect(t.heard).not.toHaveBeenCalled();
    t.feed(200, { 0: 500, 1: 3 });
    t.feed(200, { 0: 500, 1: 900 });
    expect(t.heard).toHaveBeenCalledTimes(1);
  });
});

describe('silent-input hint', () => {
  it('says nothing before the silence time has passed', () => {
    const t = monitor();
    t.m.begin('m1', 'online');
    t.feed(9_000, { 0: 0, 1: 0 });
    expect(t.hints).toEqual([]);
  });

  it('system audio all zeros for 10 s: the signature of a missing system-audio permission (or of nothing playing)', () => {
    const t = monitor();
    t.m.begin('m1', 'online');
    t.feed(10_400, { 0: 2000, 1: 0 });
    expect(t.hints).toEqual([{ code: 'system-audio-zeros', meetingId: 'm1' }]);
    // Sound arrives: the hint goes away and does not come back when it is quiet again.
    t.feed(400, { 0: 2000, 1: 1500 });
    t.feed(20_000, { 0: 0, 1: 0 });
    expect(t.hints).toEqual([{ code: 'system-audio-zeros', meetingId: 'm1' }, null]);
  });

  it('the microphone delivering only zeros (room): a muted or wrong input, or no permission', () => {
    const t = monitor();
    t.m.begin('m1', 'room');
    t.feed(10_400, { 0: 0 });
    expect(t.hints).toEqual([{ code: 'mic-zeros', meetingId: 'm1' }]);
  });

  it('samples arrive but nothing is loud enough to be speech: "nothing heard yet", until someone speaks', () => {
    const t = monitor();
    t.m.begin('m1', 'room');
    t.feed(10_400, { 0: 40 }); // room noise, about -58 dBFS
    expect(t.hints).toEqual([{ code: 'no-sound', meetingId: 'm1' }]);
    t.feed(400, { 0: 4000 });
    expect(t.hints.at(-1)).toBeNull();
  });

  it('gets milder as channels come alive: system audio first, then the microphone', () => {
    const t = monitor({ silenceMs: 1_000 });
    t.m.begin('m1', 'online');
    t.feed(1_400, { 0: 0, 1: 0 });
    t.feed(400, { 0: 0, 1: 20 }); // the Mac plays something very quiet
    t.feed(400, { 0: 20, 1: 20 }); // the microphone wakes up, still nothing like speech
    t.feed(400, { 0: 20, 1: 5000 }); // someone speaks in the meeting
    expect(t.hints.map((h) => h?.code ?? null)).toEqual(['system-audio-zeros', 'mic-zeros', 'no-sound', null]);
  });

  it('no hint at all when there is sound from the start', () => {
    const t = monitor();
    t.m.begin('m1', 'online');
    t.feed(15_000, { 0: 3000, 1: 3000 });
    expect(t.hints).toEqual([]);
  });

  it('ends with the session: the hint is withdrawn', () => {
    const t = monitor({ silenceMs: 1_000 });
    t.m.begin('m1', 'room');
    t.feed(1_400, { 0: 0 });
    t.m.endFor('another-meeting');
    expect(t.hints).toHaveLength(1);
    t.m.endFor('m1');
    expect(t.hints).toEqual([{ code: 'mic-zeros', meetingId: 'm1' }, null]);
  });

  it('hintFor covers every combination', () => {
    const ch = (everNonZero: boolean, everLoud: boolean) => ({ everNonZero, everLoud });
    expect(hintFor(new Map([[0, ch(true, true)], [1, ch(false, false)]]), [0, 1])).toBe('system-audio-zeros');
    expect(hintFor(new Map([[0, ch(false, false)], [1, ch(true, true)]]), [0, 1])).toBe('mic-zeros');
    expect(hintFor(new Map([[0, ch(true, false)], [1, ch(true, false)]]), [0, 1])).toBe('no-sound');
    expect(hintFor(new Map([[0, ch(true, false)], [1, ch(true, true)]]), [0, 1])).toBeNull();
    expect(hintFor(new Map([[0, ch(true, true)]]), [0])).toBeNull();
    // A channel that never delivered a frame counts as silent.
    expect(hintFor(new Map(), [0])).toBe('mic-zeros');
  });
});

describe('withLevelMonitor', () => {
  it('feeds the monitor from the session audio source and changes nothing else about the pipeline', () => {
    const listeners: ((f: AudioFrame) => void)[] = [];
    const source = { onFrame: (cb: (f: AudioFrame) => void) => void listeners.push(cb) } as unknown as AudioSource;
    const assembler = {} as ReturnType<PipelineFactory['createAssembler']>;
    const stt = {} as ReturnType<PipelineFactory['createSttProvider']>;
    const factory: PipelineFactory = { createAudioSource: () => source, createAssembler: () => assembler, createSttProvider: () => stt };
    const seen = { begin: vi.fn(), onFrame: vi.fn() };
    const wrapped = withLevelMonitor(factory, seen);
    const ctx = { meetingId: 'm9', scenario: 'hybrid' } as SessionContext;

    expect(wrapped.createAssembler(ctx)).toBe(assembler);
    expect(wrapped.createSttProvider(ctx)).toBe(stt);
    expect(wrapped.createAudioSource(ctx)).toBe(source);
    expect(seen.begin).toHaveBeenCalledWith('m9', 'hybrid');
    const f = { ...frame(1, 7), timestampMs: 0 } as AudioFrame;
    listeners.forEach((cb) => cb(f));
    expect(seen.onFrame).toHaveBeenCalledWith(f);
  });
});
