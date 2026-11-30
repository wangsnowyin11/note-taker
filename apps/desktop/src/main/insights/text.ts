/** Small text helpers shared by the key-points and catch-up prompts. No language is assumed. */

const CJK = /[぀-ヿ㐀-䶿一-鿿가-힯]/g;

/**
 * Roughly how many words a text is, for any language: space-separated words,
 * plus characters of scripts written without spaces at about 1.7 per word.
 */
export function wordUnits(text: string): number {
  const cjk = text.match(CJK)?.length ?? 0;
  const spaced = text.replace(CJK, ' ').split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
  return spaced + Math.ceil(cjk / 1.7);
}

/** Recognised text on one line: line breaks and control characters become spaces. */
export function oneLine(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/** Keeps text that is quoted inside a tagged block from closing or opening a tag. */
export function noTags(text: string): string {
  return text.replace(/</g, '‹').replace(/>/g, '›');
}
