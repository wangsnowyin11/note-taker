/**
 * Text helpers for the caption view. They look at characters, never at a
 * language code, so they hold for any source language.
 */

/** Han, kana, CJK punctuation and full-width forms: scripts written without spaces between sentences. */
const UNSPACED = /[⺀-ヿ㐀-鿿豈-﫿＀-￯]/;

/** What goes between two consecutive sentences of a turn. */
export function sentenceSeparator(previous: string, next: string): string {
  if (previous === '' || next === '') return '';
  const last = previous.at(-1)!;
  const first = next[0]!;
  if (/\s/.test(last) || /\s/.test(first)) return '';
  return UNSPACED.test(last) || UNSPACED.test(first) ? '' : ' ';
}

/** Width of a text in "narrow character" units: full-width characters count double. */
function textUnits(text: string): number {
  let units = 0;
  for (const char of text) units += UNSPACED.test(char) ? 2 : 1;
  return units;
}

/** At zoom 1; `lib/captionZoom.ts` scales both and writes them to the CSS variables. */
export const CAPTION_FONT_PX = 17;
export const CAPTION_LINE_PX = 28;
/** Header (label + time), plus the row's vertical padding. Must match styles.css. */
export const TURN_CHROME_PX = 24 + 20;

/**
 * Height guess for a turn that has not been measured yet, so the scroll bar of
 * a long transcript is roughly right before rows are rendered.
 */
export function estimateTurnHeight(texts: readonly string[], textWidthPx: number, zoom = 1): number {
  const units = texts.reduce((sum, text) => sum + textUnits(text) + 1, 0);
  // An average Latin letter is about half an em wide in the system font.
  const unitsPerLine = Math.max(10, Math.floor(textWidthPx / (CAPTION_FONT_PX * zoom * 0.5)));
  const lines = Math.max(1, Math.ceil(units / unitsPerLine));
  return TURN_CHROME_PX + lines * Math.round(CAPTION_LINE_PX * zoom);
}
