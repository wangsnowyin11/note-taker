import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS, type AppEvent, type Settings, type TranscriptEvent } from '@shared/index';
import type { SttEvent, SttSegment, SttStartOptions } from '@shared/stt';
import { parseReplayLog, ReplaySource, startReplay } from '../src/main/replay';
import {
  PipelineError,
  SessionController,
  type AudioFrame,
  type PipelineFactory,
  type SessionContext,
  type TranscriptSink,
  type TranscriptSource,
} from '../src/main/session';
import { Store } from '../src/main/store';

const FIXTURES = join(import.meta.dirname, '../fixtures/replay');

let store: Store;
let events: AppEvent[];
let settings: Settings;
let audioRoot: string;

beforeEach(() => {
  store = new Store(':memory:');
  events = [];
  settings = { ...DEFAULT_SETTINGS };
  audioRoot = mkdtempSync(join(tmpdir(), 'nt-audio-'));
});
afterEach(() => {
  store.close();
  rmSync(audioRoot, { recursive: true, force: true });
  vi.useRealTimers();
});

function controller(pipeline: PipelineFactory | null = null, onBroadcast?: (event: AppEvent) => void): SessionController {
  let clock = 1_000_000;
  return new SessionController({
    store,
    getSettings: () => settings,
    broadcast: (event) => {
      onBroadcast?.(event);
      events.push(event);
    },
    pipeline,
    meetingAudioDir: (id) => join(audioRoot, id),
    now: () => (clock += 1_000),
  });
}

const statuses = (): string[] => events.flatMap((e) => (e.type === 'session.state' ? [e.session.status] : []));

/** A source driven by the test. */
function manualSource() {
  let sink: TranscriptSink | null = null;
  let ctx: SessionContext | null = null;
  const source: TranscriptSource & { stopped: number } = {
    stopped: 0,
    start: async (c, s) => {
      ctx = c;
      sink = s;
    },
    stop: async () => {
      source.stopped++;
    },
  };
  return { source, sink: () => sink!, ctx: () => ctx! };
}

const RUN = { mode: 'replay', title: 'Test', scenario: 'online', sourceLang: 'en' } as const;

function turnStarted(meetingId: string, id = 't1', sourceLang = 'en'): TranscriptEvent {
  return {
    type: 'turn.started',
    meetingId,
    turn: { id, meetingId, speakerKey: 'ch1:0', sourceLang, startMs: 0, endMs: null, displayLang: 'source' },
    speaker: { speakerKey: 'ch1:0', displayName: null, isSelf: false, ordinal: 1 },
  };
}
function final(meetingId: string, id: string, text: string, turnId = 't1'): TranscriptEvent {
  return { type: 'utterance.final', meetingId, turnId, utterance: { id, turnId, startMs: 0, endMs: 500, text } };
}

describe('session lifecycle', () => {
  it('goes idle -> starting -> listening -> stopping -> idle and records the meeting', async () => {
    const c = controller();
    const { source } = manualSource();
    expect(c.getState().status).toBe('idle');

    const started = await c.run(source, RUN);
    expect(started).toMatchObject({ status: 'listening', mode: 'replay', scenario: 'online', sourceLang: 'en', error: null });
    const meeting = store.getMeeting(started.meetingId!)!;
    expect(meeting).toMatchObject({ title: 'Test', endedAt: null, sourceLang: 'en', preferredLang: 'zh-Hans' });
    // M3: how the meeting was produced is recorded with it (live or replay), for the history list.
    expect(meeting.mode).toBe('replay');
    expect(store.listMeetings()[0]!.mode).toBe('replay');

    const stopped = await c.stop();
    expect(stopped.status).toBe('idle');
    expect(statuses()).toEqual(['starting', 'listening', 'stopping', 'idle']);
    expect(source.stopped).toBe(1);
    expect(store.getMeeting(meeting.id)!.endedAt).toBeGreaterThan(meeting.startedAt);
  });

  it('allows only one session at a time', async () => {
    const c = controller();
    await c.run(manualSource().source, RUN);
    await expect(c.run(manualSource().source, RUN)).rejects.toThrow('already running');
    await expect(c.startLive()).rejects.toThrow('already running');
  });

  it('a second stop waits for the first, and a new session can start right after', async () => {
    const c = controller();
    let release = (): void => {};
    const slow: TranscriptSource = {
      start: async () => {},
      stop: () => new Promise<void>((resolve) => (release = resolve)),
    };
    await c.run(slow, RUN);
    const first = c.stop();
    const second = c.stop();
    expect(c.getState().status).toBe('stopping');
    await expect(c.run(manualSource().source, RUN)).rejects.toThrow('already running');
    release();
    expect((await first).status).toBe('idle');
    expect((await second).status).toBe('idle');
    expect(statuses()).toEqual(['starting', 'listening', 'stopping', 'idle']);
    expect((await c.run(manualSource().source, RUN)).status).toBe('listening');
  });

  it('stop is a no-op when idle', async () => {
    const c = controller();
    expect((await c.stop()).status).toBe('idle');
    expect(events).toEqual([]);
  });

  it('a source that cannot start leaves the session in error, and a new one can start', async () => {
    const c = controller();
    const failing: TranscriptSource = {
      start: async () => {
        throw new PipelineError('mic-permission', 'Microphone access was denied.');
      },
      stop: async () => {},
    };
    const state = await c.run(failing, { ...RUN, mode: 'live' });
    expect(state).toMatchObject({ status: 'error', error: { code: 'mic-permission', message: 'Microphone access was denied.' } });
    // Nothing is saved for a session that never started.
    expect(state.meetingId).toBeNull();
    expect(store.listMeetings()).toEqual([]);
    expect((await c.run(manualSource().source, RUN)).status).toBe('listening');
  });

  it('a failed start with "keep raw audio" on leaves no meeting and no audio directory', async () => {
    settings = { ...settings, keepRawAudio: true };
    const c = controller();
    let dir = '';
    const failing: TranscriptSource = {
      start: async (ctx) => {
        dir = ctx.rawAudioDir!;
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'ch0.wav'), 'x');
        throw new PipelineError('stt-auth', 'No API key.');
      },
      stop: async () => {},
    };
    const state = await c.run(failing, { ...RUN, mode: 'live' });
    expect(state).toMatchObject({ status: 'error', meetingId: null, keepingRawAudio: false });
    expect(store.listMeetings()).toEqual([]);
    expect(existsSync(dir)).toBe(false);
  });

  it('records a heartbeat while listening, so a crash still leaves an end time', async () => {
    vi.useFakeTimers();
    const c = controller();
    const { meetingId } = await c.run(manualSource().source, RUN);
    vi.advanceTimersByTime(12_000);
    // The process "dies" here: nothing ends the meeting.
    expect(store.getMeeting(meetingId!)!.endedAt).toBeNull();
    expect(store.closeDanglingMeetings()).toBe(1);
    const meeting = store.getMeeting(meetingId!)!;
    expect(meeting.endedAt! - meeting.startedAt).toBeGreaterThanOrEqual(2_000);
  });

  it('a source failing mid-session ends it with that error and stops the source', async () => {
    const c = controller();
    const { source, sink } = manualSource();
    await c.run(source, RUN);
    sink().fail({ code: 'stt-failed', message: 'socket closed' });
    await vi.waitFor(() => expect(c.getState().status).toBe('error'));
    expect(c.getState().error).toEqual({ code: 'stt-failed', message: 'socket closed' });
    expect(source.stopped).toBe(1);
  });

  it('reports reconnecting and back, without duplicates', async () => {
    const c = controller();
    const { source, sink } = manualSource();
    await c.run(source, RUN);
    sink().status('reconnecting');
    sink().status('reconnecting');
    sink().status('listening');
    expect(statuses()).toEqual(['starting', 'listening', 'reconnecting', 'listening']);
  });

  it('ignores anything a source says after its session ended', async () => {
    const c = controller();
    const { source, sink } = manualSource();
    const { meetingId } = await c.run(source, RUN);
    await c.stop();
    const before = events.length;
    sink().emit(turnStarted(meetingId!));
    sink().status('reconnecting');
    sink().fail({ code: 'internal', message: 'late' });
    sink().end();
    expect(events).toHaveLength(before);
    expect(store.listTurns(meetingId!)).toEqual([]);
    expect(c.getState().status).toBe('idle');
  });
});

describe('event path: persist, then broadcast', () => {
  it('has each utterance on disk before any window hears about it', async () => {
    const seenOnDisk: boolean[] = [];
    const c = controller(null, (event) => {
      if (event.type === 'utterance.final') {
        seenOnDisk.push(store.listTurnUtterances(event.turnId).some((u) => u.id === event.utterance.id));
      }
    });
    const { source, sink } = manualSource();
    const { meetingId } = await c.run(source, RUN);
    sink().emit(turnStarted(meetingId!));
    sink().emit({ type: 'utterance.partial', meetingId: meetingId!, turnId: 't1', text: 'We need', startMs: 0, endMs: 300 });
    sink().emit(final(meetingId!, 'u1', 'We need to move the launch.'));
    // Still mid-session: nothing has been stopped or flushed.
    expect(seenOnDisk).toEqual([true]);
    expect(store.getMeetingDetail(meetingId!)!.turns[0]!.utterances.map((u) => u.text)).toEqual(['We need to move the launch.']);
    expect(store.search('move the launch')).toHaveLength(1);
    expect(store.search('We need')).toHaveLength(1); // the final, not the partial
    expect(events.map((e) => e.type)).toEqual(['session.state', 'session.state', 'turn.started', 'utterance.partial', 'utterance.final']);
  });

  it('stores the turn language and key points, and keeps broadcasting if a write fails', async () => {
    const c = controller();
    const { source, sink } = manualSource();
    const { meetingId } = await c.run(source, RUN);
    sink().emit(turnStarted(meetingId!, 't1', 'zh-Hans'));
    expect(store.getTurn('t1')?.sourceLang).toBe('zh-Hans');

    const state = { speakers: {}, decisions: [{ id: 'd1', text: '决定', sourceUtteranceIds: [] }], actionItems: [] };
    sink().emit({ type: 'keypoints.updated', meetingId: meetingId!, lang: 'zh-Hans', state, updatedAt: 7 });
    expect(store.getKeyPoints(meetingId!, 'zh-Hans')?.state).toEqual(state);

    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    sink().emit(final(meetingId!, 'u9', 'orphan', 'no-such-turn'));
    expect(events.at(-1)).toMatchObject({ type: 'utterance.final' });
    expect(errors).toHaveBeenCalled();
    errors.mockRestore();
  });

  it('writes nothing to the store when persist is off', async () => {
    const c = controller();
    const { source, sink } = manualSource();
    const { meetingId } = await c.run(source, { ...RUN, persist: false });
    sink().emit(turnStarted(meetingId!));
    sink().emit(final(meetingId!, 'u1', 'not saved'));
    await c.stop();
    expect(store.listMeetings()).toEqual([]);
    expect(events.filter((e) => e.type === 'utterance.final')).toHaveLength(1);
  });
});

describe('replay through the controller', () => {
  it('plays a sample log end to end into the store and the event stream', async () => {
    vi.useFakeTimers();
    const c = controller();
    const state = await startReplay(c, { file: join(FIXTURES, 'mixed-language.jsonl'), speed: 8 });
    expect(state).toMatchObject({ status: 'listening', mode: 'replay', sourceLang: 'auto' });
    const meetingId = state.meetingId!;

    // Halfway: finalized sentences are already saved while the session is still running.
    await vi.advanceTimersByTimeAsync(1_500);
    expect(c.getState().status).toBe('listening');
    const midway = store.getMeetingDetail(meetingId)!;
    expect(midway.meeting.endedAt).toBeNull();
    expect(midway.turns.flatMap((t) => t.utterances).length).toBeGreaterThan(0);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(c.getState().status).toBe('idle');
    expect(statuses()).toEqual(['starting', 'listening', 'stopping', 'idle']);

    const detail = store.getMeetingDetail(meetingId)!;
    expect(detail.meeting).toMatchObject({ title: 'Sample: mixed languages (English + Chinese)', sourceLang: 'auto' });
    expect(detail.meeting.endedAt).not.toBeNull();
    expect(detail.turns.map((t) => t.sourceLang)).toEqual(['en', 'zh-Hans', 'en', 'en', 'zh-Hans', 'en']);
    expect(detail.turns.every((t) => t.meetingId === meetingId && t.id.startsWith(`${meetingId}/`))).toBe(true);
    expect(detail.speakers).toHaveLength(3);
    expect(store.search('销售团队', { meetingId })).toHaveLength(1);

    // What the windows saw is exactly the log, in order, re-addressed to this meeting.
    const log = parseReplayLog((await import('node:fs')).readFileSync(join(FIXTURES, 'mixed-language.jsonl'), 'utf8'));
    const transcript = events.filter((e) => e.type !== 'session.state');
    expect(transcript.map((e) => e.type)).toEqual(log.records.map((r) => r.event.type));
    expect(transcript.every((e) => 'meetingId' in e && e.meetingId === meetingId)).toBe(true);
  });

  it('can replay the same log twice into separate meetings', async () => {
    vi.useFakeTimers();
    const c = controller();
    for (let i = 0; i < 2; i++) {
      await startReplay(c, { file: join(FIXTURES, 'english-3-speakers.jsonl'), speed: Infinity });
      await vi.advanceTimersByTimeAsync(10);
      expect(c.getState().status).toBe('idle');
    }
    const meetings = store.listMeetings();
    expect(meetings).toHaveLength(2);
    const [a, b] = meetings.map((m) => store.getMeetingDetail(m.id)!);
    expect(a!.turns.length).toBe(b!.turns.length);
    expect(a!.turns.length).toBeGreaterThan(10);
    expect(a!.speakers.map((s) => s.speakerKey)).toEqual(['ch0:0', 'ch1:0', 'ch1:1']);
  });

  it('stopping a replay early ends the meeting and stops the events', async () => {
    vi.useFakeTimers();
    const c = controller();
    const { meetingId } = await c.run(
      new ReplaySource(parseReplayLog((await import('node:fs')).readFileSync(join(FIXTURES, 'english-3-speakers.jsonl'), 'utf8'))),
      RUN,
    );
    await vi.advanceTimersByTimeAsync(20_000);
    await c.stop();
    const count = events.length;
    await vi.advanceTimersByTimeAsync(200_000);
    expect(events).toHaveLength(count);
    expect(store.getMeeting(meetingId!)!.endedAt).not.toBeNull();
  });

  it('rejects a missing log file without starting a session', async () => {
    const c = controller();
    await expect(startReplay(c, { file: join(FIXTURES, 'nope.jsonl') })).rejects.toThrow();
    expect(c.getState().status).toBe('idle');
    expect(store.listMeetings()).toEqual([]);
  });
});

describe('live session', () => {
  it('fails visibly while the pipeline is not built', async () => {
    const c = controller(null);
    const state = await c.startLive({ title: 'Standup' });
    expect(state).toMatchObject({ status: 'error', mode: 'live', meetingId: null, error: { code: 'pipeline-unavailable' } });
    expect(store.listMeetings()).toEqual([]);
    expect(statuses()).toEqual(['error']);
  });

  /** Fake components recording how the controller drives the seams D will implement. */
  function fakePipeline() {
    const calls: string[] = [];
    let onFrame: (frame: AudioFrame) => void = () => {};
    const sttListeners: Partial<Record<SttEvent, (seg: SttSegment) => void>> = {};
    let onAssembled: (event: TranscriptEvent) => void = () => {};
    let startOptions: SttStartOptions | null = null;
    let context: SessionContext | null = null;
    const pushed: [number, number][] = [];

    const factory: PipelineFactory = {
      createAudioSource: () => ({
        start: async ({ scenario }) => void calls.push(`audio.start ${scenario}`),
        stop: async () => void calls.push('audio.stop'),
        onFrame: (cb) => void (onFrame = cb),
        onEvent: () => {},
        onError: () => {},
      }),
      createSttProvider: () => ({
        supportedLanguages: ['en'],
        supportsAutoDetect: false,
        start: async (opts) => {
          startOptions = opts;
          calls.push('stt.start');
        },
        pushAudio: (channel, pcm) => void pushed.push([channel, pcm.length]),
        on: (event, cb) => void (sttListeners[event] = cb),
        stop: async () => {
          calls.push('stt.stop');
          // A real provider flushes its last final while stopping.
          sttListeners.final?.(segment('Last words.', true));
        },
      }),
      createAssembler: (ctx) => {
        context = ctx;
        let n = 0;
        return {
          push: (seg) => {
            calls.push(`assembler.push ${seg.isFinal ? 'final' : 'partial'}`);
            if (n++ === 0) onAssembled(turnStarted(ctx.meetingId));
            onAssembled(
              seg.isFinal
                ? final(ctx.meetingId, `u${n}`, seg.text)
                : { type: 'utterance.partial', meetingId: ctx.meetingId, turnId: 't1', text: seg.text, startMs: seg.startMs, endMs: seg.endMs },
            );
          },
          flush: () => void calls.push('assembler.flush'),
          onEvent: (cb) => void (onAssembled = cb),
        };
      },
    };
    return {
      factory, calls, pushed,
      frame: (frame: AudioFrame) => onFrame(frame),
      stt: (event: SttEvent, seg: SttSegment) => sttListeners[event]!(seg),
      startOptions: () => startOptions!,
      context: () => context!,
    };
  }

  function segment(text: string, isFinal: boolean): SttSegment {
    return { channel: 1, speaker: '0', language: 'en', text, words: [], isFinal, startMs: 0, endMs: 500 };
  }

  it('wires audio -> STT -> assembler -> events, and stops in the right order', async () => {
    const p = fakePipeline();
    settings = { ...settings, meetingSourceLang: 'ja', defaultScenario: 'room' };
    const c = controller(p.factory);

    const state = await c.startLive({ keyterms: ['Kubernetes'] });
    expect(state).toMatchObject({ status: 'listening', mode: 'live', scenario: 'room', sourceLang: 'ja', keepingRawAudio: false });
    expect(p.startOptions()).toEqual({ channels: 1, language: 'ja', keyterms: ['Kubernetes'] });
    expect(p.context()).toMatchObject({ meetingId: state.meetingId, preferredLang: 'zh-Hans', rawAudioDir: null });
    expect(store.getMeeting(state.meetingId!)!.title).toMatch(/^Meeting \d{4}-\d\d-\d\d \d\d:\d\d$/);

    p.frame({ channel: 0, timestampMs: 0, pcm: Buffer.alloc(640) });
    expect(p.pushed).toEqual([[0, 640]]);
    p.stt('partial', segment('Hello', false));
    p.stt('final', segment('Hello everyone.', true));

    await c.stop();
    expect(p.calls).toEqual([
      'stt.start', 'audio.start room',
      'assembler.push partial', 'assembler.push final',
      'audio.stop', 'stt.stop', 'assembler.push final', 'assembler.flush',
    ]);
    // The final that arrived during stop was still saved.
    expect(store.getMeetingDetail(state.meetingId!)!.turns[0]!.utterances.map((u) => u.text)).toEqual(['Hello everyone.', 'Last words.']);
    // Audio arriving after stop goes nowhere.
    p.frame({ channel: 0, timestampMs: 20, pcm: Buffer.alloc(640) });
    expect(p.pushed).toHaveLength(1);
  });

  it('uses two channels for online and hybrid, and request values over settings', async () => {
    const p = fakePipeline();
    const c = controller(p.factory);
    await c.startLive({ scenario: 'hybrid', sourceLang: 'auto', title: '  Board prep  ' });
    expect(p.startOptions()).toMatchObject({ channels: 2, language: 'auto' });
    expect(store.listMeetings()[0]).toMatchObject({ title: 'Board prep', scenario: 'hybrid', sourceLang: 'auto' });
  });

  it('hands the pipeline a raw-audio directory only when the setting is on', async () => {
    settings = { ...settings, keepRawAudio: true };
    const p = fakePipeline();
    const c = controller(p.factory);
    const state = await c.startLive();
    expect(state.keepingRawAudio).toBe(true);
    expect(p.context().rawAudioDir).toBe(join(audioRoot, state.meetingId!));
    expect(store.getMeeting(state.meetingId!)!.audioDir).toBe(join(audioRoot, state.meetingId!));
  });
});

describe('rename and delete', () => {
  it('renames a speaker in a saved meeting and announces it', async () => {
    const c = controller();
    const { source, sink } = manualSource();
    const { meetingId } = await c.run(source, RUN);
    sink().emit(turnStarted(meetingId!));
    await c.stop();

    c.renameSpeaker({ meetingId: meetingId!, speakerKey: 'ch1:0', displayName: '  Sarah ' });
    expect(store.listSpeakers(meetingId!)[0]!.displayName).toBe('Sarah');
    expect(events.at(-1)).toEqual({ type: 'speaker.renamed', meetingId, speakerKey: 'ch1:0', displayName: 'Sarah' });

    c.renameSpeaker({ meetingId: meetingId!, speakerKey: 'ch1:0', displayName: '   ' });
    expect(store.listSpeakers(meetingId!)[0]!.displayName).toBeNull();
    expect(() => c.renameSpeaker({ meetingId: meetingId!, speakerKey: 'ch7:7', displayName: 'X' })).toThrow('Unknown speaker');
  });

  it('deletes a meeting with its kept audio, but not the one in session', async () => {
    const c = controller();
    const { source, sink } = manualSource();
    const { meetingId } = await c.run(source, RUN);
    sink().emit(turnStarted(meetingId!));
    sink().emit(final(meetingId!, 'u1', 'to be deleted'));
    const audioDir = join(audioRoot, meetingId!);
    mkdirSync(audioDir, { recursive: true });
    writeFileSync(join(audioDir, 'ch0.wav'), 'pcm');

    await expect(c.deleteMeeting(meetingId!)).rejects.toThrow('Stop the session');
    expect(store.getMeeting(meetingId!)).not.toBeNull();

    await c.stop();
    await c.deleteMeeting(meetingId!);
    expect(store.getMeeting(meetingId!)).toBeNull();
    expect(store.search('deleted')).toEqual([]);
    expect(existsSync(audioDir)).toBe(false);
    await expect(c.deleteMeeting('never-existed')).resolves.toBeUndefined();
  });
});
