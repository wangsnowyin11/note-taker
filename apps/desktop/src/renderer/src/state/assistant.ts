/**
 * Pure view state of the M3 assistant: the explain popover and the Ask panel.
 * No React, no DOM; tested in test/assistantState.test.ts. Every action can be
 * applied twice (events may be re-delivered).
 */
import type { AppEvent, AskEntry, LangCode, MeetingId, UtteranceId } from '@shared/index';

/** Applies a streamed delta the way translation deltas are applied: by offset, the last one carrying the whole text. */
function applyDelta(before: string, event: { delta: string; offset: number; done: boolean }, whole: string | undefined): string {
  if (event.done) return whole ?? before + event.delta;
  if (event.offset === before.length) return before + event.delta;
  if (event.offset < before.length && before.slice(event.offset, event.offset + event.delta.length) !== event.delta) return before.slice(0, event.offset) + event.delta;
  return before; // a repeat, or a gap that the final delta will fill
}

/* ------------------------------------------------------------------ explain */

export type ExplainTarget = {
  requestId: string;
  meetingId: MeetingId;
  utteranceId: UtteranceId;
  /** The selected phrase, or '' for the whole sentence. */
  selection: string;
  /** What is being explained, as shown in the popover's heading. */
  label: string;
  lang: LangCode;
};

export type ExplainState =
  | { open: false }
  | (ExplainTarget & { open: true; status: 'loading' | 'streaming' | 'done' | 'error'; text: string; error: string | null });

export type ExplainAction =
  | { kind: 'open'; target: ExplainTarget }
  /** The command answered: with the stored text, or null when the explanation will stream. */
  | { kind: 'answered'; requestId: string; cached: string | null }
  /** The command itself was rejected. */
  | { kind: 'rejected'; requestId: string; message: string }
  | { kind: 'event'; event: AppEvent }
  | { kind: 'close' };

export const EXPLAIN_CLOSED: ExplainState = { open: false };

export function explainReducer(state: ExplainState, action: ExplainAction): ExplainState {
  switch (action.kind) {
    case 'open':
      return { ...action.target, open: true, status: 'loading', text: '', error: null };
    case 'close':
      return state.open ? EXPLAIN_CLOSED : state;
    case 'answered':
      if (!state.open || state.requestId !== action.requestId || action.cached === null || state.status === 'done') return state;
      return { ...state, status: 'done', text: action.cached, error: null };
    case 'rejected':
      if (!state.open || state.requestId !== action.requestId || state.status === 'error') return state;
      return { ...state, status: 'error', error: action.message };
    case 'event': {
      const event = action.event;
      if (!state.open) return state;
      if (event.type === 'explain.delta' && event.requestId === state.requestId) {
        if (state.status === 'done') return state;
        const text = applyDelta(state.text, event, event.text);
        const status = event.done ? 'done' : text === '' ? state.status : 'streaming';
        return text === state.text && status === state.status ? state : { ...state, text, status, error: null };
      }
      if (event.type === 'assistant.failed' && event.kind === 'explain' && event.requestId === state.requestId) {
        if (state.status === 'done' || state.status === 'error' || event.error.code === 'aborted') return state;
        return { ...state, status: 'error', error: event.error.message };
      }
      return state;
    }
  }
}

/* ---------------------------------------------------------------------- ask */

export type PendingAsk = { id: string; question: string; text: string; status: 'waiting' | 'streaming' | 'error'; error: string | null };

export type AskState = {
  meetingId: MeetingId | null;
  /** Answered questions, oldest first. */
  entries: AskEntry[];
  /** The question being answered, or the last one that failed (until the next question). */
  pending: PendingAsk | null;
};

export type AskAction =
  /** Another meeting is on screen (or none). */
  | { kind: 'meeting'; meetingId: MeetingId | null }
  | { kind: 'history'; meetingId: MeetingId; entries: AskEntry[] }
  | { kind: 'asked'; id: string; question: string }
  | { kind: 'rejected'; id: string; message: string }
  | { kind: 'event'; event: AppEvent };

export function emptyAsk(meetingId: MeetingId | null = null): AskState {
  return { meetingId, entries: [], pending: null };
}

function withEntry(entries: AskEntry[], entry: AskEntry): AskEntry[] {
  return entries.some((e) => e.id === entry.id) ? entries : [...entries, entry].sort((a, b) => a.createdAt - b.createdAt);
}

export function askReducer(state: AskState, action: AskAction): AskState {
  switch (action.kind) {
    case 'meeting':
      return action.meetingId === state.meetingId ? state : emptyAsk(action.meetingId);
    case 'history': {
      if (action.meetingId !== state.meetingId) return state;
      // Stored entries, plus any that completed while the history was loading.
      const merged = state.entries.reduce(withEntry, [...action.entries]);
      return merged.length === state.entries.length && merged.every((e, i) => e.id === state.entries[i]!.id) ? state : { ...state, entries: merged };
    }
    case 'asked':
      if (state.pending?.id === action.id) return state;
      return { ...state, pending: { id: action.id, question: action.question, text: '', status: 'waiting', error: null } };
    case 'rejected':
      if (state.pending?.id !== action.id || state.pending.status === 'error') return state;
      return { ...state, pending: { ...state.pending, status: 'error', error: action.message } };
    case 'event': {
      const event = action.event;
      if (event.type === 'ask.delta' && event.meetingId === state.meetingId) {
        if (event.done && event.entry) {
          const entries = withEntry(state.entries, event.entry);
          const pending = state.pending?.id === event.requestId ? null : state.pending;
          return entries === state.entries && pending === state.pending ? state : { ...state, entries, pending };
        }
        if (state.pending?.id !== event.requestId || state.pending.status === 'error') return state;
        const text = applyDelta(state.pending.text, event, undefined);
        if (text === state.pending.text) return state;
        return { ...state, pending: { ...state.pending, text, status: 'streaming' } };
      }
      if (event.type === 'assistant.failed' && event.kind === 'ask' && state.pending?.id === event.requestId) {
        if (event.error.code === 'aborted') return { ...state, pending: null };
        if (state.pending.status === 'error') return state;
        return { ...state, pending: { ...state.pending, status: 'error', error: event.error.message } };
      }
      return state;
    }
  }
}
