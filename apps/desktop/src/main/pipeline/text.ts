/**
 * Language-neutral text helpers for the assembler. Nothing here assumes
 * English: sentence boundaries come from the platform's Unicode segmenter for
 * the segment's own language.
 */
import type { LangCode, SttWord } from '@shared/stt';

/** Sentence-ending punctuation across scripts, optionally followed by closing quotes or brackets. */
const TERMINATOR = /[.!?。！？…‽।॥؟۔።][\s"'”’)\]»」』】]*$/u;
/** Abbreviations after which a period does not end a sentence. Matched case-insensitively. */
const ABBREVIATION = /(?:^|[\s(])(?:mr|mrs|ms|dr|prof|sr|jr|st|vs|e\.g|i\.e)\.$/i;
/** Scripts written without spaces between words. */
const UNSPACED_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

export function endsSentence(text: string): boolean {
  const trimmed = text.trimEnd();
  return TERMINATOR.test(trimmed) && !ABBREVIATION.test(trimmed);
}

const segmenters = new Map<string, Intl.Segmenter>();
function segmenterFor(language: LangCode): Intl.Segmenter {
  let segmenter = segmenters.get(language);
  if (!segmenter) {
    try {
      segmenter = new Intl.Segmenter(language, { granularity: 'sentence' });
    } catch {
      // Not a tag the runtime knows (e.g. a provider-specific code): use the root rules.
      segmenter = new Intl.Segmenter(undefined, { granularity: 'sentence' });
    }
    segmenters.set(language, segmenter);
  }
  return segmenter;
}

/**
 * Splits text into sentences. Every piece except possibly the last ends with
 * sentence punctuation; the last piece is whatever is left (complete or not).
 */
export function splitSentences(text: string, language: LangCode): string[] {
  const out: string[] = [];
  let current = '';
  for (const { segment } of segmenterFor(language).segment(text)) {
    current += segment;
    if (endsSentence(current)) {
      out.push(current.trim());
      current = '';
    }
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

/** Joins two pieces of running text: with a space, unless the scripts at the seam are written without spaces. */
export function joinText(a: string, b: string): string {
  if (!a) return b;
  if (!b) return a;
  const last = [...a].pop() ?? '';
  const first = [...b][0] ?? '';
  return UNSPACED_CHAR.test(last) && (UNSPACED_CHAR.test(first) || /\p{P}/u.test(first)) ? a + b : `${a} ${b}`;
}

export function joinWords(words: readonly SttWord[]): string {
  let text = '';
  for (const word of words) text = joinText(text, word.text.trim());
  return text;
}

function visibleLength(text: string): number {
  return text.replace(/\s+/g, '').length;
}

/**
 * Words for `text`. The provider's own when it sent any; otherwise evenly
 * spread over `[startMs, endMs]` by length, so sentences still get plausible times.
 */
export function timedWords(text: string, words: readonly SttWord[], startMs: number, endMs: number): SttWord[] {
  if (words.length > 0) return [...words];
  const tokens = text.split(/\s+/).filter(Boolean).flatMap((token) => (UNSPACED_CHAR.test(token) ? [...token] : [token]));
  const total = tokens.reduce((sum, token) => sum + token.length, 0);
  if (total === 0) return [];
  const span = Math.max(0, endMs - startMs);
  let done = 0;
  return tokens.map((token) => {
    const start = Math.round(startMs + (span * done) / total);
    done += token.length;
    return { text: token, start, end: Math.round(startMs + (span * done) / total) };
  });
}

export type TimedText = { text: string; startMs: number; endMs: number; words: SttWord[] };

/**
 * Gives each sentence the words that make it up, matching by character count
 * (robust to the provider's punctuation and number formatting differing a
 * little between transcript and words).
 */
export function alignSentences(sentences: readonly string[], words: readonly SttWord[], fallbackStartMs: number): TimedText[] {
  const out: TimedText[] = [];
  let index = 0;
  let wordChars = 0;
  let sentenceChars = 0;
  let cursor = fallbackStartMs;
  sentences.forEach((text, i) => {
    sentenceChars += visibleLength(text);
    const mine: SttWord[] = [];
    const last = i === sentences.length - 1;
    while (index < words.length && (last || wordChars < sentenceChars)) {
      const word = words[index++]!;
      wordChars += visibleLength(word.text);
      mine.push(word);
    }
    const startMs = mine[0]?.start ?? cursor;
    const endMs = Math.max(startMs, mine[mine.length - 1]?.end ?? cursor);
    cursor = endMs;
    out.push({ text, startMs, endMs, words: mine });
  });
  return out;
}

/** Comparable tokens for similarity: lowercased words; one token per character in unspaced scripts. */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const match of text.toLowerCase().normalize('NFKC').matchAll(/[\p{L}\p{N}]+/gu)) {
    const token = match[0];
    if (UNSPACED_CHAR.test(token)) out.push(...token);
    else out.push(token);
  }
  return out;
}
