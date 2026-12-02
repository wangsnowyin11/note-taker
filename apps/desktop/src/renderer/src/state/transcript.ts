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
  LangCode,
  LlmError,
  Meeting,
  MeetingDetail,
  MeetingId,
  Speaker,
  SpeakerKey,
  Turn,
  TurnId,
  Utterance,
  UtteranceId,
} from '@shared/index';

/** One sentence's translation as far as it has arrived. `done`: complete and stored. */
export type SentenceTranslation = { text: string; done: boolean };

/** What is known about a turn's translation into one language. */
export type TurnTranslation = {
  sentences: Record<UtteranceId, SentenceTranslation>;
  /** Sentences a request is working on. */
  pending: UtteranceId[];
  /** The last failure, until another request is made. Never set for a cancellation. */
  error: LlmError | null;
  /**
   * Sentences whose translation failed and has not been asked for again. They
   * are shown as plain source text with the retry; every other untranslated
   * sentence of a turn in translated view is on its way (see `lib/turnDisplay.ts`).
   */
  failed?: UtteranceId[];
};

/** Progress of "Translate all" for the meeting (`translation.progress`). */
export type TranslateAllState = {
  lang: LangCode;
  state: 'running' | 'done' | 'cancelled' | 'failed';
  done: number;
  total: number;
  failed: number;
  error: LlmError | null;
};

/** Key of `TurnView.translations`: language codes compare case-insensitively (`sameLang`). */
export function langKey(lang: LangCode): string {
  return lang.toLowerCase();
}

export type TurnView = {
  turn: Turn;
  /** Finalized sentences, in the order they were finalized. */
  utterances: Utterance[];
  /** The in-progress line; empty when there is none. */
  partial: string;
  /**
   * Translations by `langKey(lang)`; absent until one is requested or loaded.
   * Which text the turn shows is `turn.displayLang` (see `lib/turnDisplay.ts`).
   */
  translations?: Record<string, TurnTranslation>;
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
  /** "Translate all" for this meeting; absent when it was never started in this view. */
  translateAll?: TranslateAllState;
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
          ...view,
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

    /* ---- M4 "this is me" ---- */
    case 'speaker.selfChanged': {
      // At most one speaker is the user: marking one unmarks whoever was.
      let changed = false;
      const speakers: typeof state.speakers = {};
      for (const [key, speaker] of Object.entries(state.speakers)) {
        const isSelf = key === event.speakerKey;
        if (speaker.isSelf !== isSelf) changed = true;
        speakers[key] = speaker.isSelf === isSelf ? speaker : { ...speaker, isSelf };
      }
      return changed ? { ...state, speakers } : state;
    }
    /* ---- end "this is me" ---- */

    case 'meeting.renamed': {
      if (!state.meeting || state.meeting.title === event.title) return state;
      return { ...state, meeting: { ...state.meeting, title: event.title } };
    }

    case 'translation.requested': {
      const at = findTurn(state.turns, event.turnId);
      if (at === -1) return state;
      const view = state.turns[at]!;
      const tr = translationOf(view, event.targetLang);
      const add = event.utteranceIds.filter((id) => !tr.sentences[id]?.done && !tr.pending.includes(id));
      const asked = new Set(event.utteranceIds);
      const failed = (tr.failed ?? []).filter((id) => !asked.has(id));
      if (add.length === 0 && tr.error === null && failed.length === (tr.failed ?? []).length) return state;
      // The message goes when nothing that failed is left unasked.
      return withTranslation(state, at, event.targetLang, { ...tr, pending: [...tr.pending, ...add], error: failed.length > 0 ? tr.error : null, failed });
    }

    case 'translation.delta': {
      const at = findTurn(state.turns, event.turnId);
      if (at === -1) return state;
      const view = state.turns[at]!;
      const tr = translationOf(view, event.lang);
      const known = tr.sentences[event.utteranceId];
      if (known?.done) return state; // complete text never changes; a repeat is ignored
      const before = known?.text ?? '';
      let text = before;
      if (event.done) {
        text = event.text ?? before + event.delta;
      } else if (event.offset === undefined || event.offset === before.length) {
        text = before + event.delta;
      } else if (event.offset < before.length) {
        // A repeat of text already applied changes nothing; anything else restarts from that position.
        if (before.slice(event.offset, event.offset + event.delta.length) !== event.delta) text = before.slice(0, event.offset) + event.delta;
      } // else: a gap (this window missed deltas); the final delta carries the whole text.
      if (!event.done && text === before) return state;
      return withTranslation(state, at, event.lang, {
        ...tr,
        sentences: { ...tr.sentences, [event.utteranceId]: { text, done: event.done } },
        pending: event.done ? tr.pending.filter((id) => id !== event.utteranceId) : tr.pending,
        ...(event.done && tr.failed?.includes(event.utteranceId) ? { failed: tr.failed.filter((id) => id !== event.utteranceId) } : {}),
      });
    }

    case 'translation.failed': {
      const at = findTurn(state.turns, event.turnId);
      if (at === -1) return state;
      const tr = translationOf(state.turns[at]!, event.lang);
      const failed = new Set(event.utteranceIds);
      // Half-arrived text of a failed sentence is dropped; complete sentences stay.
      const sentences = Object.fromEntries(Object.entries(tr.sentences).filter(([id, s]) => s.done || !failed.has(id)));
      const sameError = tr.error?.code === event.error.code && tr.error.message === event.error.message;
      const error = event.error.code === 'aborted' || sameError ? tr.error : event.error;
      const pending = tr.pending.filter((id) => !failed.has(id));
      // A cancellation (the user switched back) is not a failure: those sentences are simply not translated.
      const failedIds = event.error.code === 'aborted' ? (tr.failed ?? []) : [...new Set([...(tr.failed ?? []), ...event.utteranceIds.filter((id) => !tr.sentences[id]?.done)])];
      if (pending.length === tr.pending.length && error === tr.error && Object.keys(sentences).length === Object.keys(tr.sentences).length && failedIds.length === (tr.failed ?? []).length) return state;
      return withTranslation(state, at, event.lang, { sentences, pending, error, failed: failedIds });
    }

    case 'turn.displayLang': {
      const ids = new Set(event.turnIds);
      let changed = false;
      const turns = state.turns.map((view) => {
        if (!ids.has(view.turn.id) || view.turn.displayLang === event.displayLang) return view;
        changed = true;
        return { ...view, turn: { ...view.turn, displayLang: event.displayLang } };
      });
      return changed ? { ...state, turns } : state;
    }

    case 'translation.progress': {
      const next: TranslateAllState = {
        lang: event.lang,
        state: event.state,
        done: event.done,
        total: event.total,
        failed: event.failed,
        error: event.error ?? null,
      };
      const prev = state.translateAll;
      if (prev && prev.state === next.state && prev.done === next.done && prev.total === next.total && prev.failed === next.failed && prev.lang === next.lang) return state;
      return { ...state, translateAll: next };
    }

    default:
      // keypoints.updated belongs to M3.
      return state;
  }
}

const NO_TRANSLATION: TurnTranslation = { sentences: {}, pending: [], error: null };

function translationOf(view: TurnView, lang: LangCode): TurnTranslation {
  return view.translations?.[langKey(lang)] ?? NO_TRANSLATION;
}

function withTranslation(state: TranscriptState, at: number, lang: LangCode, tr: TurnTranslation): TranscriptState {
  const view = state.turns[at]!;
  return { ...state, turns: replaceAt(state.turns, at, { ...view, translations: { ...view.translations, [langKey(lang)]: tr } }) };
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
  // Stored translations, by sentence. They are complete by definition.
  const stored = new Map<UtteranceId, { lang: LangCode; text: string }[]>();
  for (const t of detail.translations) stored.set(t.utteranceId, [...(stored.get(t.utteranceId) ?? []), t]);

  const turns: TurnView[] = detail.turns.map(({ utterances, ...turn }) => {
    saved.add(turn.id);
    const known = live.get(turn.id);
    const waiting = state.pending[turn.id];
    const merged = mergeUtterances(utterances, known?.utterances, waiting?.utterances);
    const partial = known?.partial || waiting?.partial || '';
    const translations = mergeStoredTranslations(known?.translations, merged, stored);
    // Keep the existing object when the snapshot adds nothing, so the row does not re-render.
    if (known && merged.length === known.utterances.length && partial === known.partial && translations === known.translations) return known;
    const endMs = merged.at(-1)?.endMs ?? turn.endMs;
    // A turn this window already follows keeps its view: its events are newer than the snapshot.
    const displayLang = known?.turn.displayLang ?? turn.displayLang;
    return { turn: { ...turn, endMs, displayLang }, utterances: merged, partial, ...(translations ? { translations } : {}) };
  });
  for (const view of state.turns) if (!saved.has(view.turn.id)) turns.push(view);

  const pending = Object.fromEntries(Object.entries(state.pending).filter(([id]) => !saved.has(id)));
  // The store knows about renames; live `turn.started` events do not.
  const speakers = { ...state.speakers, ...Object.fromEntries(detail.speakers.map((s) => [s.speakerKey, s])) };
  return { ...state, meeting: detail.meeting, speakers, turns, pending };
}

/** Adds stored translations to what streaming already produced. Returns the same object when nothing is new. */
function mergeStoredTranslations(
  known: TurnView['translations'],
  utterances: readonly Utterance[],
  stored: ReadonlyMap<UtteranceId, { lang: LangCode; text: string }[]>,
): TurnView['translations'] {
  let out = known;
  for (const utterance of utterances) {
    for (const t of stored.get(utterance.id) ?? []) {
      const key = langKey(t.lang);
      const tr = out?.[key] ?? NO_TRANSLATION;
      if (tr.sentences[utterance.id]?.done) continue;
      out = {
        ...out,
        [key]: {
          ...tr,
          sentences: { ...tr.sentences, [utterance.id]: { text: t.text, done: true } },
          pending: tr.pending.filter((id) => id !== utterance.id),
        },
      };
    }
  }
  return out;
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
