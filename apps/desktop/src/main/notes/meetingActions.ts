/**
 * The smaller "after the meeting" commands: bookmarks, search across past
 * meetings, and copying or saving the Markdown. Every effect outside the store
 * (clipboard, save dialog, file) is passed in, so the logic is tested without Electron.
 */
import {
  BOOKMARK_LABEL_MAX,
  makeSnippet,
  matchRanges,
  searchTerms,
  SEARCH_HITS_PER_MEETING,
  SEARCH_MAX_MEETINGS,
  type AddBookmarkRequest,
  type SearchDocSnippet,
  type AfterMeetingUiEvent,
  type ExportNotesRequest,
  type ExportNotesResult,
  type RemoveBookmarkRequest,
  type SearchResults,
  type StoredBookmark,
  type UpdateBookmarkRequest,
} from '@shared/afterMeeting';
import { speakerLabel, type SessionSnapshot } from '@shared/domain';
import { sameLang } from '@shared/lang';
import { promptSpeakerName } from '../llm/promptContext';
import type { Store } from '../store';
import { exportFileName, exportMarkdown } from './exportMarkdown';

export type BookmarkDeps = {
  store: Pick<Store, 'getMeeting' | 'addBookmark' | 'updateBookmarkLabel' | 'removeBookmark' | 'listBookmarks' | 'lastUtteranceEndMs'>;
  getSession: () => SessionSnapshot;
  broadcast: (event: AfterMeetingUiEvent) => void;
  now?: () => number;
};

const cleanLabel = (label: string | undefined): string => (label ?? '').replace(/\s+/g, ' ').trim().slice(0, BOOKMARK_LABEL_MAX);

function changed(deps: BookmarkDeps, meetingId: string): void {
  deps.broadcast({ type: 'bookmarks.changed', meetingId, bookmarks: deps.store.listBookmarks(meetingId) });
}

/**
 * Marks a moment. Without a time: "now" in the running session. For a live
 * session that is the time since it started; for a replay (which plays faster
 * or slower than real time) it is the end of the last sentence so far.
 */
export function addBookmark(deps: BookmarkDeps, req: AddBookmarkRequest): StoredBookmark {
  const session = deps.getSession();
  const running = session.meetingId !== null && session.status !== 'idle' && session.status !== 'error';
  const meetingId = req.meetingId ?? (running ? session.meetingId : null);
  if (!meetingId) throw new Error('There is no meeting in progress to bookmark.');
  if (!deps.store.getMeeting(meetingId)) throw new Error('Unknown meeting.');
  let atMs = req.atMs;
  if (atMs === undefined) {
    const inSession = running && session.meetingId === meetingId;
    // (The store's helper, added by M3-H: null for a meeting with no text yet.)
    const spoken = deps.store.lastUtteranceEndMs(meetingId) ?? 0;
    atMs = inSession && session.mode === 'live' && session.startedAt !== null ? Math.max(spoken, (deps.now?.() ?? Date.now()) - session.startedAt) : spoken;
  }
  const bookmark = deps.store.addBookmark({ meetingId, atMs: Math.max(0, atMs), label: cleanLabel(req.label) });
  changed(deps, meetingId);
  return bookmark;
}

export function updateBookmark(deps: BookmarkDeps, req: UpdateBookmarkRequest): StoredBookmark {
  if (!deps.store.updateBookmarkLabel(req.meetingId, req.id, cleanLabel(req.label))) throw new Error('Unknown bookmark.');
  changed(deps, req.meetingId);
  return deps.store.listBookmarks(req.meetingId).find((b) => b.id === req.id)!;
}

export function removeBookmark(deps: BookmarkDeps, req: RemoveBookmarkRequest): void {
  if (deps.store.removeBookmark(req.meetingId, req.id)) changed(deps, req.meetingId);
}

/** `meetings.search`: the store's grouped hits as snippets with the places to highlight. */
export function searchMeetings(store: Pick<Store, 'searchMeetings'>, query: string): SearchResults {
  const terms = searchTerms(query);
  if (terms.length === 0) return { query, groups: [], truncated: false };
  const found = store.searchMeetings(query, { maxMeetings: SEARCH_MAX_MEETINGS, hitsPerMeeting: SEARCH_HITS_PER_MEETING });
  return {
    query,
    truncated: found.truncated,
    groups: found.groups.map((group) => ({
      meeting: group.meeting,
      titleMatch: group.titleMatch,
      titleRanges: group.titleMatch ? matchRanges(group.meeting.title, terms) : [],
      totalHits: group.totalHits,
      snippets: group.hits.map((hit) => {
        const speaker = group.speakers.get(hit.speakerKey);
        return {
          utteranceId: hit.utteranceId,
          turnId: hit.turnId,
          startMs: hit.startMs,
          kind: hit.kind,
          lang: hit.lang,
          speaker: speaker ? speakerLabel(speaker) : hit.speakerKey,
          ...makeSnippet(hit.text, terms),
        };
      }),
      /* ---- M4: notes and key points ---- */
      notes: group.notes.hits.map((hit): SearchDocSnippet => ({ kind: 'notes', lang: hit.lang, ...makeSnippet(hit.text, terms) })),
      totalNotesHits: group.notes.total,
      keyPoints: group.keyPoints.hits.map((hit): SearchDocSnippet => {
        const speaker = hit.speakerKey ? group.speakers.get(hit.speakerKey) : undefined;
        return {
          kind: 'keyPoint',
          lang: hit.lang,
          section: hit.section === 'decision' || hit.section === 'action' ? hit.section : 'point',
          // Named the way the key point itself names people (the shared helper every prompt uses): the name the
          // user gave, else "me" or "speaker N" in the language the item is written in, and "This is me" is followed.
          speaker: speaker ? promptSpeakerName(speaker, hit.lang) : null,
          utteranceId: hit.utteranceId,
          ...makeSnippet(hit.text, terms),
        };
      }),
      totalKeyPointHits: group.keyPoints.total,
      /* ---- end M4 ---- */
    })),
  };
}

export type ExportDeps = {
  store: Pick<Store, 'getMeetingDetail' | 'listNotes' | 'listBookmarks'>;
  formatDate: (at: number) => string;
};

/** The Markdown for `notes.copy` and `notes.export`, and a file name to suggest. */
export function buildExport(deps: ExportDeps, req: ExportNotesRequest): { markdown: string; fileName: string } {
  const detail = deps.store.getMeetingDetail(req.meetingId);
  if (!detail) throw new Error('Unknown meeting.');
  const notes = req.lang === null ? null : (deps.store.listNotes(req.meetingId).find((n) => sameLang(n.lang, req.lang!)) ?? null);
  if (req.lang !== null && !notes && !req.includeTranscript) throw new Error('There are no notes in that language yet.');
  const markdown = exportMarkdown({
    detail,
    notesMarkdown: notes?.markdown ?? null,
    includeTranscript: req.includeTranscript,
    bookmarks: deps.store.listBookmarks(req.meetingId),
    formatDate: deps.formatDate,
  });
  return { markdown, fileName: exportFileName(detail.meeting.title) };
}

export type SaveDeps = ExportDeps & {
  /** Shows the save dialog; resolves to the chosen path, or null when the user cancelled. */
  chooseFile: (suggestedName: string) => Promise<string | null>;
  writeFile: (path: string, content: string) => Promise<void>;
};

export async function saveExport(deps: SaveDeps, req: ExportNotesRequest): Promise<ExportNotesResult> {
  const { markdown, fileName } = buildExport(deps, req);
  const path = await deps.chooseFile(fileName);
  if (path === null) return { saved: false };
  await deps.writeFile(path, markdown);
  return { saved: true, path };
}
