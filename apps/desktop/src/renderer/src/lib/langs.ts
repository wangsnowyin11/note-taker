/**
 * Language choices offered in Settings. These are data: the selects render
 * whatever is listed here plus the currently stored value, so adding a
 * language is a one-line change and nothing tests for a particular code.
 */
import {
  DEFAULT_MEETING_SOURCE_LANG,
  DEFAULT_PREFERRED_LANG,
  canonicalLang,
  type LangCode,
  type SourceLangSetting,
} from '@shared/index';

/** "My language" choices. The default comes first. */
export const PREFERRED_LANG_CHOICES: readonly LangCode[] = [
  DEFAULT_PREFERRED_LANG,
  'zh-Hant',
  'ja',
  'ko',
  'es',
  'fr',
  'de',
  'pt',
  'en',
];

/**
 * Source languages a meeting can be started with. P0 offers the default only
 * (PRD 7, Language); later phases extend this list, ideally from the STT
 * provider's declared `supportedLanguages`.
 */
export const SOURCE_LANG_CHOICES: readonly SourceLangSetting[] = [DEFAULT_MEETING_SOURCE_LANG];

/** The listed choices, plus the stored value when it is not among them. */
export function withCurrent<T extends string>(choices: readonly T[], current: T): T[] {
  return choices.some((choice) => canonicalLang(choice) === canonicalLang(current)) ? [...choices] : [...choices, current];
}

/** A language's name in the app's language and in its own, e.g. "Chinese (Simplified) · 简体中文". */
export function langLabel(code: SourceLangSetting): string {
  if (code === 'auto') return 'Detect automatically';
  const english = displayName('en', code);
  const own = displayName(code, code);
  if (!english) return code;
  return own && own !== english ? `${english} · ${own}` : english;
}

function displayName(locale: string, code: string): string | null {
  try {
    return new Intl.DisplayNames([locale], { type: 'language' }).of(code) ?? null;
  } catch {
    return null;
  }
}

/**
 * Short label for the translate button: the language a click switches to.
 * A language written in Han, kana or Hangul shows the first character of its
 * own name ("中", "日", "한"); any other shows its code ("EN", "ES"), which is
 * easier to recognise than a single letter.
 */
export function langBadge(code: LangCode): string {
  const primary = code.split('-')[0]!;
  const own = displayName(code, primary);
  const first = own ? [...own][0]! : '';
  if (/[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff]/.test(first)) return first;
  return primary.slice(0, 3).toUpperCase();
}

/** A language's name in the app's language only, for sentences like "Show this turn in …". */
export function langName(code: LangCode): string {
  return displayName('en', code) ?? code;
}
