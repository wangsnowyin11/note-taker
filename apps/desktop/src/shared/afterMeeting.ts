/**
 * "After the meeting" (M3): bookmarks, meeting notes and search across past
 * meetings. Types shared by main and renderer, and the pure helpers both use.
 * No Electron or DOM import.
 */
import type { Bookmark, Meeting, MeetingId, TurnId, UtteranceId } from './domain';
import type { LangCode } from './lang';
import type { LlmError } from './llm';

/* ------------------------------------------------------------- bookmarks */

export const BOOKMARK_LABEL_MAX = 80;

/** `bookmarks.add`. With no fields: "now" in the meeting in session. */
export type AddBookmarkRequest = {
  /** Defaults to the meeting in session. */
  meetingId?: MeetingId;
  /** Position on the meeting's timeline. Defaults to the current position of the session. */
  atMs?: number;
  label?: string;
};
export type UpdateBookmarkRequest = { meetingId: MeetingId; id: number; label: string };
export type RemoveBookmarkRequest = { meetingId: MeetingId; id: number };

/** A stored bookmark always has its id. */
export type StoredBookmark = Bookmark & { id: number };

/**
 * The turn a bookmark belongs to: the one being spoken at that moment, else
 * the last one that started before it, else the first turn. null without turns.
 */
export function nearestTurnId(atMs: number, turns: readonly { id: TurnId; startMs: number; endMs: number | null }[]): TurnId | null {
  let best: TurnId | null = null;
  for (const turn of turns) {
    if (turn.startMs <= atMs) best = turn.id;
    else break;
  }
  return best ?? turns[0]?.id ?? null;
}

/* ----------------------------------------------------------------- notes */

/** Model used for meeting notes (TECH_DESIGN 3.6). */
export const NOTES_MODEL = 'claude-sonnet-5-5';

export type NotesState = 'generating' | 'done' | 'failed';

/** Notes of one meeting in one language, as a window shows them. */
export type NotesEntry = {
  lang: LangCode;
  state: NotesState;
  /** Complete Markdown so far (while generating: what has streamed in). */
  markdown: string;
  /** When the stored notes were written; null while the first run is still going. */
  updatedAt: number | null;
  error?: LlmError;
};

/** `notes.get`: everything stored or being written for a meeting. */
export type NotesView = { meetingId: MeetingId; entries: NotesEntry[] };

export type GenerateNotesRequest = { meetingId: MeetingId; lang: LangCode };
export type ExportNotesRequest = {
  meetingId: MeetingId;
  /** Language of the notes to export. null: no notes, transcript only. */
  lang: LangCode | null;
  /** Append the full transcript (speaker names, times, stored translations). */
  includeTranscript: boolean;
};
export type ExportNotesResult = { saved: boolean; path?: string };

/**
 * In stored notes a citation is an ordinary Markdown link whose text is the
 * time in the meeting and whose target names the sentence: `[12:34](#u-<utteranceId>)`.
 * It reads sensibly in any Markdown viewer and lets the app jump to the sentence.
 */
export const CITATION_HREF_PREFIX = '#u-';
export function citationHref(utteranceId: UtteranceId): string {
  return `${CITATION_HREF_PREFIX}${utteranceId}`;
}
export function utteranceIdFromHref(href: string): UtteranceId | null {
  return href.startsWith(CITATION_HREF_PREFIX) && href.length > CITATION_HREF_PREFIX.length ? href.slice(CITATION_HREF_PREFIX.length) : null;
}

/** `1:02:03` or `2:03`: a position on the meeting's timeline. */
export function formatTimelinePosition(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

/* ---------------------------------------------------------------- search */

export const SEARCH_QUERY_MAX = 200;
export const SEARCH_MAX_MEETINGS = 50;
export const SEARCH_HITS_PER_MEETING = 5;

export type SearchRequest = { query: string };

export type SearchSnippet = {
  utteranceId: UtteranceId;
  turnId: TurnId;
  startMs: number;
  /** Whether the match is in the original text or in a stored translation. */
  kind: 'utterance' | 'translation';
  lang: LangCode;
  /** Name of the speaker as shown in the transcript. */
  speaker: string;
  /** The sentence, shortened around the first match; `…` marks a cut. */
  text: string;
  /** `[start, end)` character ranges of `text` to highlight. */
  ranges: [number, number][];
};

/** M4: a matching line of a meeting's notes, or a matching key-point item. */
export type SearchDocSnippet = {
  kind: 'notes' | 'keyPoint';
  lang: LangCode;
  /** The line or item, shortened around the first match. */
  text: string;
  ranges: [number, number][];
  /** keyPoint: which list it is in. */
  section?: 'point' | 'decision' | 'action';
  /** keyPoint: the speaker whose point it is, or the owner of an action item, as shown in the transcript. */
  speaker?: string | null;
  /** keyPoint: the sentence it came from, to open the transcript at; null when it has none. */
  utteranceId?: UtteranceId | null;
};

export type SearchGroup = {
  meeting: Meeting;
  /** The title matches the query; `titleRanges` are the places to highlight in it. */
  titleMatch: boolean;
  titleRanges: [number, number][];
  /** The first few matching sentences, in meeting order. */
  snippets: SearchSnippet[];
  /** All matching sentences in this meeting (may exceed `snippets.length`). */
  totalHits: number;
  /** M4: matches in the meeting's notes and in its key points, with how many there are in all. Absent in results from before M4. */
  notes?: SearchDocSnippet[];
  totalNotesHits?: number;
  keyPoints?: SearchDocSnippet[];
  totalKeyPointHits?: number;
};

export type SearchResults = {
  query: string;
  /** Newest meeting first. */
  groups: SearchGroup[];
  /** More meetings matched than are returned. */
  truncated: boolean;
};

/** The words of a query: whitespace separates them, every one must occur. */
export function searchTerms(query: string): string[] {
  return query.split(/\s+/u).filter((term) => term.length > 0);
}

/** Case-insensitive occurrences of the terms in a text, merged, in order. */
export function matchRanges(text: string, terms: readonly string[]): [number, number][] {
  const lower = text.toLowerCase();
  const found: [number, number][] = [];
  for (const term of terms) {
    const needle = term.toLowerCase();
    if (needle === '') continue;
    for (let at = lower.indexOf(needle); at !== -1; at = lower.indexOf(needle, at + needle.length)) found.push([at, at + needle.length]);
  }
  found.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: [number, number][] = [];
  for (const range of found) {
    const last = merged.at(-1);
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
    else merged.push([range[0], range[1]]);
  }
  return merged;
}

/**
 * A sentence shortened to about `2 * radius` characters around its first
 * match, with the ranges to highlight shifted to the shortened text. Cuts
 * count characters, not words, so it works for text without spaces.
 */
export function makeSnippet(text: string, terms: readonly string[], radius = 60): { text: string; ranges: [number, number][] } {
  const ranges = matchRanges(text, terms);
  const first = ranges[0];
  if (!first || text.length <= radius * 2 + 20) return { text, ranges };
  const start = Math.max(0, first[0] - radius);
  const end = Math.min(text.length, Math.max(first[1] + radius, start + radius * 2));
  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  const shift = prefix.length - start;
  return {
    text: prefix + text.slice(start, end) + suffix,
    ranges: ranges
      .filter(([a, b]) => b > start && a < end)
      .map(([a, b]): [number, number] => [Math.max(a, start) + shift, Math.min(b, end) + shift]),
  };
}

/* ------------------------------------------------------------- UI events */

/** Sent on the app-level channel (`ui.subscribe`), not in a meeting's caption stream. */
export type AfterMeetingUiEvent =
  /** The meeting's bookmarks changed. Complete list, in time order. */
  | { type: 'bookmarks.changed'; meetingId: MeetingId; bookmarks: StoredBookmark[] }
  /** Notes are being written, were finished, or failed. `entry.markdown` is the complete text so far. */
  | { type: 'notes.progress'; meetingId: MeetingId; entry: NotesEntry };
