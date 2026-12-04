/**
 * The glossary (PRD 6.2): names and jargon the user wants recognised and
 * rendered consistently. Added in M4.
 *
 * An entry is a term and an optional note. The note is the term's preferred
 * translation or meaning, in the user's own words:
 *   ARR = annual recurring revenue; keep as ARR
 * A note may also say how a term is pronounced, which some speech providers
 * can use:
 *   Nguyen = sounds like: win, nwin
 *
 * Entries are global (reused in every meeting) or belong to one meeting.
 * Everything here is pure and shared by main and the renderer.
 */
import type { GlossaryEntry, MeetingId, SpeakerKey } from './domain';

export const GLOSSARY_MAX_ENTRIES = 500;
export const MEETING_GLOSSARY_MAX_ENTRIES = 50;
export const GLOSSARY_TERM_MAX = 80;
export const GLOSSARY_NOTE_MAX = 200;
/** Longest text `glossary.import` accepts. */
export const GLOSSARY_TEXT_MAX = 100_000;
export const GLOSSARY_SUGGESTIONS_MAX = 12;

export type GlossaryInput = { term: string; note?: string };

/** Entries are the same term when they differ only in case and surrounding space. */
export function glossaryKey(term: string): string {
  return term.trim().replace(/\s+/g, ' ').toLowerCase();
}

/** Trims, puts the entry on one line and cuts it to the limits. Null when there is no term. */
export function cleanGlossaryInput(input: GlossaryInput): { term: string; note: string } | null {
  const oneLine = (text: string): string => text.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();
  const term = oneLine(input.term ?? '').slice(0, GLOSSARY_TERM_MAX).trim();
  if (!term) return null;
  return { term, note: oneLine(input.note ?? '').slice(0, GLOSSARY_NOTE_MAX).trim() };
}

/** One line of glossary text: `term` or `term = note`. Blank lines and lines starting with `#` are not entries. */
export function parseGlossaryLine(line: string): { term: string; note: string } | null {
  const text = line.trim();
  if (!text || text.startsWith('#')) return null;
  const at = text.indexOf('=');
  return at === -1 ? cleanGlossaryInput({ term: text }) : cleanGlossaryInput({ term: text.slice(0, at), note: text.slice(at + 1) });
}

/** Parses glossary text, one entry per line. A term given twice keeps its first line; `skipped` counts the rest. */
export function parseGlossaryText(text: string): { entries: { term: string; note: string }[]; skipped: number } {
  const seen = new Set<string>();
  const entries: { term: string; note: string }[] = [];
  let skipped = 0;
  for (const line of text.split(/\r?\n/)) {
    const entry = parseGlossaryLine(line);
    if (!entry) continue;
    const key = glossaryKey(entry.term);
    if (seen.has(key)) {
      skipped++;
      continue;
    }
    seen.add(key);
    entries.push(entry);
  }
  return { entries, skipped };
}

/** The same format `parseGlossaryText` reads. */
export function formatGlossaryText(entries: readonly GlossaryInput[]): string {
  return entries.map((entry) => (entry.note ? `${entry.term} = ${entry.note}` : entry.term)).join('\n');
}

/** Pronunciations written in a note as `sounds like: a, b` (up to the next `;` or the end). */
export function soundsLikeOf(note: string): string[] {
  const match = /sounds\s+like\s*:\s*([^;]+)/i.exec(note);
  if (!match) return [];
  return match[1]!.split(',').map((s) => s.trim()).filter(Boolean).slice(0, 5);
}

/* ------------------------------------------------- key terms per provider */

/** A rough token count: about 3 Latin characters per token, more than one per CJK character. Errs high. */
export function estimateTermTokens(term: string): number {
  let cjk = 0;
  for (const char of term) if (/[⺀-鿿가-힯豈-﫿]/.test(char)) cjk++;
  return Math.ceil((term.length - cjk) / 3 + cjk * 1.5) + 1;
}

export type KeytermPlan = {
  /** The terms sent to speech recognition, highest priority first. */
  terms: string[];
  /** Terms left out because the provider's limit was reached (the lowest-priority ones). */
  overLimit: number;
  /** Terms the provider cannot take at all (too long for it). */
  unusable: number;
  /** The provider's limit in words, for the settings screen. Empty when it takes no key terms. */
  limit: string;
};

type KeytermRule = {
  limit: string;
  maxTerms?: number;
  maxTokens?: number;
  usable?: (term: string) => boolean;
};

const wordCount = (term: string): number => term.trim().split(/\s+/).length;

/**
 * Each provider's documented limit for custom vocabulary (read 2026-11-29 and
 * re-read for M4). Token counts are estimated, so the token budgets below
 * stay under the documented figure.
 */
const KEYTERM_RULES: Record<string, KeytermRule> = {
  // Deepgram: 500 tokens across all key terms of one request.
  deepgram: { limit: 'about 450 tokens of key terms in total (Deepgram allows 500)', maxTokens: 450, maxTerms: 100 },
  // Speechmatics: items of more than 6 words are dropped; up to 1000 items recommended.
  speechmatics: { limit: '1000 terms of at most 6 words each', maxTerms: 1000, usable: (term) => wordCount(term) <= 6 },
  // Soniox: the whole context is limited to 8000 tokens.
  soniox: { limit: 'about 6000 tokens of terms in total (Soniox allows 8000 for its whole context)', maxTokens: 6000 },
  // AssemblyAI: more than 100 terms is an error; terms over 50 characters are ignored.
  assemblyai: { limit: '100 terms of at most 50 characters each', maxTerms: 100, usable: (term) => term.length <= 50 },
  mock: { limit: '' },
};

/**
 * Which of `terms` (highest priority first) go to a provider. Terms beyond
 * the provider's limit are dropped from the end, never silently reordered.
 */
export function planKeyterms(provider: string, terms: readonly string[]): KeytermPlan {
  const rule = KEYTERM_RULES[provider] ?? { limit: '' };
  const seen = new Set<string>();
  const kept: string[] = [];
  let overLimit = 0;
  let unusable = 0;
  let tokens = 0;
  for (const raw of terms) {
    const term = raw.trim();
    const key = glossaryKey(term);
    if (!term || seen.has(key)) continue;
    seen.add(key);
    if (rule.usable && !rule.usable(term)) {
      unusable++;
      continue;
    }
    const cost = estimateTermTokens(term);
    const full = (rule.maxTerms !== undefined && kept.length >= rule.maxTerms) || (rule.maxTokens !== undefined && tokens + cost > rule.maxTokens);
    // Once the limit is reached everything after it is left out, so priority order is kept.
    if (full || overLimit > 0) {
      overLimit++;
      continue;
    }
    tokens += cost;
    kept.push(term);
  }
  return { terms: kept, overLimit, unusable, limit: rule.limit };
}

/* ---------------------------------------------------------------- commands */

export type GlossaryView = {
  /** The global glossary, highest priority (first added) first. */
  entries: GlossaryEntry[];
  /** Terms of the meeting asked for; empty when none was. */
  meetingEntries: GlossaryEntry[];
  /** Names the user gave speakers that are not in the glossary yet, most recent first. */
  suggestions: string[];
};

export type GetGlossaryRequest = { meetingId?: MeetingId | null };
export type AddGlossaryRequest = {
  term: string;
  note?: string;
  /** Omit or null: the global glossary. */
  meetingId?: MeetingId | null;
  /**
   * M4-D-05: the term is already saved in another spelling (it differs only in case or spacing) and the
   * user confirmed that this spelling should replace it. Without it the saved spelling is kept: the
   * spelling is what speech recognition is given, so it never changes as a side effect of adding.
   */
  replaceSpelling?: boolean;
};

/**
 * M4-D-05: what `glossary.add` did. A term that was already saved is edited, not added twice:
 * `updatedExisting` says so, and `typedSpelling` is what the user typed when it differs from the
 * spelling that was kept (the UI then offers to use it instead).
 */
export type AddGlossaryResult = GlossaryEntry & { updatedExisting?: true; typedSpelling?: string };
export type UpdateGlossaryRequest = { id: string; term: string; note: string };
export type ImportGlossaryRequest = {
  text: string;
  /** `add` keeps what is there (a term that exists gets the imported note); `replace` makes the glossary equal to the text. */
  mode: 'add' | 'replace';
};
export const GLOSSARY_IMPORT_MODES = ['add', 'replace'] as const satisfies readonly ImportGlossaryRequest['mode'][];
export type ImportGlossaryResult = { added: number; updated: number; /** Lines left out: repeated terms, or beyond the size limit. */ skipped: number; view: GlossaryView };

/** `speaker.setSelf`: marks one speaker of a meeting as the user ("Me"), or takes the mark away. */
export type SetSelfSpeakerRequest = { meetingId: MeetingId; speakerKey: SpeakerKey; isSelf: boolean };
