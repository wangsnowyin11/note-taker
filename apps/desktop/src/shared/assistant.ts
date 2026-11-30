/**
 * M3 assistant: Explain (a sentence or a selected phrase) and Ask (a question
 * about the meeting so far). PRD 6.3, TECH_DESIGN 3.6. Additive contract.
 */
import type { MeetingId, UtteranceId } from './domain';
import type { LangCode } from './lang';
import type { LlmError } from './llm';

/** Longest selection that can be explained; a longer one is not a "word or phrase". */
export const EXPLAIN_SELECTION_MAX = 200;
/** Longest question. */
export const ASK_QUESTION_MAX = 500;

export type ExplainRequest = {
  /** Chosen by the window; names this request in the events and in `assistant.cancel`. */
  requestId: string;
  meetingId: MeetingId;
  /** The sentence clicked, or the sentence the selection is in. */
  utteranceId: UtteranceId;
  /** The selected word or phrase; absent or empty: explain the whole sentence. */
  selection?: string;
  /** Language of the explanation, normally `settings.preferredLang`. */
  targetLang: LangCode;
};

export type ExplainStarted = {
  /** The stored explanation when this (sentence, selection, language) was explained before: nothing will stream. */
  cached: string | null;
};

export type AskRequest = {
  requestId: string;
  meetingId: MeetingId;
  question: string;
  /** Language of the answer, normally `settings.preferredLang`. */
  targetLang: LangCode;
};

/** A place in the answer text marked `[n]` points at this sentence. */
export type AskCitation = { n: number; utteranceId: UtteranceId; turnId: string };

/** One question and its answer, as stored and as shown in the history. */
export type AskEntry = {
  /** The `requestId` of the question. */
  id: string;
  meetingId: MeetingId;
  question: string;
  lang: LangCode;
  /** Plain text; `[n]` marks a citation listed in `citations`. */
  answer: string;
  citations: AskCitation[];
  /** The model said the meeting does not contain the answer. */
  notInMeeting: boolean;
  createdAt: number;
};

/* ---- events (main -> every window) ---- */

/** A piece of an explanation. Same delta rules as `translation.delta`: `offset` makes it idempotent, the last one carries `text`. */
export type ExplainDeltaEvent = {
  type: 'explain.delta';
  meetingId: MeetingId;
  requestId: string;
  delta: string;
  offset: number;
  done: boolean;
  text?: string;
};

export type AskDeltaEvent = {
  type: 'ask.delta';
  meetingId: MeetingId;
  requestId: string;
  delta: string;
  offset: number;
  done: boolean;
  /** On the last delta: the complete, stored entry (answer text and citations). */
  entry?: AskEntry;
};

/** An Explain or Ask request failed or was cancelled (`error.code === 'aborted'`). Nothing was stored. */
export type AssistantFailedEvent = {
  type: 'assistant.failed';
  meetingId: MeetingId;
  requestId: string;
  kind: 'explain' | 'ask';
  error: LlmError;
};
