/**
 * Pure view state of one meeting's transcript, built from contract events and
 * `meetings.get` hydration. No React, no DOM: everything here is unit-tested
 * in test/rendererState.test.ts.
 *
 * Invariants (they are what keeps finalized text from moving on screen):
 *  - a finalized sentence is appended once and never edited or reordered;
 *  - a `TurnView` object keeps its identity until that turn itself changes,
 *    so unchanged rows are not re-rendered;
 *  - every action is idempotent: applying it twice equals applying it once.
 */
import type {
  AppEvent,
  Meeting,
  MeetingDetail,
  MeetingId,
  Speaker,
  SpeakerKey,
  Turn,
  TurnId,
  Utterance,
} from '@shared/index';

export type TurnView = {
  turn: Turn;
  /** Finalized sentences, in the order they were finalized. */
  utterances: Utterance[];
  /** The in-progress line; empty when there is none. */
  partial: string;
};

/** Text that arrived for a turn this window has not seen start yet (reload mid-session). */
type PendingTurn = { utterances: Utterance[]; partial: string };

export type TranscriptState = {
  /** The meeting this state belongs to. Events for any other meeting are ignored. */
  meetingId: MeetingId | null;
  /** Known after hydration; null for a live meeting until then. */
  meeting: Meeting | null;
  speakers: Record<SpeakerKey, Speaker>;
  /** Every known turn in display order, including turns that have no text yet. */
  turns: TurnView[];
  pending: Record<TurnId, PendingTurn>;
};

export type TranscriptAction =
  | { kind: 'event'; event: AppEvent }
  | { kind: 'hydrate'; detail: MeetingDetail }
  /** The session ended: in-progress lines will never finalize, so drop them. */
  | { kind: 'settle' };

export function emptyTranscript(meetingId: MeetingId | null = null): TranscriptState {
  return { meetingId, meeting: null, speakers: {}, turns: [], pending: {} };
}

/** Turns that have something to show (PRD 6.3: a turn with no text is hidden). */
export function visibleTurns(turns: readonly TurnView[]): TurnView[] {
  return turns.filter((t) => t.utterances.length > 0 || t.partial !== '');
}

export function transcriptReducer(state: TranscriptState, action: TranscriptAction): TranscriptState {
  switch (action.kind) {
    case 'hydrate':
      return hydrate(state, action.detail);
    case 'settle':
      return settle(state);
    case 'event':
      return applyEvent(state, action.event);
  }
}

function applyEvent(state: TranscriptState, event: AppEvent): TranscriptState {
  if (event.type === 'session.state') return state;
  if (state.meetingId === null || event.meetingId !== state.meetingId) return state;

  switch (event.type) {
    case 'turn.started': {
      // An existing speaker wins: the pipeline does not know about renames.
      const speakers = state.speakers[event.speaker.speakerKey]
        ? state.speakers
        : { ...state.speakers, [event.speaker.speakerKey]: event.speaker };
      if (findTurn(state.turns, event.turn.id) !== -1) {
        return speakers === state.speakers ? state : { ...state, speakers };
      }
      const waiting = state.pending[event.turn.id];
      const view: TurnView = {
        turn: event.turn,
        utterances: waiting?.utterances ?? [],
        partial: waiting?.partial ?? '',
      };
      return { ...state, speakers, turns: [...state.turns, view], pending: without(state.pending, event.turn.id) };
    }

    case 'utterance.partial': {
      const at = findTurn(state.turns, event.turnId);
      if (at === -1) {
        const waiting = state.pending[event.turnId];
        return {
          ...state,
          pending: { ...state.pending, [event.turnId]: { utterances: waiting?.utterances ?? [], partial: event.text } },
        };
      }
      const view = state.turns[at]!;
      if (view.partial === event.text) return state;
      return { ...state, turns: replaceAt(state.turns, at, { ...view, partial: event.text }) };
    }

    case 'utterance.final': {
      const at = findTurn(state.turns, event.turnId);
      if (at === -1) {
        const waiting = state.pending[event.turnId];
        if (waiting?.utterances.some((u) => u.id === event.utterance.id)) return state;
        return {
          ...state,
          pending: {
            ...state.pending,
            [event.turnId]: { utterances: [...(waiting?.utterances ?? []), event.utterance], partial: '' },
          },
        };
      }
      const view = state.turns[at]!;
      // Re-delivery: the sentence is already there, and the current in-progress line belongs to a later one.
      if (view.utterances.some((u) => u.id === event.utterance.id)) return state;
      return {
        ...state,
        turns: replaceAt(state.turns, at, {
          turn: { ...view.turn, endMs: event.utterance.endMs },
          utterances: [...view.utterances, event.utterance],
          partial: '',
        }),
      };
    }

    case 'speaker.renamed': {
      const speaker = state.speakers[event.speakerKey];
      if (!speaker || speaker.displayName === event.displayName) return state;
      return {
        ...state,
        speakers: { ...state.speakers, [event.speakerKey]: { ...speaker, displayName: event.displayName } },
      };
    }

    case 'meeting.renamed': {
      if (!state.meeting || state.meeting.title === event.title) return state;
      return { ...state, meeting: { ...state.meeting, title: event.title } };
    }

    default:
      // translation.* and keypoints.updated belong to M2 / M3.
      return state;
  }
}

/**
 * Merges a stored snapshot with whatever live events already produced.
 * The snapshot supplies turn order and saved sentences; sentences and
 * in-progress lines that arrived after it was taken are kept.
 */
function hydrate(state: TranscriptState, detail: MeetingDetail): TranscriptState {
  if (state.meetingId === null || detail.meeting.id !== state.meetingId) return state;

  const live = new Map(state.turns.map((view) => [view.turn.id, view]));
  const saved = new Set<TurnId>();
  const turns: TurnView[] = detail.turns.map(({ utterances, ...turn }) => {
    saved.add(turn.id);
    const known = live.get(turn.id);
    const waiting = state.pending[turn.id];
    const merged = mergeUtterances(utterances, known?.utterances, waiting?.utterances);
    const partial = known?.partial || waiting?.partial || '';
    // Keep the existing object when the snapshot adds nothing, so the row does not re-render.
    if (known && merged.length === known.utterances.length && partial === known.partial) return known;
    const endMs = merged.at(-1)?.endMs ?? turn.endMs;
    return { turn: { ...turn, endMs }, utterances: merged, partial };
  });
  for (const view of state.turns) if (!saved.has(view.turn.id)) turns.push(view);

  const pending = Object.fromEntries(Object.entries(state.pending).filter(([id]) => !saved.has(id)));
  // The store knows about renames; live `turn.started` events do not.
  const speakers = { ...state.speakers, ...Object.fromEntries(detail.speakers.map((s) => [s.speakerKey, s])) };
  return { meetingId: state.meetingId, meeting: detail.meeting, speakers, turns, pending };
}

function settle(state: TranscriptState): TranscriptState {
  const hasPartial = state.turns.some((view) => view.partial !== '');
  if (!hasPartial && Object.keys(state.pending).length === 0) return state;
  return {
    ...state,
    turns: hasPartial ? state.turns.map((view) => (view.partial === '' ? view : { ...view, partial: '' })) : state.turns,
    pending: {},
  };
}

/** Saved sentences first, then any that are not in the snapshot yet, each id once. */
function mergeUtterances(saved: Utterance[], ...later: (Utterance[] | undefined)[]): Utterance[] {
  const seen = new Set(saved.map((u) => u.id));
  const merged = [...saved];
  for (const list of later) {
    for (const utterance of list ?? []) {
      if (seen.has(utterance.id)) continue;
      seen.add(utterance.id);
      merged.push(utterance);
    }
  }
  return merged;
}

/** Searches from the end: the turns that receive events are the most recent ones. */
function findTurn(turns: readonly TurnView[], id: TurnId): number {
  for (let i = turns.length - 1; i >= 0; i--) if (turns[i]!.turn.id === id) return i;
  return -1;
}

function replaceAt<T>(list: readonly T[], index: number, value: T): T[] {
  const copy = list.slice();
  copy[index] = value;
  return copy;
}

function without<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record;
  const { [key]: _removed, ...rest } = record;
  return rest;
}
