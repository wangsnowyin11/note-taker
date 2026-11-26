import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionError } from '@shared/domain';
import type { TranscriptEvent } from '@shared/events';
import { parseReplayLog, rebaseEvent, ReplaySource, type ReplayLog } from '../src/main/replay';
import type { SessionContext, TranscriptSink } from '../src/main/session/seams';

const CTX: SessionContext = {
  meetingId: 'M',
  scenario: 'online',
  sourceLang: 'en',
  preferredLang: 'zh-Hans',
  keyterms: [],
  rawAudioDir: null,
};

function partial(turnId: string, text: string): TranscriptEvent {
  return { type: 'utterance.partial', meetingId: 'replay', turnId, text, startMs: 0, endMs: 0 };
}

function logOf(...records: [number, TranscriptEvent][]): ReplayLog {
  return { header: { replay: 1 }, records: records.map(([atMs, event]) => ({ atMs, event })) };
}

/** A sink that records what happened and at what (fake) time. */
function recorder() {
  const t0 = Date.now();
  const seen: { at: number; what: string }[] = [];
  const sink: TranscriptSink = {
    emit: (event) => seen.push({ at: Date.now() - t0, what: event.type === 'utterance.partial' ? event.text : event.type }),
    status: () => {},
    end: () => seen.push({ at: Date.now() - t0, what: '<end>' }),
    fail: (error: SessionError) => seen.push({ at: Date.now() - t0, what: `<fail ${error.code}>` }),
  };
  return { seen, sink };
}

describe('ReplaySource timing and order', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const LOG = logOf([100, partial('t1', 'a')], [100, partial('t1', 'b')], [450, partial('t1', 'c')], [2_000, partial('t1', 'd')]);

  it('emits nothing before start() returns, then each event at its time, then ends', async () => {
    const { seen, sink } = recorder();
    const source = new ReplaySource(LOG);
    await source.start(CTX, sink);
    expect(seen).toEqual([]);

    await vi.advanceTimersByTimeAsync(99);
    expect(seen).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(seen.map((s) => s.what)).toEqual(['a', 'b']);
    await vi.advanceTimersByTimeAsync(349);
    expect(seen).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(seen.map((s) => s.what)).toEqual(['a', 'b', 'c']);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(seen).toEqual([
      { at: 100, what: 'a' },
      { at: 100, what: 'b' },
      { at: 450, what: 'c' },
      { at: 2_000, what: 'd' },
      { at: 2_000, what: '<end>' },
    ]);
  });

  it('plays faster at a higher speed, keeping the order', async () => {
    const { seen, sink } = recorder();
    await new ReplaySource(LOG, { speed: 4 }).start(CTX, sink);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(seen).toEqual([
      { at: 25, what: 'a' },
      { at: 25, what: 'b' },
      { at: 113, what: 'c' }, // 112.5 ms, rounded up by the timer
      { at: 500, what: 'd' },
      { at: 500, what: '<end>' },
    ]);
  });

  it('plays everything at once with speed Infinity, still in file order', async () => {
    const { seen, sink } = recorder();
    await new ReplaySource(LOG, { speed: Infinity }).start(CTX, sink);
    await vi.advanceTimersByTimeAsync(0);
    expect(seen.map((s) => s.what)).toEqual(['a', 'b', 'c', 'd', '<end>']);
  });

  it('does not let a late timer shift the rest of the log', async () => {
    const { seen, sink } = recorder();
    await new ReplaySource(LOG).start(CTX, sink);
    vi.setSystemTime(Date.now() + 300); // the process was busy for 300 ms
    await vi.advanceTimersByTimeAsync(150);
    expect(seen.map((s) => s.what)).toEqual(['a', 'b', 'c']); // a and b late, c on time (450)
    await vi.advanceTimersByTimeAsync(1_549);
    expect(seen).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(seen.at(-2)).toEqual({ at: 2_000, what: 'd' });
  });

  it('stops immediately: no further events and no end signal', async () => {
    const { seen, sink } = recorder();
    const source = new ReplaySource(LOG);
    await source.start(CTX, sink);
    await vi.advanceTimersByTimeAsync(100);
    await source.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(seen.map((s) => s.what)).toEqual(['a', 'b']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ends an empty log straight away', async () => {
    const { seen, sink } = recorder();
    await new ReplaySource(logOf()).start(CTX, sink);
    await vi.advanceTimersByTimeAsync(0);
    expect(seen.map((s) => s.what)).toEqual(['<end>']);
  });

  it('rejects a speed that is not positive', () => {
    expect(() => new ReplaySource(LOG, { speed: 0 })).toThrow();
    expect(() => new ReplaySource(LOG, { speed: Number.NaN })).toThrow();
  });

  it('rewrites ids to the running meeting', async () => {
    const seen: TranscriptEvent[] = [];
    const sink: TranscriptSink = { emit: (e) => seen.push(e), status: () => {}, end: () => {}, fail: () => {} };
    await new ReplaySource(LOG, { speed: Infinity }).start(CTX, sink);
    await vi.advanceTimersByTimeAsync(0);
    expect(seen[0]).toMatchObject({ meetingId: 'M', turnId: 'M/t1' });
  });
});

describe('rebaseEvent', () => {
  it('rewrites every id-bearing field of every event type and leaves the input untouched', () => {
    const final: TranscriptEvent = {
      type: 'utterance.final', meetingId: 'replay', turnId: 't1',
      utterance: { id: 'u1', turnId: 't1', startMs: 0, endMs: 1, text: 'x' },
    };
    expect(rebaseEvent(final, 'M')).toEqual({
      type: 'utterance.final', meetingId: 'M', turnId: 'M/t1',
      utterance: { id: 'M/u1', turnId: 'M/t1', startMs: 0, endMs: 1, text: 'x' },
    });
    expect(final.turnId).toBe('t1');

    expect(
      rebaseEvent(
        {
          type: 'turn.started', meetingId: 'replay',
          turn: { id: 't1', meetingId: 'replay', speakerKey: 'ch1:0', sourceLang: 'zh-Hans', startMs: 0, endMs: null, displayLang: 'source' },
          speaker: { speakerKey: 'ch1:0', displayName: null, isSelf: false, ordinal: 1 },
        },
        'M',
      ),
    ).toMatchObject({ meetingId: 'M', turn: { id: 'M/t1', meetingId: 'M', speakerKey: 'ch1:0', sourceLang: 'zh-Hans' } });

    expect(rebaseEvent({ type: 'speaker.renamed', meetingId: 'replay', speakerKey: 'ch1:0', displayName: 'Sarah' }, 'M'))
      .toEqual({ type: 'speaker.renamed', meetingId: 'M', speakerKey: 'ch1:0', displayName: 'Sarah' });

    expect(
      rebaseEvent({ type: 'translation.requested', meetingId: 'replay', turnId: 't1', utteranceIds: ['u1', 'u2'], sourceLang: 'en', targetLang: 'zh-Hans' }, 'M'),
    ).toMatchObject({ meetingId: 'M', turnId: 'M/t1', utteranceIds: ['M/u1', 'M/u2'] });

    expect(
      rebaseEvent({ type: 'translation.delta', meetingId: 'replay', turnId: 't1', utteranceId: 'u1', lang: 'zh-Hans', delta: '你', done: false }, 'M'),
    ).toMatchObject({ meetingId: 'M', turnId: 'M/t1', utteranceId: 'M/u1', delta: '你' });

    expect(
      rebaseEvent(
        {
          type: 'keypoints.updated', meetingId: 'replay', lang: 'zh-Hans', updatedAt: 1,
          state: {
            speakers: { 'ch1:0': { points: [{ id: 'p1', text: 'a', sourceUtteranceIds: ['u1'] }] } },
            decisions: [{ id: 'd1', text: 'b', sourceUtteranceIds: ['u2'] }],
            actionItems: [{ id: 'a1', owner: 'ch1:0', text: 'c', due: null }],
          },
        },
        'M',
      ),
    ).toMatchObject({
      meetingId: 'M',
      state: {
        speakers: { 'ch1:0': { points: [{ id: 'p1', sourceUtteranceIds: ['M/u1'] }] } },
        decisions: [{ id: 'd1', sourceUtteranceIds: ['M/u2'] }],
        actionItems: [{ id: 'a1', owner: 'ch1:0' }],
      },
    });
  });
});

describe('parseReplayLog', () => {
  const line = (atMs: number, event: unknown): string => JSON.stringify({ atMs, event });

  it('reads the header, skips blanks, comments and session.state lines', () => {
    const log = parseReplayLog(
      [
        '{"replay":1,"title":"T","scenario":"room","sourceLang":"auto"}',
        '',
        '// a comment',
        line(0, { type: 'session.state', session: {} }),
        line(10, partial('t1', 'hi')),
      ].join('\r\n'),
    );
    expect(log.header).toEqual({ replay: 1, title: 'T', scenario: 'room', sourceLang: 'auto' });
    expect(log.records).toEqual([{ atMs: 10, event: partial('t1', 'hi') }]);
  });

  it('works without a header', () => {
    expect(parseReplayLog(line(0, partial('t1', 'hi'))).header).toEqual({ replay: 1 });
  });

  it.each([
    ['not json', 'not valid JSON'],
    ['[1,2]', '"atMs" must be'],
    [line(-1, partial('t', 'x')), '"atMs" must be'],
    [JSON.stringify({ atMs: '5', event: partial('t', 'x') }), '"atMs" must be'],
    [line(5, { type: 'utterance.rewritten' }), 'not a known contract event'],
    [line(5, null), 'not a known contract event'],
    ['{"replay":2}', 'unsupported replay version'],
    ['{"replay":1,"scenario":"underwater"}', 'unknown scenario'],
  ])('rejects %s', (text, message) => {
    expect(() => parseReplayLog(text)).toThrow(message);
  });

  it('reports the line number, and rejects time going backwards or a late header', () => {
    expect(() => parseReplayLog([line(10, partial('t', 'a')), line(9, partial('t', 'b'))].join('\n'))).toThrow(
      'line 2: "atMs" goes backwards',
    );
    expect(() => parseReplayLog([line(10, partial('t', 'a')), '{"replay":1}'].join('\n'))).toThrow('line 2: the header');
  });
});

describe.each(['english-3-speakers.jsonl', 'mixed-language.jsonl'])('sample log %s', (name) => {
  const log = parseReplayLog(readFileSync(join(import.meta.dirname, '../fixtures/replay', name), 'utf8'));
  const events = log.records.map((r) => r.event);

  it('follows the event contract rules', () => {
    const turns = new Map<string, { sourceLang: string; speakerKey: string }>();
    const finals = new Set<string>();
    for (const event of events) {
      if (event.type === 'turn.started') {
        expect(turns.has(event.turn.id), `turn ${event.turn.id} started twice`).toBe(false);
        expect(event.turn.speakerKey).toBe(event.speaker.speakerKey);
        expect(event.turn.sourceLang).not.toBe('');
        turns.set(event.turn.id, event.turn);
      } else if (event.type === 'utterance.partial') {
        expect(turns.has(event.turnId), 'partial before its turn.started').toBe(true);
      } else if (event.type === 'utterance.final') {
        expect(turns.has(event.turnId), 'final before its turn.started').toBe(true);
        expect(event.utterance.turnId).toBe(event.turnId);
        expect(finals.has(event.utterance.id), `utterance ${event.utterance.id} finalized twice`).toBe(false);
        expect(event.utterance.endMs).toBeGreaterThan(event.utterance.startMs);
        finals.add(event.utterance.id);
      }
    }
    expect(turns.size).toBeGreaterThan(0);
    expect(finals.size).toBeGreaterThan(0);
  });

  it('has a header describing the meeting', () => {
    expect(log.header.title).toBeTruthy();
    expect(log.header.scenario).toBe('online');
  });
});

describe('sample log contents', () => {
  const load = (name: string): ReplayLog =>
    parseReplayLog(readFileSync(join(import.meta.dirname, '../fixtures/replay', name), 'utf8'));

  it('english-3-speakers: about two minutes, three speakers, partials and finals, all English', () => {
    const log = load('english-3-speakers.jsonl');
    const events = log.records.map((r) => r.event);
    const started = events.filter((e) => e.type === 'turn.started');
    expect(new Set(started.map((e) => e.turn.speakerKey)).size).toBe(3);
    expect(started.some((e) => e.speaker.isSelf)).toBe(true);
    expect(new Set(started.map((e) => e.turn.sourceLang))).toEqual(new Set(['en']));
    expect(events.filter((e) => e.type === 'utterance.partial').length).toBeGreaterThan(40);
    expect(events.filter((e) => e.type === 'utterance.final').length).toBeGreaterThan(20);
    const durationMs = log.records.at(-1)!.atMs;
    expect(durationMs).toBeGreaterThan(90_000);
    expect(durationMs).toBeLessThan(150_000);
  });

  it('mixed-language: has a non-English turn, and a language change always starts a new turn', () => {
    const log = load('mixed-language.jsonl');
    expect(log.header.sourceLang).toBe('auto');
    const started = log.records.map((r) => r.event).filter((e) => e.type === 'turn.started');
    const langs = started.map((e) => e.turn.sourceLang);
    expect(langs).toContain('zh-Hans');
    expect(langs).toContain('en');
    // The same speaker appears with two languages, in separate turns.
    const bySpeaker = new Map<string, Set<string>>();
    for (const e of started) bySpeaker.set(e.turn.speakerKey, (bySpeaker.get(e.turn.speakerKey) ?? new Set()).add(e.turn.sourceLang));
    expect([...bySpeaker.values()].some((set) => set.size > 1)).toBe(true);
  });
});
