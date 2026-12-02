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
import { langBadge } from '../src/renderer/src/lib/langs';
import { translatableTurns, turnDisplay } from '../src/renderer/src/lib/turnDisplay';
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

/* ------------------------------------------------------------ translation (M2-F) */

const ZH = 'zh-Hans';
const requested = (turnId: string, utteranceIds: string[], targetLang = ZH): AppEvent => ({
  type: 'translation.requested',
  meetingId: M,
  turnId,
  utteranceIds,
  sourceLang: 'en',
  targetLang,
});
const delta = (turnId: string, utteranceId: string, text: string, offset: number, lang = ZH): AppEvent => ({
  type: 'translation.delta',
  meetingId: M,
  turnId,
  utteranceId,
  lang,
  delta: text,
  done: false,
  offset,
});
const complete = (turnId: string, utteranceId: string, text: string, lang = ZH): AppEvent => ({
  type: 'translation.delta',
  meetingId: M,
  turnId,
  utteranceId,
  lang,
  delta: '',
  done: true,
  offset: text.length,
  text,
});
const failed = (turnId: string, utteranceIds: string[], code: 'overloaded' | 'aborted' | 'not-logged-in' = 'overloaded'): AppEvent => ({
  type: 'translation.failed',
  meetingId: M,
  turnId,
  utteranceIds,
  lang: ZH,
  error: { code, message: `message for ${code}` },
});
const shown = (turnIds: string[], displayLang: 'source' | 'preferred'): AppEvent => ({ type: 'turn.displayLang', meetingId: M, turnIds, displayLang });

/** One English turn with two sentences, and one Chinese turn. */
const BASE: AppEvent[] = [
  started('t1', S1),
  final('t1', 'u1', 'We need to move the launch.'),
  final('t1', 'u2', 'The contract is not signed.', 1000),
  { type: 'turn.started', meetingId: M, turn: turn('t2', ME, 3000, 'zh-Hans'), speaker: ME },
  final('t2', 'u3', '我同意。', 3000),
];
const viewOf = (state: TranscriptState, id: string) => state.turns.find((v) => v.turn.id === id)!;
const shownTexts = (state: TranscriptState, id: string, preferred = ZH) => turnDisplay(viewOf(state, id), preferred).sentences.map((s) => [s.text, s.state]);

describe('translation in the transcript reducer', () => {
  it('a turn shows its source until its view is switched; the switch alone changes no text', () => {
    let state = play(BASE);
    expect(turnDisplay(viewOf(state, 't1'), ZH)).toMatchObject({ canTranslate: true, showing: 'source', busy: false, missing: [], error: null });
    state = play([shown(['t1'], 'preferred')], state);
    const display = turnDisplay(viewOf(state, 't1'), ZH);
    expect(display.showing).toBe('preferred');
    // Nothing translated yet: the original stays readable, marked as waiting.
    expect(display.sentences.map((s) => [s.text, s.state, s.lang])).toEqual([
      ['We need to move the launch.', 'waiting', 'en'],
      ['The contract is not signed.', 'waiting', 'en'],
    ]);
    expect(display.missing).toEqual(['u1', 'u2']);
    expect(display.busy).toBe(true);
  });

  it('streams a translation in place, sentence by sentence, never showing a sentence in both languages', () => {
    let state = play([...BASE, shown(['t1'], 'preferred'), requested('t1', ['u1', 'u2'])]);
    expect(turnDisplay(viewOf(state, 't1'), ZH)).toMatchObject({ busy: true, missing: [] });

    state = play([delta('t1', 'u1', '我们需要', 0)], state);
    expect(shownTexts(state, 't1')).toEqual([['我们需要', 'streaming'], ['The contract is not signed.', 'waiting']]);

    state = play([delta('t1', 'u1', '推迟上线。', 4), complete('t1', 'u1', '我们需要推迟上线。'), delta('t1', 'u2', '合同', 0)], state);
    expect(shownTexts(state, 't1')).toEqual([['我们需要推迟上线。', 'translated'], ['合同', 'streaming']]);
    expect(turnDisplay(viewOf(state, 't1'), ZH).sentences.map((s) => s.lang)).toEqual([ZH, ZH]);

    state = play([complete('t1', 'u2', '合同还没签。')], state);
    expect(turnDisplay(viewOf(state, 't1'), ZH)).toMatchObject({ busy: false, missing: [], error: null });
    expect(shownTexts(state, 't1')).toEqual([['我们需要推迟上线。', 'translated'], ['合同还没签。', 'translated']]);

    // Switching back shows the source again; the translation is kept for the next click.
    state = play([shown(['t1'], 'source')], state);
    expect(shownTexts(state, 't1')).toEqual([['We need to move the launch.', 'source'], ['The contract is not signed.', 'source']]);
    state = play([shown(['t1'], 'preferred')], state);
    expect(turnDisplay(viewOf(state, 't1'), ZH)).toMatchObject({ busy: false, missing: [] });
    expect(shownTexts(state, 't1')[0]).toEqual(['我们需要推迟上线。', 'translated']);
  });

  it('applies every translation event idempotently', () => {
    const events = [...BASE, shown(['t1'], 'preferred'), requested('t1', ['u1', 'u2']), delta('t1', 'u1', '我们', 0), delta('t1', 'u1', '需要', 2), complete('t1', 'u1', '我们需要推迟上线。'), delta('t1', 'u2', '合同', 0)];
    const once = play(events);
    const twice = play(events, once);
    expect(twice).toBe(once);
    // Each event twice in a row.
    expect(play(events.flatMap((e) => [e, e]))).toEqual(once);
    // A repeated delta does not double the text, and a late delta cannot change a complete sentence.
    expect(shownTexts(play([delta('t1', 'u1', '我们', 0), delta('t1', 'u1', '改了', 0)], once), 't1')[0]).toEqual(['我们需要推迟上线。', 'translated']);
  });

  it('a window that missed deltas waits for the complete text instead of showing a broken sentence', () => {
    let state = play([...BASE, shown(['t1'], 'preferred'), requested('t1', ['u1'])]);
    state = play([delta('t1', 'u1', '推迟上线。', 4)], state); // the first four characters were never seen
    expect(shownTexts(state, 't1')[0]).toEqual(['We need to move the launch.', 'waiting']);
    state = play([complete('t1', 'u1', '我们需要推迟上线。')], state);
    expect(shownTexts(state, 't1')[0]).toEqual(['我们需要推迟上线。', 'translated']);
  });

  it('a sentence that is asked for again restarts from the given offset', () => {
    let state = play([...BASE, shown(['t1'], 'preferred'), requested('t1', ['u1']), delta('t1', 'u1', '错的开头', 0)]);
    state = play([delta('t1', 'u1', '我们', 0)], state);
    expect(shownTexts(state, 't1')[0]).toEqual(['我们', 'streaming']);
  });

  it('a failure drops half-arrived text, keeps complete sentences, and shows the error until the next request', () => {
    let state = play([...BASE, shown(['t1'], 'preferred'), requested('t1', ['u1', 'u2']), complete('t1', 'u1', '我们需要推迟上线。'), delta('t1', 'u2', '合', 0)]);
    state = play([failed('t1', ['u2'])], state);
    const display = turnDisplay(viewOf(state, 't1'), ZH);
    // The failed sentence is finished source text again (not "on its way"), with the reason.
    expect(display.sentences.map((s) => [s.text, s.state])).toEqual([['我们需要推迟上线。', 'translated'], ['The contract is not signed.', 'failed']]);
    expect(display).toMatchObject({ busy: false, missing: [], reads: 'preferred', error: { code: 'overloaded', message: 'message for overloaded' } });
    expect(play([failed('t1', ['u2'])], state)).toBe(state);

    // Retry: the error goes away as soon as the sentences are requested again.
    state = play([requested('t1', ['u2'])], state);
    expect(turnDisplay(viewOf(state, 't1'), ZH)).toMatchObject({ busy: true, missing: [], error: null });
    state = play([complete('t1', 'u2', '合同还没签。')], state);
    expect(turnDisplay(viewOf(state, 't1'), ZH)).toMatchObject({ busy: false, error: null });
  });

  it('a cancellation is not an error', () => {
    let state = play([...BASE, shown(['t1'], 'preferred'), requested('t1', ['u1', 'u2']), delta('t1', 'u1', '我', 0)]);
    state = play([shown(['t1'], 'source'), failed('t1', ['u1', 'u2'], 'aborted')], state);
    expect(turnDisplay(viewOf(state, 't1'), ZH)).toMatchObject({ showing: 'source', busy: false, error: null });
    state = play([shown(['t1'], 'preferred')], state);
    expect(turnDisplay(viewOf(state, 't1'), ZH)).toMatchObject({ missing: ['u1', 'u2'], error: null });
  });

  it('following: a new final sentence in a translated turn waits in the original, the in-progress line stays untouched', () => {
    let state = play([...BASE, shown(['t1'], 'preferred'), requested('t1', ['u1', 'u2']), complete('t1', 'u1', '一。'), complete('t1', 'u2', '二。')]);
    state = play([partial('t1', 'And one more'), final('t1', 'u9', 'And one more thing.', 2000), partial('t1', 'Then')], state);
    expect(shownTexts(state, 't1')).toEqual([['一。', 'translated'], ['二。', 'translated'], ['And one more thing.', 'waiting']]);
    expect(viewOf(state, 't1').partial).toBe('Then');
    state = play([requested('t1', ['u9']), complete('t1', 'u9', '还有一件事。')], state);
    expect(shownTexts(state, 't1').at(-1)).toEqual(['还有一件事。', 'translated']);
    expect(viewOf(state, 't1').partial).toBe('Then');
  });

  it('never offers translation for a turn already in the preferred language, whatever the language is', () => {
    const state = play([...BASE, shown(['t2'], 'preferred')]);
    expect(turnDisplay(viewOf(state, 't2'), ZH)).toMatchObject({ canTranslate: false, showing: 'source' });
    expect(turnDisplay(viewOf(state, 't2'), 'ZH-hans').canTranslate).toBe(false);
    // With another preferred language the roles swap: the Chinese turn can be translated, the English one cannot.
    expect(turnDisplay(viewOf(state, 't2'), 'en')).toMatchObject({ canTranslate: true, showing: 'preferred' });
    expect(turnDisplay(viewOf(state, 't1'), 'en').canTranslate).toBe(false);
    expect(translatableTurns(state.turns, ZH).map((v) => v.turn.id)).toEqual(['t1']);
    expect(translatableTurns(state.turns, 'ja').map((v) => v.turn.id)).toEqual(['t1', 't2']);
  });

  it('a turn the provider tags with another spelling of my language has no translate button, even if it was left in translated view (M3-D-01)', () => {
    const tagged = (lang: string) =>
      play([
        { type: 'turn.started', meetingId: M, turn: turn('t9', ME, 0, lang), speaker: ME },
        final('t9', 'u9', '我们下周再讨论预算。'),
        shown(['t9'], 'preferred'),
        complete('t9', 'u9', '我们下周再讨论预算。'),
      ]);
    for (const lang of ['zh', 'ZH', 'cmn', 'zh-CN', 'zh-Hans-CN']) {
      const state = tagged(lang);
      expect(turnDisplay(viewOf(state, 't9'), ZH)).toMatchObject({ canTranslate: false, showing: 'source', missing: [] });
      expect(translatableTurns(state.turns, ZH)).toEqual([]);
    }
    expect(turnDisplay(viewOf(tagged('zh-TW'), 't9'), ZH).canTranslate).toBe(true);
    expect(turnDisplay(viewOf(tagged('en-US'), 't9'), 'en').canTranslate).toBe(false);
  });

  it('keeps translations per language: changing "my language" shows what exists for the new one', () => {
    let state = play([...BASE, shown(['t1'], 'preferred'), complete('t1', 'u1', '一。'), complete('t1', 'u1', 'いち。', 'ja')]);
    expect(shownTexts(state, 't1', ZH)[0]).toEqual(['一。', 'translated']);
    expect(shownTexts(state, 't1', 'ja')[0]).toEqual(['いち。', 'translated']);
    expect(turnDisplay(viewOf(state, 't1'), 'ja').missing).toEqual(['u2']);
    // Events for one language never touch another.
    state = play([failed('t1', ['u1', 'u2'])], state);
    expect(shownTexts(state, 't1', 'ja')[0]).toEqual(['いち。', 'translated']);
  });

  it('only the turn that changed gets a new object; other rows do not re-render', () => {
    const before = play(BASE);
    const after = play([shown(['t1'], 'preferred'), requested('t1', ['u1']), delta('t1', 'u1', '我', 0)], before);
    expect(viewOf(after, 't2')).toBe(viewOf(before, 't2'));
    expect(viewOf(after, 't1')).not.toBe(viewOf(before, 't1'));
    expect(play([shown(['t1'], 'preferred')], after)).toBe(after);
  });

  it('ignores translation events of another meeting or an unknown turn', () => {
    const state = play(BASE);
    expect(play([{ ...requested('t1', ['u1']), meetingId: 'other' } as AppEvent, delta('nope', 'u1', 'x', 0), shown(['nope'], 'preferred')], state)).toBe(state);
  });

  it('hydration brings stored translations and each turn\'s view, and merges with what is streaming', () => {
    const detail: MeetingDetail = {
      meeting: { id: M, title: 'T', scenario: 'online', startedAt: 0, endedAt: 10, sourceLang: 'en', preferredLang: ZH, audioDir: null },
      speakers: [S1, ME],
      turns: [
        { ...turn('t1', S1), displayLang: 'preferred', utterances: [utt('u1', 't1', 'We need to move the launch.'), utt('u2', 't1', 'The contract is not signed.', 1000)] },
        { ...turn('t2', ME, 3000, 'zh-Hans'), utterances: [utt('u3', 't2', '我同意。', 3000)] },
      ],
      translations: [
        { utteranceId: 'u1', lang: ZH, text: '我们需要推迟上线。' },
        { utteranceId: 'u1', lang: 'ja', text: 'ローンチを延期する必要があります。' },
      ],
    };
    // A saved transcript: straight from the store.
    const saved = transcriptReducer(emptyTranscript(M), { kind: 'hydrate', detail });
    expect(turnDisplay(viewOf(saved, 't1'), ZH)).toMatchObject({ showing: 'preferred', missing: ['u2'] });
    expect(shownTexts(saved, 't1')).toEqual([['我们需要推迟上线。', 'translated'], ['The contract is not signed.', 'waiting']]);
    expect(shownTexts(saved, 't1', 'ja')[0]).toEqual(['ローンチを延期する必要があります。', 'translated']);
    expect(transcriptReducer(saved, { kind: 'hydrate', detail })).toEqual(saved);
    // Unchanged turns keep their identity through a second hydration.
    expect(viewOf(transcriptReducer(saved, { kind: 'hydrate', detail }), 't2')).toBe(viewOf(saved, 't2'));

    // A live window: text that is streaming survives, stored text fills in, the window's newer view wins.
    const live = play([...BASE, shown(['t1'], 'preferred'), requested('t1', ['u1', 'u2']), delta('t1', 'u2', '合同', 0), shown(['t1'], 'source')]);
    const merged = transcriptReducer(live, { kind: 'hydrate', detail });
    expect(viewOf(merged, 't1').turn.displayLang).toBe('source');
    const tr = viewOf(merged, 't1').translations![ZH.toLowerCase()]!;
    expect(tr.sentences).toEqual({ u1: { text: '我们需要推迟上线。', done: true }, u2: { text: '合同', done: false } });
    expect(tr.pending).toEqual(['u2']);
  });

  it('tracks "Translate all" progress for the meeting', () => {
    const progress = (state: 'running' | 'done', done: number): AppEvent => ({ type: 'translation.progress', meetingId: M, lang: ZH, state, done, total: 3, failed: 0 });
    let state = play([...BASE, progress('running', 0)]);
    expect(state.translateAll).toEqual({ lang: ZH, state: 'running', done: 0, total: 3, failed: 0, error: null });
    expect(play([progress('running', 0)], state)).toBe(state);
    state = play([progress('running', 2), shown(['t1'], 'preferred'), progress('done', 3)], state);
    expect(state.translateAll).toMatchObject({ state: 'done', done: 3 });
    expect(play([{ ...progress('running', 1), meetingId: 'other' } as AppEvent], state)).toBe(state);
  });

  it('reaches the live transcript through the app reducer', () => {
    let state: AppState = appReducer(INITIAL_APP_STATE, { kind: 'event', event: sessionState({ status: 'listening', mode: 'live', meetingId: M }) });
    for (const event of [...BASE, shown(['t1'], 'preferred'), complete('t1', 'u1', '一。')]) state = appReducer(state, { kind: 'event', event });
    expect(shownTexts(state.live, 't1')[0]).toEqual(['一。', 'translated']);
  });
});

describe('langBadge', () => {
  it('labels the button with the language it switches to, from data and never from a special case', () => {
    expect(langBadge('zh-Hans')).toBe('中');
    expect(langBadge('zh-Hant')).toBe('中');
    expect(langBadge('ja')).toBe('日');
    expect(langBadge('ko')).toBe('한');
    expect(langBadge('en')).toBe('EN');
    expect(langBadge('es')).toBe('ES');
    expect(langBadge('pt-BR')).toBe('PT');
    expect(langBadge('yue')).toBe('粵');
  });
});

/* ------------------------------------------------ M2 test defects D-03 and D-06 */

describe('a turn kept in translation while it is spoken (M2-D-03)', () => {
  /** The display state of every sentence of t1, after each event: a log of states over time. */
  function stateLog(events: AppEvent[]): { after: string; states: Record<string, string> }[] {
    let state = play([started('t1', S1), final('t1', 'u1', 'First sentence.'), shown(['t1'], 'preferred'), requested('t1', ['u1']), complete('t1', 'u1', '第一句。')]);
    return events.map((event) => {
      state = play([event], state);
      const label = event.type === 'translation.delta' ? `${event.type}${event.done ? ':done' : ''}` : event.type;
      return { after: label, states: Object.fromEntries(turnDisplay(viewOf(state, 't1'), ZH).sentences.map((s) => [s.id, s.state])) };
    });
  }

  it('a new sentence is never finished source text before it is translated: grey until its translation arrives', () => {
    const log = stateLog([
      partial('t1', 'Second sentence is'),
      final('t1', 'u2', 'Second sentence is here.', 1000),
      partial('t1', 'And a'),
      requested('t1', ['u2']),
      delta('t1', 'u2', '第二', 0),
      delta('t1', 'u2', '句在这里。', 2),
      complete('t1', 'u2', '第二句在这里。'),
      final('t1', 'u3', 'And a third.', 2000),
      requested('t1', ['u3']),
      complete('t1', 'u3', '还有第三句。'),
    ]);
    expect(log.map((entry) => [entry.after, entry.states.u2 ?? '-', entry.states.u3 ?? '-'])).toEqual([
      ['utterance.partial', '-', '-'],
      ['utterance.final', 'waiting', '-'], // from its first frame: in-progress style, not finished source text
      ['utterance.partial', 'waiting', '-'],
      ['translation.requested', 'waiting', '-'],
      ['translation.delta', 'streaming', '-'],
      ['translation.delta', 'streaming', '-'],
      ['translation.delta:done', 'translated', '-'],
      ['utterance.final', 'translated', 'waiting'],
      ['translation.requested', 'translated', 'waiting'],
      ['translation.delta:done', 'translated', 'translated'],
    ]);
    // Over the whole log no sentence was ever shown as finished source text, and none went back a step.
    const order = ['waiting', 'streaming', 'translated'];
    for (const id of ['u1', 'u2', 'u3']) {
      const seen = log.map((entry) => entry.states[id]).filter((s): s is string => s !== undefined);
      expect(seen).not.toContain('source');
      expect(seen).not.toContain('failed');
      expect(seen.map((s) => order.indexOf(s))).toEqual([...seen.map((s) => order.indexOf(s))].sort((a, b) => a - b));
    }
  });

  it('if translating the new sentence fails, it becomes finished source text with the reason; the next sentence is on its way again', () => {
    const log = stateLog([
      final('t1', 'u2', 'Second sentence is here.', 1000),
      requested('t1', ['u2']),
      delta('t1', 'u2', '第', 0),
      failed('t1', ['u2']),
      final('t1', 'u3', 'And a third.', 2000),
      requested('t1', ['u2', 'u3']), // the turn's runner asks for everything that is missing
      complete('t1', 'u2', '第二句在这里。'),
      complete('t1', 'u3', '还有第三句。'),
    ]);
    expect(log.map((entry) => [entry.states.u2 ?? '-', entry.states.u3 ?? '-'])).toEqual([
      ['waiting', '-'],
      ['waiting', '-'],
      ['streaming', '-'],
      ['failed', '-'],
      ['failed', 'waiting'],
      ['waiting', 'waiting'],
      ['translated', 'waiting'],
      ['translated', 'translated'],
    ]);
  });

  it('a sentence that failed in an earlier request stays failed while a later one streams, and the reason stays with it', () => {
    let state = play([...BASE, shown(['t1'], 'preferred'), requested('t1', ['u1', 'u2']), failed('t1', ['u1', 'u2']), requested('t1', ['u2'])]);
    let display = turnDisplay(viewOf(state, 't1'), ZH);
    expect(display.sentences.map((s) => s.state)).toEqual(['failed', 'waiting']);
    expect(display.error?.code).toBe('overloaded');
    state = play([complete('t1', 'u2', '合同还没签。'), requested('t1', ['u1'])], state);
    display = turnDisplay(viewOf(state, 't1'), ZH);
    expect(display.sentences.map((s) => s.state)).toEqual(['waiting', 'translated']);
    expect(display.error).toBeNull();
  });
});

describe('what the translate button says after a failure (M2-D-06)', () => {
  it('a turn in which nothing could be translated reads as the original; with one translated sentence it reads as translated', () => {
    let state = play([...BASE, shown(['t1'], 'preferred')]);
    expect(turnDisplay(viewOf(state, 't1'), ZH)).toMatchObject({ showing: 'preferred', reads: 'preferred', busy: true });
    state = play([requested('t1', ['u1', 'u2']), failed('t1', ['u1', 'u2'], 'not-logged-in')], state);
    expect(turnDisplay(viewOf(state, 't1'), ZH)).toMatchObject({ showing: 'preferred', reads: 'source', busy: false, missing: [], error: { code: 'not-logged-in' } });
    // Asked again: on its way, so it reads as translated view once more.
    state = play([requested('t1', ['u1', 'u2'])], state);
    expect(turnDisplay(viewOf(state, 't1'), ZH)).toMatchObject({ reads: 'preferred', busy: true, error: null });
    state = play([complete('t1', 'u1', '一。'), failed('t1', ['u2'])], state);
    expect(turnDisplay(viewOf(state, 't1'), ZH)).toMatchObject({ reads: 'preferred', busy: false, error: { code: 'overloaded' } });
    expect(turnDisplay(viewOf(state, 't1'), ZH).sentences.map((s) => s.state)).toEqual(['translated', 'failed']);
  });

  it('a turn in source view always reads as the original, and a followed turn without a finished sentence as translated', () => {
    const state = play([...BASE, started('t9', S1, 9000), partial('t9', 'Just starting'), shown(['t9'], 'preferred')]);
    expect(turnDisplay(viewOf(state, 't1'), ZH).reads).toBe('source');
    expect(turnDisplay(viewOf(state, 't9'), ZH)).toMatchObject({ showing: 'preferred', reads: 'preferred', busy: false, sentences: [] });
  });
});

/* ------------------------------------------------------- M4 "this is me" */

describe('speaker.selfChanged', () => {
  const S2: Speaker = { speakerKey: 'ch1:1', displayName: null, isSelf: false, ordinal: 2 };
  const selfChanged = (speakerKey: string | null, meetingId = M): AppEvent => ({ type: 'speaker.selfChanged', meetingId, speakerKey });
  const two = (): TranscriptState => play([started('t1', S1, 0), started('t2', S2, 1000)]);
  const selves = (state: TranscriptState): string[] => Object.values(state.speakers).filter((s) => s.isSelf).map((s) => s.speakerKey);

  it('marks one speaker as me and moves the mark; only one speaker ever is', () => {
    let state = play([selfChanged(S1.speakerKey)], two());
    expect(selves(state)).toEqual([S1.speakerKey]);
    state = play([selfChanged(S2.speakerKey)], state);
    expect(selves(state)).toEqual([S2.speakerKey]);
    state = play([selfChanged(null)], state);
    expect(selves(state)).toEqual([]);
  });

  it('keeps the mark when the speaker talks again, and ignores a repeat or another meeting', () => {
    const marked = play([selfChanged(S2.speakerKey)], two());
    // The pipeline still describes the speaker as "not me" in later turns; what the window knows wins.
    const later = play([started('t3', S2, 2000)], marked);
    expect(selves(later)).toEqual([S2.speakerKey]);
    expect(play([selfChanged(S2.speakerKey)], marked)).toBe(marked);
    expect(play([selfChanged(S1.speakerKey, 'other')], marked)).toBe(marked);
    // Untouched speakers keep their identity, so their rows are not re-rendered.
    expect(marked.speakers[S1.speakerKey]).toBe(two().speakers[S1.speakerKey] ?? marked.speakers[S1.speakerKey]);
  });
});
