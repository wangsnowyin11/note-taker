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
  CatchUpBullet,
  DisplayLang,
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
import type { LlmError } from './llm';
import type { AskDeltaEvent, AssistantFailedEvent, ExplainDeltaEvent } from './assistant'; // M3 assistant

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

/* ---- M4 "this is me" ---- */
/**
 * Which speaker of a meeting is the user changed (`speaker.setSelf`). At most
 * one speaker per meeting is. Emitted by the command, never by a pipeline or
 * a replay log.
 */
export type SpeakerSelfChangedEvent = {
  type: 'speaker.selfChanged';
  meetingId: MeetingId;
  /** The speaker who is now the user; null when nobody is. */
  speakerKey: SpeakerKey | null;
};
/* ---- end "this is me" ---- */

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
  /**
   * Number of characters (UTF-16 units) sent for (utteranceId, lang) before
   * this delta. Lets a consumer apply deltas idempotently and notice a gap
   * (a window that opened mid-stream). Added in M2-F; always set by the Translator.
   */
  offset?: number;
  /** On the last delta (`done`): the complete translation, which is also what was stored. Added in M2-F. */
  text?: string;
};

/**
 * Translating some sentences of a turn failed or was cancelled (M2-F). The
 * sentences named here have no translation; ones that finished earlier keep theirs.
 */
export type TranslationFailedEvent = {
  type: 'translation.failed';
  meetingId: MeetingId;
  turnId: TurnId;
  utteranceIds: UtteranceId[];
  lang: LangCode;
  /** `code: 'aborted'` means cancelled (the user switched back); the UI shows no error for it. */
  error: LlmError;
};

/** Which text some turns show changed (`turn.setDisplayLang`, or "Translate all" finishing a turn). M2-F. */
export type TurnDisplayLangEvent = {
  type: 'turn.displayLang';
  meetingId: MeetingId;
  turnIds: TurnId[];
  displayLang: DisplayLang;
};

/** Progress of "Translate all" for one meeting (M2-F). Counts are sentences. */
export type TranslationProgressEvent = {
  type: 'translation.progress';
  meetingId: MeetingId;
  lang: LangCode;
  state: 'running' | 'done' | 'cancelled' | 'failed';
  /** Sentences translated so far by this run. */
  done: number;
  /** Sentences this run set out to translate. */
  total: number;
  /** Sentences that could not be translated (the run went on without them). */
  failed: number;
  /** Set when `state` is `failed`, or when `failed > 0`: the last error. */
  error?: LlmError;
};

/** The rolling key-points state was regenerated (M3). Complete state, not a diff. */
export type KeypointsUpdatedEvent = {
  type: 'keypoints.updated';
  meetingId: MeetingId;
  /** Language the state's text is written in. */
  lang: LangCode;
  state: KeyPointsState;
  updatedAt: number;
  /** M4: set when this is the rendering in the meeting's language. Absent: the key points in the reader's language. */
  view?: 'meeting';
  /**
   * M4-D-04: the language the panel's switch offers (null: none), as in `KeyPointsSnapshot`. Sent with
   * every update, so a panel that was open before the first key points existed learns it from that update.
   */
  meetingLang?: LangCode | null;
};

/* ---- M3-H: rolling key points and "Catch me up". Emitted only by the insights service. ---- */

/** The summarizer started or finished working on a meeting's key points. */
export type KeypointsStatusEvent = {
  type: 'keypoints.status';
  meetingId: MeetingId;
  state: 'updating' | 'idle';
  /** M4: set when it is the rendering in the meeting's language that is being brought in step. */
  view?: 'meeting';
};

/** Updating the key points failed. The stored state is unchanged; `keypoints.refresh` tries again. */
export type KeypointsFailedEvent = {
  type: 'keypoints.failed';
  meetingId: MeetingId;
  lang: LangCode;
  error: LlmError;
  /** M4: set when translating into the meeting's language failed (the key points themselves are fine). */
  view?: 'meeting';
};

/** A catch-up summary was requested (button or hotkey). It replaces any earlier one for the meeting. */
export type CatchupStartedEvent = {
  type: 'catchup.started';
  meetingId: MeetingId;
  requestId: string;
  /** Language the summary is written in. */
  lang: LangCode;
  /** How many minutes of the meeting it looks back on. */
  minutes: number;
  startedAt: number;
};

/**
 * The catch-up text so far. A complete snapshot, not a diff: applying it twice,
 * or missing one, does no harm. The last bullet may still be growing until `done`.
 * `done` with no bullets: nothing was said in those minutes.
 */
export type CatchupDeltaEvent = {
  type: 'catchup.delta';
  meetingId: MeetingId;
  requestId: string;
  lang: LangCode;
  minutes: number;
  bullets: CatchUpBullet[];
  done: boolean;
};

/** The catch-up failed or was cancelled (`code: 'aborted'`, shown as nothing). */
export type CatchupFailedEvent = {
  type: 'catchup.failed';
  meetingId: MeetingId;
  requestId: string;
  error: LlmError;
};

export type InsightsEvent = KeypointsStatusEvent | KeypointsFailedEvent | CatchupStartedEvent | CatchupDeltaEvent | CatchupFailedEvent;
/* ---- end M3-H ---- */

export type AppEvent =
  | SessionStateEvent
  | TurnStartedEvent
  | UtterancePartialEvent
  | UtteranceFinalEvent
  | SpeakerRenamedEvent
  | MeetingRenamedEvent
  | TranslationRequestedEvent
  | TranslationDeltaEvent
  | TranslationFailedEvent
  | TurnDisplayLangEvent
  | TranslationProgressEvent
  /* ---- M3 assistant (Explain and Ask) ---- */
  | ExplainDeltaEvent
  | AskDeltaEvent
  | AssistantFailedEvent
  /* ---- end M3 assistant ---- */
  | KeypointsUpdatedEvent
  | InsightsEvent
  | SpeakerSelfChangedEvent; // M4 "this is me"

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
  'translation.failed',
  'turn.displayLang',
  'translation.progress',
  /* ---- M3 assistant ---- */
  'explain.delta',
  'ask.delta',
  'assistant.failed',
  /* ---- end M3 assistant ---- */
  'keypoints.updated',
  /* ---- M3-H ---- */
  'keypoints.status',
  'keypoints.failed',
  'catchup.started',
  'catchup.delta',
  'catchup.failed',
  /* ---- end M3-H ---- */
  'speaker.selfChanged', // M4 "this is me"
] as const satisfies readonly AppEventType[];

/**
 * Events a transcript pipeline (live assembler or replay log) produces.
 * `session.state` is excluded: only the SessionController emits it.
 * `meeting.renamed` is excluded: only the `meetings.rename` command emits it.
 * `translation.failed`, `turn.displayLang` and `translation.progress` are
 * excluded: only the translation service emits them. The M3-H events
 * (`InsightsEvent`) are excluded: only the insights service emits them.
 */
export type TranscriptEvent = Exclude<
  AppEvent,
  SessionStateEvent | MeetingRenamedEvent | TranslationFailedEvent | TurnDisplayLangEvent | TranslationProgressEvent | InsightsEvent
  | SpeakerSelfChangedEvent // M4: only the command emits it
  /* M3 assistant: only the assistant service emits these. */
  | ExplainDeltaEvent | AskDeltaEvent | AssistantFailedEvent
>;

export function isAppEventType(value: unknown): value is AppEventType {
  return typeof value === 'string' && (APP_EVENT_TYPES as readonly string[]).includes(value);
}
