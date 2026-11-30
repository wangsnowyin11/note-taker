import { describe, expect, it } from 'vitest';
import { canonicalLang, isLangCode, sameLang } from '../src/shared/lang';

describe('sameLang: is this text already in that language, for a reader', () => {
  it.each([
    // The same code, in any case and with either separator.
    ['en', 'en', true],
    ['EN', 'en', true],
    ['zh-Hans', 'ZH-hans', true],
    ['zh_Hans', 'zh-Hans', true],
    [' zh-Hans ', 'zh-Hans', true],
    // An unspecified script or region is compatible (M3-D-01).
    ['zh', 'zh-Hans', true],
    ['zh', 'zh-Hant', true],
    ['zh', 'zh-CN', true],
    ['en-US', 'en', true],
    ['en', 'en-GB', true],
    ['pt', 'pt-BR', true],
    // A region is not a difference for reading.
    ['en-US', 'en-GB', true],
    ['pt-BR', 'pt-PT', true],
    ['es-419', 'es-ES', true],
    ['zh-Hans-CN', 'zh-Hans-SG', true],
    // A script is, when both sides say one.
    ['zh-Hans', 'zh-Hant', false],
    ['zh-Hant-HK', 'zh-Hans', false],
    ['sr-Latn', 'sr-Cyrl', false],
    ['sr', 'sr-Cyrl', true],
    ['en-Latn', 'en', true],
    // For Chinese the region says the script when none is given.
    ['zh-TW', 'zh-Hant', true],
    ['zh-HK', 'zh-Hant', true],
    ['zh-TW', 'zh-Hans', false],
    ['zh-CN', 'zh-Hans', true],
    ['zh-CN', 'zh-TW', false],
    ['zh-SG', 'zh-Hant', false],
    ['zh-Hant-CN', 'zh-Hant', true], // an explicit script wins over the region
    // Mandarin is Chinese; three-letter codes of two-letter languages.
    ['cmn', 'zh', true],
    ['cmn', 'zh-Hans', true],
    ['cmn-Hans-CN', 'zh-Hans', true],
    ['cmn-Hant', 'zh-Hans', false],
    ['zho', 'zh-Hans', true],
    ['eng', 'en-US', true],
    ['jpn', 'ja', true],
    ['fra', 'fre', true],
    ['deu', 'de-AT', true],
    // Other Chinese languages keep their own code.
    ['yue', 'zh', false],
    ['yue-Hant', 'zh-Hant', false],
    // Different languages.
    ['en', 'zh-Hans', false],
    ['ja', 'zh', false],
    ['es', 'pt', false],
    ['und', 'en', false],
    ['und', 'UND', true],
    // Extensions and private use do not describe the language.
    ['en-u-ca-gregory', 'en', true],
    ['zh-x-hant', 'zh-Hans', true],
  ])('%s and %s: %s', (a, b, same) => {
    expect(sameLang(a, b)).toBe(same);
    expect(sameLang(b, a)).toBe(same);
  });

  it('accepts every code the old exact rule accepted (backward compatible)', () => {
    for (const code of ['en', 'zh-Hans', 'zh-Hant', 'ja', 'ko', 'es', 'fr', 'de', 'pt', 'und', 'en-US', 'cmn']) {
      expect(sameLang(code, code)).toBe(true);
      expect(sameLang(code, code.toUpperCase())).toBe(true);
    }
  });
});

describe('canonicalLang: one spelling per code, nothing else changed', () => {
  it.each([
    ['zh_hans', 'zh-Hans'],
    ['ZH-HANS', 'zh-Hans'],
    ['en-us', 'en-US'],
    ['EN', 'en'],
    ['zh-hant-tw', 'zh-Hant-TW'],
    ['es-419', 'es-419'],
    ['cmn', 'cmn'],
    ['zh', 'zh'],
  ])('%s -> %s', (code, canonical) => {
    expect(canonicalLang(code)).toBe(canonical);
    expect(isLangCode(canonical)).toBe(true);
  });

  it('keeps apart what sameLang calls compatible', () => {
    expect(canonicalLang('zh')).not.toBe(canonicalLang('zh-Hans'));
    expect(canonicalLang('en')).not.toBe(canonicalLang('en-US'));
  });
});
