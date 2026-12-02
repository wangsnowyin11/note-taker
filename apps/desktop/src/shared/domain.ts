/**
 * Domain types shared by main and renderer. They mirror the store schema
 * (docs/TECH_DESIGN.md section 3.7) in camelCase.
 *
 * Time conventions:
 *  - `*At` fields are wall-clock epoch milliseconds.
 *  - `*Ms` fields are milliseconds from the start of the session's audio
 *    timeline (the audio helper's clock), comparable across channels.
 */
import type { LangCode, SourceLangSetting } from './lang';

/** PRD section 4. Maps to the audio helper's `--mode online|room|hybrid`. */
export type Scenario = 'online' | 'room' | 'hybrid';
export const SCENARIOS: readonly Scenario[] = ['online', 'room', 'hybrid'];

export type MeetingId = string;
export type TurnId = string;
export type UtteranceId = string;

/**
 * Stable identity of a voice within one meeting: `ch<channel>:<providerSpeakerId>`,
 * e.g. `ch0:0`, `ch1:2`. Build it with `makeSpeakerKey`, never by hand.
 */
export type SpeakerKey = string;

/** Channel ids of the audio helper stream protocol v1. */
export const CHANNEL_MIC = 0;
export const CHANNEL_SYSTEM = 1;

export function makeSpeakerKey(channel: number, providerSpeakerId: string | null): SpeakerKey {
  return `ch${channel}:${providerSpeakerId ?? '_'}`;
}

/** Longest meeting title the app accepts (the Start field and `meetings.rename`). */
export const MEETING_TITLE_MAX = 120;

/**
 * Title of a meeting the user did not name. ISO date and 24h time: unambiguous
 * in every locale. Also what an emptied title is reset to.
 */
export function defaultMeetingTitle(startedAt: number): string {
  const d = new Date(startedAt);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `Meeting ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export type Meeting = {
  id: MeetingId;
  title: string;
  scenario: Scenario;
  startedAt: number;
  /** null while the session is running (or if the app crashed mid-session). */
  endedAt: number | null;
  /** The source-language setting the meeting was started with. */
  sourceLang: SourceLangSetting;
  /** The user's preferred language at the time of the meeting. */
  preferredLang: LangCode;
  /** Directory of kept raw audio (`keepRawAudio`), or null. */
  audioDir: string | null;
  /**
   * How the meeting was produced. Optional (added after M1): absent for
   * meetings saved before the store recorded it.
   */
  mode?: SessionMode;
};

export type Speaker = {
  speakerKey: SpeakerKey;
  /** Name the user gave this speaker; null until renamed. Show `speakerLabel()` then. */
  displayName: string | null;
  /** True for the user's own voice ("Me"). */
  isSelf: boolean;
  /** 1-based order of first appearance among non-self speakers ("Speaker N"); 0 for self. */
  ordinal: number;
};

/** Which text a turn currently shows (TECH_DESIGN 3.4). One language at a time. */
export type DisplayLang = 'source' | 'preferred';

export type Turn = {
  id: TurnId;
  meetingId: MeetingId;
  speakerKey: SpeakerKey;
  /** The one language this turn was spoken in. A language change starts a new turn. */
  sourceLang: LangCode;
  startMs: number;
  /** End of the last finalized utterance; null until the first one finalizes. */
  endMs: number | null;
  displayLang: DisplayLang;
};

/** One finalized sentence. Once emitted, `text` never changes. */
export type Utterance = {
  id: UtteranceId;
  turnId: TurnId;
  startMs: number;
  endMs: number;
  text: string;
};

/** Stored per (utterance, lang); several languages may exist for one utterance. */
export type Translation = {
  utteranceId: UtteranceId;
  lang: LangCode;
  text: string;
};

/** Rolling key-points state (TECH_DESIGN 3.5). The UI diffs by `id`. */
export type KeyPoint = { id: string; text: string; sourceUtteranceIds: UtteranceId[] };
export type ActionItem = {
  id: string;
  owner: SpeakerKey | null;
  text: string;
  due: string | null;
  /** The sentences the item came from. Added in M3-H; absent in states written before. */
  sourceUtteranceIds?: UtteranceId[];
};
export type KeyPointsState = {
  speakers: Record<SpeakerKey, { points: KeyPoint[] }>;
  decisions: KeyPoint[];
  actionItems: ActionItem[];
  /**
   * The summarizer's own bookkeeping, stored with the state (M3-H): how far into
   * the transcript the state reaches (`through`, an opaque position that only
   * the main process interprets) and the last item number handed out (`seq`).
   * A consumer ignores it.
   */
  cursor?: { through: number; seq: number };
  /**
   * M4: set on a state that is a rendering of the key points in another
   * language (the panel's switch to the meeting's language): the language it
   * was made from, and per item id a fingerprint of the text it was made from.
   * Bookkeeping of the main process, like `cursor`; a consumer ignores it.
   */
  rendering?: { from: LangCode; of: Record<string, string> };
};

/* ---- M3-H: rolling key points and "Catch me up" ---- */
/** A meeting's stored key points, as a window receives them (`meetings.get`, `keypoints.open`). */
export type KeyPointsSnapshot = {
  /** Language the text is written in. */
  lang: LangCode;
  state: KeyPointsState;
  updatedAt: number;
  /** Finalized sentences said after the state was last updated (0 = up to date). */
  behind: number;
  /**
   * M4: the language the meeting was held in, when it differs from the reader's
   * (`sameLang`): the panel then offers the key points in that language too.
   * null or absent: no switch.
   */
  meetingLang?: LangCode | null;
  /** M4: which of the two this snapshot is. Absent: the reader's language. */
  view?: KeyPointsViewKind;
};

/** M4: the key points as summarized in the reader's language, or their rendering in the meeting's language. */
export type KeyPointsViewKind = 'preferred' | 'meeting';
export const KEY_POINTS_VIEW_KINDS = ['preferred', 'meeting'] as const satisfies readonly KeyPointsViewKind[];

/** One line of a catch-up summary, with the sentences it is based on. */
export type CatchUpBullet = { text: string; sourceUtteranceIds: UtteranceId[] };

/** How much of the meeting "Catch me up" looks back on, in minutes. */
export const CATCH_UP_MINUTES_RANGE = { min: 1, max: 5, step: 1 } as const;
export const DEFAULT_CATCH_UP_MINUTES = 2;
/* ---- end M3-H ---- */

/** `id` is set on every bookmark read from the store (added in M3, to edit and remove one). */
export type Bookmark = { meetingId: MeetingId; atMs: number; label: string; id?: number };
export type GlossaryEntry = {
  id: string;
  term: string;
  note: string;
  /** M4: set when the entry belongs to one meeting; absent for the global glossary. */
  meetingId?: MeetingId;
};
export type MeetingNotes = { meetingId: MeetingId; lang: LangCode; markdown: string };

export type TurnWithUtterances = Turn & { utterances: Utterance[] };

/** Everything needed to render a saved (or in-progress) meeting. */
export type MeetingDetail = {
  meeting: Meeting;
  speakers: Speaker[];
  /** Ordered by `startMs`; utterances ordered by `startMs` within a turn. */
  turns: TurnWithUtterances[];
  /** All stored translations for this meeting's utterances, any language. */
  translations: Translation[];
  /**
   * The stored key points (M3-H): in the user's language when they exist in it,
   * otherwise the most recent ones in any language. null when none were made.
   * Absent from details built before M3.
   */
  keyPoints?: KeyPointsSnapshot | null;
  /** The meeting's bookmarks, in time order. Added in M3; absent from older producers. */
  bookmarks?: Bookmark[];
};

/**
 * Session lifecycle.
 *  idle -> starting -> listening <-> reconnecting -> stopping -> idle
 * `error` is terminal for that attempt (see `SessionSnapshot.error`); the next
 * start goes back through `starting`.
 */
export type SessionStatus = 'idle' | 'starting' | 'listening' | 'reconnecting' | 'stopping' | 'error';

export type SessionMode = 'live' | 'replay';

export type SessionError = {
  /** Stable machine-readable code; the UI maps it to an explanation and an action. */
  code:
    | 'pipeline-unavailable'
    | 'mic-permission'
    | 'system-audio-permission'
    | 'audio-failed'
    | 'stt-auth'
    | 'stt-failed'
    | 'replay-failed'
    | 'internal';
  /** Developer-facing detail. Never contains secrets. */
  message: string;
};

/** Full description of the current session; `session.state` carries one. */
export type SessionSnapshot = {
  status: SessionStatus;
  mode: SessionMode | null;
  /** Set from `starting` on; kept in `error` so the UI can still show the transcript. */
  meetingId: MeetingId | null;
  scenario: Scenario | null;
  sourceLang: SourceLangSetting | null;
  startedAt: number | null;
  /** True while raw audio is being written to disk (PRD privacy: show it in the indicator). */
  keepingRawAudio: boolean;
  error: SessionError | null;
};

export const IDLE_SESSION: SessionSnapshot = {
  status: 'idle',
  mode: null,
  meetingId: null,
  scenario: null,
  sourceLang: null,
  startedAt: null,
  keepingRawAudio: false,
  error: null,
};

/**
 * Default label for a speaker the user has not renamed. English placeholder;
 * the UI may substitute localized strings using `isSelf` / `ordinal`.
 */
export function speakerLabel(speaker: Pick<Speaker, 'displayName' | 'isSelf' | 'ordinal'>): string {
  if (speaker.displayName) return speaker.displayName;
  return speaker.isSelf ? 'Me' : `Speaker ${speaker.ordinal}`;
}
