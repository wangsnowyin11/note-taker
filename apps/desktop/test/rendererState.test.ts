import { describe, expect, it } from 'vitest';
import {
  IDLE_SESSION,
  type AppEvent,
  type MeetingDetail,
  type SessionSnapshot,
  type Speaker,
  type Turn,
  type Utterance,
} from '@shared/index';
import { appReducer, INITIAL_APP_STATE, isSessionActive, type AppState } from '../src/renderer/src/state/app';
import {
  emptyTranscript,
  transcriptReducer,
  visibleTurns,
  type TranscriptState,
} from '../src/renderer/src/state/transcript';

const M = 'm1';
const ME: Speaker = { speakerKey: 'ch0:0', displayName: null, isSelf: true, ordinal: 0 };
const S1: Speaker = { speakerKey: 'ch1:0', displayName: null, isSelf: false, ordinal: 1 };

function turn(id: string, speaker: Speaker, startMs = 0, sourceLang = 'en'): Turn {
  return { id, meetingId: M, speakerKey: speaker.speakerKey, sourceLang, startMs, endMs: null, displayLang: 'source' };
}
function utt(id: string, turnId: string, text: string, startMs = 0): Utterance {
  return { id, turnId, startMs, endMs: startMs + 1000, text };
}
const started = (id: string, speaker: Speaker, startMs = 0): AppEvent => ({
  type: 'turn.started',
  meetingId: M,
  turn: turn(id, speaker, startMs),
  speaker,
});
const partial = (turnId: string, text: string): AppEvent => ({
  type: 'utterance.partial',
  meetingId: M,
  turnId,
  text,
  startMs: 0,
  endMs: 0,
});
const final = (turnId: string, id: string, text: string, startMs = 0): AppEvent => ({
  type: 'utterance.final',
  meetingId: M,
  turnId,
  utterance: utt(id, turnId, text, startMs),
});
const renamed = (speaker: Speaker, displayName: string | null, meetingId = M): AppEvent => ({
  type: 'speaker.renamed',
  meetingId,
  speakerKey: speaker.speakerKey,
  displayName,
});
const sessionState = (patch: Partial<SessionSnapshot>): AppEvent => ({
  type: 'session.state',
  session: { ...IDLE_SESSION, ...patch },
});

function play(events: AppEvent[], from: TranscriptState = emptyTranscript(M)): TranscriptState {
  return events.reduce((state, event) => transcriptReducer(state, { kind: 'event', event }), from);
}
function texts(state: TranscriptState): string[] {
  return state.turns.map((t) => [...t.utterances.map((u) => u.text), t.partial && `(${t.partial})`].filter(Boolean).join(' '));
}
function detail(turns: MeetingDetail['turns'], speakers: Speaker[] = [ME, S1]): MeetingDetail {
  return {
    meeting: {
      id: M,
      title: 'Test',
      scenario: 'online',
      startedAt: 1000,
      endedAt: null,
      sourceLang: 'en',
      preferredLang: 'zh-Hans',
      audioDir: null,
    },
    speakers,
    turns,
    translations: [],
  };
}

describe('transcriptReducer: partials', () => {
  it('replaces the in-progress line instead of appending', () => {
    const state = play([started('t1', S1), partial('t1', 'We need'), partial('t1', 'We need to move')]);
    expect(texts(state)).toEqual(['(We need to move)']);
  });

  it('clears the in-progress line on an empty partial, which hides a turn with no sentences', () => {
    const state = play([started('t1', S1), partial('t1', 'Um'), partial('t1', '')]);
    expect(state.turns).toHaveLength(1);
    expect(visibleTurns(state.turns)).toHaveLength(0);
  });

  it('hides a turn that has not produced any text yet', () => {
    const state = play([started('t1', S1)]);
    expect(visibleTurns(state.turns)).toEqual([]);
  });

  it('returns the same state object when a partial repeats', () => {
    const state = play([started('t1', S1), partial('t1', 'Hello')]);
    expect(play([partial('t1', 'Hello')], state)).toBe(state);
  });
});

describe('transcriptReducer: finals', () => {
  it('appends the sentence and clears the in-progress line', () => {
    const state = play([started('t1', S1), partial('t1', 'Hello ev'), final('t1', 'u1', 'Hello everyone.')]);
    expect(texts(state)).toEqual(['Hello everyone.']);
    expect(state.turns[0]!.partial).toBe('');
    expect(state.turns[0]!.turn.endMs).toBe(1000);
  });

  it('keeps earlier sentences as the same objects when a later one is appended', () => {
    const before = play([started('t1', S1), final('t1', 'u1', 'One.')]);
    const after = play([partial('t1', 'Tw'), final('t1', 'u2', 'Two.')], before);
    expect(texts(after)).toEqual(['One. Two.']);
    expect(after.turns[0]!.utterances[0]).toBe(before.turns[0]!.utterances[0]);
  });

  it('lets a new in-progress line follow a final in the same turn', () => {
    const state = play([started('t1', S1), final('t1', 'u1', 'One.'), partial('t1', 'And')]);
    expect(texts(state)).toEqual(['One. (And)']);
  });
});

describe('transcriptReducer: concurrent turns', () => {
  it('keeps one in-progress line per turn and does not touch the other turn', () => {
    const base = play([started('t1', S1), started('t2', ME), partial('t1', 'I like that, but')]);
    const next = play([partial('t2', 'Sorry, one')], base);
    expect(texts(next)).toEqual(['(I like that, but)', '(Sorry, one)']);
    expect(next.turns[0]).toBe(base.turns[0]); // unchanged row keeps its identity

    const done = play([final('t2', 'u2', 'Sorry, one thing.'), final('t1', 'u1', 'I like that, but')], next);
    expect(texts(done)).toEqual(['I like that, but', 'Sorry, one thing.']);
  });
});

describe('transcriptReducer: idempotent re-delivery', () => {
  it('ignores a repeated turn.started and a repeated final', () => {
    const once = play([started('t1', S1), final('t1', 'u1', 'One.')]);
    const twice = play([started('t1', S1), final('t1', 'u1', 'One.')], once);
    expect(twice).toBe(once);
  });

  it('does not clear a newer in-progress line when an old final is delivered again', () => {
    const state = play([started('t1', S1), final('t1', 'u1', 'One.'), partial('t1', 'Two is'), final('t1', 'u1', 'One.')]);
    expect(texts(state)).toEqual(['One. (Two is)']);
  });

  it('ignores events of another meeting', () => {
    const state = play([started('t1', S1)]);
    const other: AppEvent = { ...final('t1', 'u9', 'Elsewhere.'), meetingId: 'other' } as AppEvent;
    expect(play([other, renamed(S1, 'Sarah', 'other')], state)).toBe(state);
  });
});

describe('transcriptReducer: rename', () => {
  it('renames a speaker for every turn and resets with null', () => {
    const state = play([started('t1', S1), started('t2', ME), started('t3', S1), renamed(S1, 'Sarah')]);
    expect(state.speakers[S1.speakerKey]!.displayName).toBe('Sarah');
    expect(state.turns.filter((t) => t.turn.speakerKey === S1.speakerKey)).toHaveLength(2);
    expect(play([renamed(S1, null)], state).speakers[S1.speakerKey]!.displayName).toBeNull();
  });

  it('keeps a rename when the same speaker starts another turn', () => {
    const state = play([started('t1', S1), renamed(S1, 'Sarah'), started('t2', S1)]);
    expect(state.speakers[S1.speakerKey]!.displayName).toBe('Sarah');
  });

  it('does not change any turn when a speaker is renamed', () => {
    const before = play([started('t1', S1), final('t1', 'u1', 'One.')]);
    const after = play([renamed(S1, 'Sarah')], before);
    expect(after.turns).toBe(before.turns);
  });
});

describe('transcriptReducer: hydration', () => {
  const saved = detail([
    { ...turn('t1', S1, 0), endMs: 1000, utterances: [utt('u1', 't1', 'One.')] },
    { ...turn('t2', ME, 2000), utterances: [] },
  ]);

  it('loads a saved meeting', () => {
    const state = transcriptReducer(emptyTranscript(M), { kind: 'hydrate', detail: saved });
    expect(texts(state)).toEqual(['One.', '']);
    expect(state.meeting?.title).toBe('Test');
    expect(Object.keys(state.speakers)).toEqual([ME.speakerKey, S1.speakerKey]);
  });

  it('is ignored for a different meeting', () => {
    const state = emptyTranscript('other');
    expect(transcriptReducer(state, { kind: 'hydrate', detail: saved })).toBe(state);
  });

  it('continues with live events after hydration', () => {
    const hydrated = transcriptReducer(emptyTranscript(M), { kind: 'hydrate', detail: saved });
    const state = play(
      [
        final('t1', 'u1', 'One.'), // re-delivered
        partial('t2', 'Does that'),
        final('t2', 'u2', 'Does that block us?', 2000),
        started('t3', S1, 5000),
        partial('t3', 'Only'),
      ],
      hydrated,
    );
    expect(texts(state)).toEqual(['One.', 'Does that block us?', '(Only)']);
  });

  it('merges with events that arrived before the snapshot, without duplicates or reordering', () => {
    // After a reload: t3 started and u1 was re-sent before `meetings.get` answered.
    const early = play([started('t3', S1, 5000), partial('t3', 'Only'), final('t2', 'u2', 'Does that block us?', 2000)]);
    const state = transcriptReducer(early, {
      kind: 'hydrate',
      detail: detail([
        { ...turn('t1', S1, 0), utterances: [utt('u1', 't1', 'One.')] },
        { ...turn('t2', ME, 2000), utterances: [] },
        { ...turn('t3', S1, 5000), utterances: [] },
      ]),
    });
    // The final for t2 was held until its turn became known.
    expect(texts(state)).toEqual(['One.', 'Does that block us?', '(Only)']);
    expect(state.pending).toEqual({});
    // Hydrating twice changes nothing visible.
    const again = transcriptReducer(state, { kind: 'hydrate', detail: saved });
    expect(texts(again)).toEqual(texts(state));
  });

  it('keeps the row object of a turn the snapshot adds nothing to', () => {
    const live = play([started('t1', S1), final('t1', 'u1', 'One.'), partial('t1', 'Two')]);
    const state = transcriptReducer(live, { kind: 'hydrate', detail: saved });
    expect(state.turns[0]).toBe(live.turns[0]);
  });

  it('takes speaker names from the store, which knows about renames', () => {
    const live = play([started('t1', S1)]);
    const state = transcriptReducer(live, {
      kind: 'hydrate',
      detail: detail(saved.turns, [ME, { ...S1, displayName: 'Sarah' }]),
    });
    expect(state.speakers[S1.speakerKey]!.displayName).toBe('Sarah');
  });

  it('holds text for an unknown turn until turn.started arrives', () => {
    const state = play([partial('t9', 'Hel'), final('t9', 'u9', 'Hello.'), final('t9', 'u9', 'Hello.'), partial('t9', 'And')]);
    expect(state.turns).toEqual([]);
    expect(texts(play([started('t9', S1)], state))).toEqual(['Hello. (And)']);
  });
});

describe('appReducer', () => {
  const run = (events: AppEvent[], from: AppState = INITIAL_APP_STATE): AppState =>
    events.reduce((state, event) => appReducer(state, { kind: 'event', event }), from);

  it('starts a fresh transcript when a session names a new meeting', () => {
    const state = run([
      sessionState({ status: 'listening', mode: 'replay', meetingId: M }),
      started('t1', S1),
      final('t1', 'u1', 'One.'),
    ]);
    expect(state.live.turns).toHaveLength(1);
    const next = run([sessionState({ status: 'starting', mode: 'live', meetingId: 'm2' })], state);
    expect(next.live.turns).toEqual([]);
    expect(next.live.meetingId).toBe('m2');
  });

  it('keeps the transcript readable after the session ends and drops in-progress lines', () => {
    const state = run([
      sessionState({ status: 'listening', mode: 'replay', meetingId: M }),
      started('t1', S1),
      final('t1', 'u1', 'One.'),
      partial('t1', 'Tw'),
      sessionState({ status: 'stopping', mode: 'replay', meetingId: M }),
      final('t1', 'u2', 'Two.'), // flushed while stopping
      started('t2', ME),
      partial('t2', 'Never finished'),
      sessionState({}),
    ]);
    expect(state.session.status).toBe('idle');
    expect(visibleTurns(state.live.turns).map((t) => t.utterances.map((u) => u.text).join(' '))).toEqual(['One. Two.']);
    expect(state.live.turns.every((t) => t.partial === '')).toBe(true);
  });

  it('keeps the last transcript when a start fails without a meeting', () => {
    const state = run([
      sessionState({ status: 'listening', mode: 'replay', meetingId: M }),
      started('t1', S1),
      final('t1', 'u1', 'One.'),
      sessionState({}),
      sessionState({ status: 'error', mode: 'live', error: { code: 'pipeline-unavailable', message: 'x' } }),
    ]);
    expect(state.session.error?.code).toBe('pipeline-unavailable');
    expect(state.live.turns).toHaveLength(1);
  });

  it('ignores transcript events until the session is known', () => {
    expect(run([started('t1', S1)])).toBe(INITIAL_APP_STATE);
  });

  it('hydrates the live meeting and then applies live events', () => {
    const synced = run([sessionState({ status: 'listening', mode: 'live', meetingId: M })]);
    const hydrated = appReducer(synced, {
      kind: 'hydrate',
      detail: detail([{ ...turn('t1', S1), utterances: [utt('u1', 't1', 'One.')] }]),
    });
    const state = run([partial('t1', 'Two'), final('t1', 'u2', 'Two.')], hydrated);
    expect(state.live.turns[0]!.utterances.map((u) => u.text)).toEqual(['One.', 'Two.']);
  });

  it('reports which statuses occupy the session', () => {
    const active = (status: SessionSnapshot['status']): boolean => isSessionActive({ ...IDLE_SESSION, status });
    expect(['starting', 'listening', 'reconnecting', 'stopping'].every((s) => active(s as SessionSnapshot['status']))).toBe(true);
    expect(active('idle') || active('error')).toBe(false);
  });
});

describe('meeting.renamed', () => {
  const detail: MeetingDetail = {
    meeting: { id: M, title: 'Meeting 2026-11-29 10:00', scenario: 'online', startedAt: 1, endedAt: null, sourceLang: 'en', preferredLang: 'zh-Hans', audioDir: null },
    speakers: [S1],
    turns: [],
    translations: [],
  };
  const titled = (title: string, meetingId = M): AppEvent => ({ type: 'meeting.renamed', meetingId, title });

  it('changes the title of the hydrated meeting and nothing else, idempotently', () => {
    const before = play([started('t1', S1), final('t1', 'u1', 'Hello.')], transcriptReducer(emptyTranscript(M), { kind: 'hydrate', detail }));
    const after = play([titled('Design review')], before);
    expect(after.meeting?.title).toBe('Design review');
    expect(after.turns).toBe(before.turns);
    expect(after.speakers).toBe(before.speakers);
    expect(play([titled('Design review')], after)).toBe(after);
  });

  it('ignores a rename of another meeting, and one that arrives before hydration', () => {
    const hydrated = transcriptReducer(emptyTranscript(M), { kind: 'hydrate', detail });
    expect(play([titled('Other', 'm2')], hydrated)).toBe(hydrated);
    const empty = emptyTranscript(M);
    expect(play([titled('Early')], empty)).toBe(empty);
  });

  it('reaches the live transcript through the app reducer, during a session and after it ended', () => {
    let state: AppState = appReducer(INITIAL_APP_STATE, { kind: 'event', event: sessionState({ status: 'listening', mode: 'live', meetingId: M }) });
    state = appReducer(state, { kind: 'hydrate', detail });
    state = appReducer(state, { kind: 'event', event: titled('During') });
    expect(state.live.meeting?.title).toBe('During');
    state = appReducer(state, { kind: 'event', event: sessionState({ status: 'idle' }) });
    state = appReducer(state, { kind: 'event', event: titled('After') });
    expect(state.live.meeting?.title).toBe('After');
  });
});
