/**
 * Language codes (docs/TECH_DESIGN.md section 8.1).
 *
 * Rule: no component may assume English. The literal `'en'` appears in the
 * app only as DEFAULT_MEETING_SOURCE_LANG below.
 */

/** BCP-47 language code, e.g. `en`, `zh-Hans`. */
export type LangCode = string;

/** A meeting's source-language setting: one fixed language, or per-segment detection. */
export type SourceLangSetting = LangCode | 'auto';

/** Default of the "my language" setting (PRD decision 2). */
export const DEFAULT_PREFERRED_LANG: LangCode = 'zh-Hans';

/** Default of the meeting source-language setting (P0). */
export const DEFAULT_MEETING_SOURCE_LANG: SourceLangSetting = 'en';

/**
 * Whether two codes name the same language for the purpose of "does this turn
 * need a translate button". Compares case-insensitively and exactly otherwise:
 * `zh-Hans` and `zh-Hant` are different, `EN` and `en` are the same.
 */
export function sameLang(a: LangCode, b: LangCode): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** Loose structural check for a BCP-47 tag; not a registry lookup. */
export function isLangCode(value: unknown): value is LangCode {
  return typeof value === 'string' && /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(value);
}
