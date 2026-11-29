/**
 * Event contract: main -> renderer. One discriminated union on `type`.
 *
 * Rules the producer (main) guarantees and consumers may rely on:
 *  1. `turn.started` for a turn is emitted before any `utterance.*` that names it.
 *  2. Finalized text never changes: an `utterance.final` is emitted once per
 *     utterance id and is never corrected.
 *  3. A turn has exactly one `sourceLang`; a language change starts a new turn.
 *  4. Each turn has at most one in-progress line. `utterance.partial` REPLACES
 *     it (empty `text` clears it). `utterance.final` for the same turn appends
 *     a sentence and clears the in-progress line; a later partial may set it again.
 *     Several turns (one per channel) can be in progress at once.
 *  5. Events may be re-delivered after a renderer reload via `meetings.get`
 *     hydration, so consumers must apply them idempotently, keyed by id.
 *
 * After M1 this file may only change ADDITIVELY: new event types and new
 * optional fields. Never rename, remove or re-type an existing field.
 */
import type {
  KeyPointsState,
  MeetingId,
  SessionSnapshot,
  Speaker,
  SpeakerKey,
  Turn,
  TurnId,
  Utterance,
  UtteranceId,
} from './domain';
import type { LangCode } from './lang';

/** Session lifecycle changed. `session` is the complete new state, not a diff. */
export type SessionStateEvent = {
  type: 'session.state';
  session: SessionSnapshot;
};

/** A new turn began. Carries the speaker so the UI needs no lookup. */
export type TurnStartedEvent = {
  type: 'turn.started';
  meetingId: MeetingId;
  /** `turn.sourceLang` is the language this turn is spoken in; never assumed. */
  turn: Turn;
  speaker: Speaker;
};

/** The in-progress (grey) line of a turn. Replaces the previous partial of that turn. */
export type UtterancePartialEvent = {
  type: 'utterance.partial';
  meetingId: MeetingId;
  turnId: TurnId;
  /** Empty string clears the in-progress line. Always in the turn's source language. */
  text: string;
  startMs: number;
  endMs: number;
};

/** A sentence was finalized and appended to its turn. */
export type UtteranceFinalEvent = {
  type: 'utterance.final';
  meetingId: MeetingId;
  turnId: TurnId;
  utterance: Utterance;
};

export type SpeakerRenamedEvent = {
  type: 'speaker.renamed';
  meetingId: MeetingId;
  speakerKey: SpeakerKey;
  /** null resets to the default label. */
  displayName: string | null;
};

/**
 * A meeting's title was changed (`meetings.rename`). Added after M1. Emitted by
 * the command, never by a pipeline or a replay log (see `TranscriptEvent`).
 */
export type MeetingRenamedEvent = {
  type: 'meeting.renamed';
  meetingId: MeetingId;
  /** The complete new title, already trimmed; never empty. */
  title: string;
};

/* ---- Later phases (M2/M3). Declared now so the contract is stable. ---- */

/** A translation of some sentences of a turn was requested (M2). */
export type TranslationRequestedEvent = {
  type: 'translation.requested';
  meetingId: MeetingId;
  turnId: TurnId;
  utteranceIds: UtteranceId[];
  sourceLang: LangCode;
  targetLang: LangCode;
};

/** A streamed piece of one sentence's translation (M2). */
export type TranslationDeltaEvent = {
  type: 'translation.delta';
  meetingId: MeetingId;
  turnId: TurnId;
  utteranceId: UtteranceId;
  lang: LangCode;
  /** Text to append to what was already received for (utteranceId, lang). */
  delta: string;
  /** True on the last delta for this (utteranceId, lang). */
  done: boolean;
};

/** The rolling key-points state was regenerated (M3). Complete state, not a diff. */
export type KeypointsUpdatedEvent = {
  type: 'keypoints.updated';
  meetingId: MeetingId;
  /** Language the state's text is written in. */
  lang: LangCode;
  state: KeyPointsState;
  updatedAt: number;
};

export type AppEvent =
  | SessionStateEvent
  | TurnStartedEvent
  | UtterancePartialEvent
  | UtteranceFinalEvent
  | SpeakerRenamedEvent
  | MeetingRenamedEvent
  | TranslationRequestedEvent
  | TranslationDeltaEvent
  | KeypointsUpdatedEvent;

export type AppEventType = AppEvent['type'];
export type AppEventOf<T extends AppEventType> = Extract<AppEvent, { type: T }>;

/** Every event type, for exhaustive runtime checks (kept in sync by a type test). */
export const APP_EVENT_TYPES = [
  'session.state',
  'turn.started',
  'utterance.partial',
  'utterance.final',
  'speaker.renamed',
  'meeting.renamed',
  'translation.requested',
  'translation.delta',
  'keypoints.updated',
] as const satisfies readonly AppEventType[];

/**
 * Events a transcript pipeline (live assembler or replay log) produces.
 * `session.state` is excluded: only the SessionController emits it.
 * `meeting.renamed` is excluded: only the `meetings.rename` command emits it.
 */
export type TranscriptEvent = Exclude<AppEvent, SessionStateEvent | MeetingRenamedEvent>;

export function isAppEventType(value: unknown): value is AppEventType {
  return typeof value === 'string' && (APP_EVENT_TYPES as readonly string[]).includes(value);
}
