/**
 * Renderer state for "after the meeting": a meeting's bookmarks and its notes.
 * Pure reducers (tested in test/afterMeetingState.test.ts) and the two hooks
 * that feed them from the API. Both are idempotent: an event applied twice, or
 * a stored view arriving after events, ends in the same state.
 */
import { useEffect, useReducer } from 'react';
import type { MeetingId, NoteTakerApi, NotesEntry, NotesView, StoredBookmark, UiEvent } from '@shared/index';

/* ------------------------------------------------------------- bookmarks */

/** A bookmark as `MeetingDetail` carries it: the id is optional in that (older) type. */
type LooseBookmark = { meetingId: MeetingId; atMs: number; label: string; id?: number };

export type BookmarksState = { meetingId: MeetingId | null; bookmarks: StoredBookmark[] };
export type BookmarksAction =
  | { kind: 'meeting'; meetingId: MeetingId | null }
  | { kind: 'loaded'; meetingId: MeetingId; bookmarks: readonly LooseBookmark[] }
  | { kind: 'event'; event: UiEvent };

export const NO_BOOKMARKS: BookmarksState = { meetingId: null, bookmarks: [] };

const withIds = (list: readonly LooseBookmark[]): StoredBookmark[] =>
  list.filter((b): b is StoredBookmark => typeof b.id === 'number').sort((a, b) => a.atMs - b.atMs || a.id - b.id);

const sameList = (a: readonly StoredBookmark[], b: readonly StoredBookmark[]): boolean =>
  a.length === b.length && a.every((x, i) => x.id === b[i]!.id && x.atMs === b[i]!.atMs && x.label === b[i]!.label);

export function bookmarksReducer(state: BookmarksState, action: BookmarksAction): BookmarksState {
  switch (action.kind) {
    case 'meeting':
      return action.meetingId === state.meetingId ? state : { meetingId: action.meetingId, bookmarks: [] };
    case 'loaded': {
      if (action.meetingId !== state.meetingId) return state;
      const next = withIds(action.bookmarks);
      return sameList(state.bookmarks, next) ? state : { ...state, bookmarks: next };
    }
    case 'event': {
      const { event } = action;
      if (event.type !== 'bookmarks.changed' || event.meetingId !== state.meetingId) return state;
      const next = withIds(event.bookmarks);
      return sameList(state.bookmarks, next) ? state : { ...state, bookmarks: next };
    }
  }
}

/** The bookmarks of a meeting (live or saved), kept current. */
export function useBookmarks(api: NoteTakerApi, meetingId: MeetingId | null): StoredBookmark[] {
  const [state, dispatch] = useReducer(bookmarksReducer, NO_BOOKMARKS);
  useEffect(() => {
    dispatch({ kind: 'meeting', meetingId });
    if (!meetingId) return;
    let cancelled = false;
    // Events first, then what is stored: an event that arrives in between is not lost,
    // because it carries the complete list.
    const unsubscribe = api.ui.subscribe((event) => dispatch({ kind: 'event', event }));
    void api.meetings.get(meetingId).then((detail) => {
      if (!cancelled && detail) dispatch({ kind: 'loaded', meetingId, bookmarks: detail.bookmarks ?? [] });
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [api, meetingId]);
  return state.meetingId === meetingId ? state.bookmarks : [];
}

/* ----------------------------------------------------------------- notes */

export type NotesStateMap = {
  meetingId: MeetingId | null;
  /** By lower-cased language code. */
  entries: Record<string, NotesEntry>;
  loaded: boolean;
};
export type NotesAction = { kind: 'meeting'; meetingId: MeetingId | null } | { kind: 'loaded'; view: NotesView } | { kind: 'event'; event: UiEvent };

export const NO_NOTES: NotesStateMap = { meetingId: null, entries: {}, loaded: false };

export function notesReducer(state: NotesStateMap, action: NotesAction): NotesStateMap {
  switch (action.kind) {
    case 'meeting':
      return action.meetingId === state.meetingId ? state : { meetingId: action.meetingId, entries: {}, loaded: false };
    case 'loaded': {
      if (action.view.meetingId !== state.meetingId) return state;
      // A run that this window already hears about is newer than what was read from the store.
      const entries: Record<string, NotesEntry> = {};
      for (const entry of action.view.entries) entries[entry.lang.toLowerCase()] = entry;
      for (const [key, entry] of Object.entries(state.entries)) {
        if (entry.state === 'generating' || !entries[key]) entries[key] = entry;
      }
      return { ...state, entries, loaded: true };
    }
    case 'event': {
      const { event } = action;
      if (event.type !== 'notes.progress' || event.meetingId !== state.meetingId) return state;
      return { ...state, entries: { ...state.entries, [event.entry.lang.toLowerCase()]: event.entry } };
    }
  }
}

/** The notes of a meeting in every language, kept current while they are written. */
export function useNotes(api: NoteTakerApi, meetingId: MeetingId | null): NotesStateMap {
  const [state, dispatch] = useReducer(notesReducer, NO_NOTES);
  useEffect(() => {
    dispatch({ kind: 'meeting', meetingId });
    if (!meetingId) return;
    let cancelled = false;
    const unsubscribe = api.ui.subscribe((event) => dispatch({ kind: 'event', event }));
    void api.notes.get(meetingId).then((view) => {
      if (!cancelled) dispatch({ kind: 'loaded', view });
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [api, meetingId]);
  return state.meetingId === meetingId ? state : { meetingId, entries: {}, loaded: false };
}
