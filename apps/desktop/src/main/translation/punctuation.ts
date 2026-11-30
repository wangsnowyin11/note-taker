/**
 * Punctuation of the target language (M2-D-04). Chinese and Japanese are
 * written with full-width punctuation; the model occasionally leaves a
 * half-width comma or question mark after Chinese text, mostly in
 * one-sentence answers. The prompt asks for the right marks; this is the
 * safety net behind it.
 *
 * It is deliberately conservative. A mark is changed only where it clearly
 * punctuates text in the target script; Latin text, numbers, code, names,
 * times and file names inside the sentence are never touched:
 *
 *   如果我们把它拆开呢?        -> 如果我们把它拆开呢？
 *   合同还没签,我们得等。       -> 合同还没签，我们得等。
 *   先看 Jira, 然后再说         -> 先看 Jira，然后再说
 *   p99 从 3,000 ms 降到 1.5 s  (unchanged)
 *   打开 config.yaml, e.g. a.b  (unchanged)
 *   时间是 10:30                (unchanged)
 */
import type { LangCode } from '@shared/lang';

/** Languages (primary subtag) whose own punctuation is full-width. Data: add a language here, nothing else changes. */
const FULL_WIDTH_PUNCTUATION: ReadonlySet<string> = new Set(['zh', 'ja', 'yue', 'wuu', 'nan', 'hak']);

export function usesFullWidthPunctuation(lang: LangCode): boolean {
  return FULL_WIDTH_PUNCTUATION.has(lang.split('-')[0]!.toLowerCase());
}

/** One sentence for the prompt about the target's punctuation, or '' when the general rule is enough. */
export function punctuationNote(lang: LangCode): string {
  return usesFullWidthPunctuation(lang)
    ? ' This language uses full-width punctuation (，。？！：；、): never a half-width "," "." "?" "!" ":" or ";" after its own characters, also when the answer is a single short sentence.'
    : '';
}

const FULL: Record<string, string> = { ',': '，', '?': '？', '!': '！', ';': '；', ':': '：', '.': '。' };
/** Han, kana, and CJK / full-width punctuation: text written in the target script. */
const CJK = /[⺀-ヿ㐀-鿿豈-﫿＀-￯]/;
const isCjk = (char: string | undefined): boolean => char !== undefined && CJK.test(char);

/**
 * Replaces half-width punctuation that punctuates CJK text with its full-width
 * form (and drops the space after it). Rules, per mark:
 *
 *  - `, ; ? !`  when the character before it is CJK, or the next visible
 *               character is CJK, or (for `? !`) it ends a text that contains CJK;
 *  - `:`        only when the character before it is CJK and what follows is not a digit;
 *  - `.`        only when the character before it is CJK and it ends the text or is followed by CJK.
 *
 * Idempotent, and stable under streaming: the result for a prefix that does
 * not end in a mark (or in spaces after one) is a prefix of the result for
 * the whole text. `StreamingPunctuation` relies on that.
 */
export function normalizeFullWidthPunctuation(text: string): string {
  if (!CJK.test(text)) return text;
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    const full = FULL[char];
    if (full === undefined) {
      out += char;
      continue;
    }
    const prev = text[i - 1];
    let j = i + 1;
    while (text[j] === ' ') j++;
    const next = text[j];
    const atEnd = next === undefined;
    let convert: boolean;
    if (char === '.') convert = isCjk(prev) && (atEnd || isCjk(next));
    else if (char === ':') convert = isCjk(prev) && !(next !== undefined && /[0-9]/.test(next));
    else convert = isCjk(prev) || isCjk(next) || (atEnd && (char === '?' || char === '!'));
    if (!convert) {
      out += char;
      continue;
    }
    out += full;
    i = j - 1; // the space after a full-width mark is not written in these languages
  }
  return out;
}

/**
 * Applies `normalizeFullWidthPunctuation` to one sentence as it streams. A
 * mark at the very end of what has arrived (and spaces after it) is held back
 * until the next character shows what it is; `finish()` settles it. The pieces
 * returned add up to exactly the normalised whole.
 */
export class StreamingPunctuation {
  private raw = '';
  private emitted = '';

  /** @returns the text that can be shown now (possibly empty). */
  push(delta: string): string {
    this.raw += delta;
    const held = /[,?!;:.] *$/.exec(this.raw)?.[0].length ?? 0;
    return this.advance(normalizeFullWidthPunctuation(this.raw.slice(0, this.raw.length - held)));
  }

  /** The sentence is complete. @returns the rest to show; `text` is then the whole normalised sentence. */
  finish(finalText?: string): string {
    if (finalText !== undefined) this.raw = finalText;
    return this.advance(normalizeFullWidthPunctuation(this.raw));
  }

  get text(): string {
    return this.emitted;
  }

  private advance(normalised: string): string {
    // Stable by construction; if it ever were not, nothing already shown is taken back.
    if (!normalised.startsWith(this.emitted)) return '';
    const piece = normalised.slice(this.emitted.length);
    this.emitted = normalised;
    return piece;
  }
}
