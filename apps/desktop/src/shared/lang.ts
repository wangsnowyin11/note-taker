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
 * Whether two codes name the same language for a reader: "is this turn already
 * in the user's language", so it needs no translate button and no translation.
 * Also used wherever two tags from different sources must be recognised as one
 * language (a speech provider that says `en`, then `en-US`).
 *
 * The rule:
 * 1. Case and separators do not matter (`ZH_hans` is `zh-Hans`).
 * 2. The primary language must be the same. ISO 639-2/3 three-letter codes of
 *    languages that have a two-letter code are that language (`eng` is `en`),
 *    and Mandarin is Chinese (`cmn`, `zho`, `chi` are `zh`). Other Chinese
 *    languages with their own code (`yue`, `wuu`, ...) stay different.
 * 3. The script must not contradict: when both sides say which script they are
 *    written in and the scripts differ, they are different (`zh-Hans` and
 *    `zh-Hant`, `sr-Latn` and `sr-Cyrl`). A side that does not say is
 *    compatible with either (`zh` matches `zh-Hans` and `zh-Hant`). For
 *    Chinese the region says the script when no script is given (`zh-TW`,
 *    `zh-HK`, `zh-MO` are Traditional; `zh-CN`, `zh-SG`, `zh-MY` Simplified).
 * 4. Nothing else matters: region (`en-US` and `en-GB`), variants, extensions.
 *
 * Because an unspecified script matches both, this is not an equivalence
 * (`zh` matches `zh-Hans` and `zh-Hant`, which do not match each other): do
 * not use it to build keys. Stored rows are keyed by the code as written; to
 * ask "is this the very same setting or key" compare `canonicalLang` values.
 */
export function sameLang(a: LangCode, b: LangCode): boolean {
  const x = parseLang(a);
  const y = parseLang(b);
  if (x.language !== y.language) return false;
  return x.script === null || y.script === null || x.script === y.script;
}

/**
 * The code in its conventional spelling, nothing else changed: `zh_hans` and
 * `ZH-HANS` give `zh-Hans`, `en-us` gives `en-US`. Two codes with the same
 * canonical form are the same code.
 */
export function canonicalLang(code: LangCode): LangCode {
  return code
    .trim()
    .split(/[-_]/)
    .map((part, i) => {
      if (i === 0) return part.toLowerCase();
      if (/^[A-Za-z]{4}$/.test(part)) return part[0]!.toUpperCase() + part.slice(1).toLowerCase();
      if (/^[A-Za-z]{2}$/.test(part)) return part.toUpperCase();
      return part.toLowerCase();
    })
    .join('-');
}

/** Three-letter codes of languages that are normally written with a two-letter one (ISO 639-2 B and T, 639-3). */
const PRIMARY_ALIASES: Readonly<Record<string, string>> = {
  cmn: 'zh', zho: 'zh', chi: 'zh',
  eng: 'en', jpn: 'ja', kor: 'ko', spa: 'es', fra: 'fr', fre: 'fr', deu: 'de', ger: 'de', por: 'pt', ita: 'it',
  rus: 'ru', ara: 'ar', hin: 'hi', nld: 'nl', dut: 'nl', tur: 'tr', pol: 'pl', vie: 'vi', tha: 'th', ind: 'id',
  ukr: 'uk', swe: 'sv', dan: 'da', fin: 'fi', nor: 'no', heb: 'he', ell: 'el', gre: 'el', ces: 'cs', cze: 'cs',
  ron: 'ro', rum: 'ro', hun: 'hu', msa: 'ms', may: 'ms', cat: 'ca', bul: 'bg', hrv: 'hr', slk: 'sk', slo: 'sk',
  fas: 'fa', per: 'fa', ben: 'bn', tam: 'ta', urd: 'ur', fil: 'tl', tgl: 'tl',
  // Codes that were replaced.
  iw: 'he', in: 'id',
};

/** For Chinese without a script subtag, the script its region writes. */
const CHINESE_REGION_SCRIPT: Readonly<Record<string, string>> = { tw: 'hant', hk: 'hant', mo: 'hant', cn: 'hans', sg: 'hans', my: 'hans' };

function parseLang(code: LangCode): { language: string; script: string | null } {
  const [first = '', ...rest] = code.trim().toLowerCase().split(/[-_]/);
  const language = PRIMARY_ALIASES[first] ?? first;
  let script: string | null = null;
  let region: string | null = null;
  for (const part of rest) {
    if (part.length === 1) break; // extension or private use: nothing after it describes the language
    if (script === null && region === null && /^[a-z]{4}$/.test(part)) script = part;
    else if (region === null && /^([a-z]{2}|\d{3})$/.test(part)) region = part;
  }
  if (script === null && language === 'zh' && region !== null) script = CHINESE_REGION_SCRIPT[region] ?? null;
  return { language, script };
}

/** Loose structural check for a BCP-47 tag; not a registry lookup. */
export function isLangCode(value: unknown): value is LangCode {
  return typeof value === 'string' && /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(value);
}
