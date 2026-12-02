/**
 * The meeting as text for the notes model, and the pieces a long meeting is
 * cut into. Pure: no store, no model.
 *
 * Every sentence gets a short reference (`s1`, `s2`, …) the model cites. Short
 * numbers instead of the store's ids keep the prompt small and are easy for
 * the model to copy exactly; `refs` maps them back.
 */
import { formatTimelinePosition, nearestTurnId, type StoredBookmark } from '@shared/afterMeeting';
import { speakerLabel, type KeyPointsState, type MeetingDetail, type Speaker, type SpeakerKey, type UtteranceId } from '@shared/domain';
import { promptSpeakers } from '../llm/promptContext';
import type { LangCode } from '@shared/lang';

export type SentenceRef = { utteranceId: UtteranceId; startMs: number };

export type TranscriptTurn = {
  speaker: string;
  lang: LangCode;
  startMs: number;
  /** The turn as prompt text: a header line, then one `[sN] text` line per sentence. */
  text: string;
  /** Number of the turn's first sentence. */
  firstRef: number;
  /** Rough size, see `estimateTokens`. */
  tokens: number;
};

export type NumberedTranscript = {
  turns: TranscriptTurn[];
  /** `refs.get(12)` is the sentence cited as `[s12]`. */
  refs: Map<number, SentenceRef>;
  tokens: number;
  sentences: number;
};

/**
 * A rough token count without a tokenizer: about 3.6 Latin characters per
 * token, and somewhat more than one token per CJK character. It is used only
 * to decide where to cut a long meeting, and errs on the high side.
 */
export function estimateTokens(text: string): number {
  let cjk = 0;
  for (const char of text) if (/[⺀-鿿가-힯豈-﫿＀-￯]/.test(char)) cjk++;
  return Math.ceil((text.length - cjk) / 3.6 + cjk * 1.3);
}

/**
 * Speaker names. With `lang` (the language a model writes in, or a document is
 * exported in) unnamed speakers are named in that language, like in every
 * other prompt; without it they carry the app's own labels.
 */
export function speakerNames(speakers: readonly Speaker[], lang?: LangCode): Map<SpeakerKey, string> {
  if (lang) return promptSpeakers(speakers, lang).names;
  return new Map(speakers.map((s) => [s.speakerKey, speakerLabel(s)]));
}

export function numberTranscript(detail: Pick<MeetingDetail, 'turns' | 'speakers'>, lang?: LangCode): NumberedTranscript {
  const names = speakerNames(detail.speakers, lang);
  const refs = new Map<number, SentenceRef>();
  const turns: TranscriptTurn[] = [];
  let next = 1;
  let tokens = 0;
  for (const turn of detail.turns) {
    if (turn.utterances.length === 0) continue;
    const speaker = names.get(turn.speakerKey) ?? turn.speakerKey;
    const firstRef = next;
    const lines = [`${speaker} (${turn.sourceLang}) ${formatTimelinePosition(turn.startMs)}:`];
    for (const utterance of turn.utterances) {
      refs.set(next, { utteranceId: utterance.id, startMs: utterance.startMs });
      // One sentence per line: a line break inside a sentence would look like a new one.
      lines.push(`[s${next}] ${utterance.text.replace(/\s+/g, ' ').trim()}`);
      next++;
    }
    const text = lines.join('\n');
    const size = estimateTokens(text);
    tokens += size;
    turns.push({ speaker, lang: turn.sourceLang, startMs: turn.startMs, text, firstRef, tokens: size });
  }
  return { turns, refs, tokens, sentences: next - 1 };
}

/** Consecutive turns up to about `maxTokens` each. A single turn larger than that is a piece of its own. */
export function chunkTurns(turns: readonly TranscriptTurn[], maxTokens: number): TranscriptTurn[][] {
  const chunks: TranscriptTurn[][] = [];
  let current: TranscriptTurn[] = [];
  let size = 0;
  for (const turn of turns) {
    if (current.length > 0 && size + turn.tokens > maxTokens) {
      chunks.push(current);
      current = [];
      size = 0;
    }
    current.push(turn);
    size += turn.tokens;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/** The language most sentences of the meeting were spoken in; null for an empty meeting. */
export function dominantLang(detail: Pick<MeetingDetail, 'turns'>): LangCode | null {
  const counts = new Map<LangCode, number>();
  for (const turn of detail.turns) counts.set(turn.sourceLang, (counts.get(turn.sourceLang) ?? 0) + turn.utterances.length);
  let best: LangCode | null = null;
  for (const [lang, count] of counts) if (count > 0 && (best === null || count > counts.get(best)!)) best = lang;
  return best;
}

/** Bookmarks as prompt lines: the time, the user's label if any, and the sentence being said then. */
export function bookmarkLines(bookmarks: readonly StoredBookmark[], detail: Pick<MeetingDetail, 'turns'>, numbered: NumberedTranscript): string[] {
  const refOf = new Map<UtteranceId, number>([...numbered.refs].map(([n, ref]) => [ref.utteranceId, n]));
  const spoken = detail.turns.filter((turn) => turn.utterances.length > 0);
  return bookmarks.map((bookmark) => {
    const turnId = nearestTurnId(bookmark.atMs, spoken);
    const turn = spoken.find((t) => t.id === turnId);
    // The last sentence that had started by then; the turn's first one otherwise.
    const sentence = turn ? ([...turn.utterances].reverse().find((u) => u.startMs <= bookmark.atMs) ?? turn.utterances[0]) : undefined;
    const ref = sentence ? refOf.get(sentence.id) : undefined;
    const label = bookmark.label.trim() ? ` "${bookmark.label.trim().replace(/"/g, "'")}"` : '';
    return `- ${formatTimelinePosition(bookmark.atMs)}${label}${ref ? ` (being said then: s${ref})` : ''}`;
  });
}

/** The stored rolling key points as plain lines, with speaker names instead of keys. */
export function keyPointLines(state: KeyPointsState, names: ReadonlyMap<SpeakerKey, string>): string[] {
  const lines: string[] = [];
  for (const [key, entry] of Object.entries(state.speakers)) {
    for (const point of entry.points) lines.push(`- ${names.get(key) ?? key}: ${point.text}`);
  }
  for (const decision of state.decisions) lines.push(`- Decision: ${decision.text}`);
  for (const item of state.actionItems) {
    lines.push(`- Action${item.owner ? ` (${names.get(item.owner) ?? item.owner})` : ''}: ${item.text}${item.due ? ` (due ${item.due})` : ''}`);
  }
  return lines;
}
