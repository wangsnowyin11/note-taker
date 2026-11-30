import { describe, expect, it } from 'vitest';
import { FakeLlmClient } from '../src/main/llm/fakeClient';
import { translationSystemPrompt } from '../src/main/translation/prompt';
import { normalizeFullWidthPunctuation, StreamingPunctuation, usesFullWidthPunctuation } from '../src/main/translation/punctuation';
import { translateItems, type TranslationItem } from '../src/main/translation/translateItems';

describe('full-width punctuation for Chinese and Japanese targets (M2-D-04)', () => {
  it.each([
    ['如果我们把它拆开呢?', '如果我们把它拆开呢？'],
    ['由于供应商合同尚未签署,我们需要把发布推迟到第二季度。', '由于供应商合同尚未签署，我们需要把发布推迟到第二季度。'],
    ['他们的法务团队周五发回了新一轮意见, 主要是关于数据保留的.', '他们的法务团队周五发回了新一轮意见，主要是关于数据保留的。'],
    ['太好了!', '太好了！'],
    ['先看 Jira, 然后再说', '先看 Jira，然后再说'],
    ['我们用 Jira?', '我们用 Jira？'],
    ['所以决定是: 报表先上线; 开票推迟。', '所以决定是：报表先上线；开票推迟。'],
    ['来週の火曜日までにお願いします.', '来週の火曜日までにお願いします。'],
  ])('%s -> %s', (input, expected) => {
    expect(normalizeFullWidthPunctuation(input)).toBe(expected);
    expect(normalizeFullWidthPunctuation(expected)).toBe(expected); // idempotent
  });

  it.each([
    'p99 延迟从 3,000 ms 降到了 1.5 s',
    '打开 config.yaml 和 a.b.c 看看',
    '时间是 10:30，比例是 3:1',
    '会议定在:10:30',
    '他说 "Wait, what? No!" 然后走了',
    '访问 example.com/path?x=1&y=2 即可',
    '联系 Dr. Smith 或 J. Doe',
    '版本 v2.1.0, build 4,512 已发布',
    '运行 npm run test:e2e 即可',
    '等等...',
    'Okay, sure. Fine!',
    '',
  ])('leaves Latin text, numbers, code and names alone: %s', (text) => {
    // The comma between Latin words and digits stays; only marks that punctuate CJK text change.
    const out = normalizeFullWidthPunctuation(text);
    expect(out.replace(/[，。？！：；]/g, '')).toBe(text.replace(/[，。？！：；]/g, '').replace(/, (?=[一-鿿])/g, ''));
    for (const keep of ['3,000', '1.5', 'config.yaml', 'a.b.c', '10:30', '3:1', 'Wait, what? No!', 'example.com/path?x=1&y=2', 'Dr. Smith', 'J. Doe', 'v2.1.0', '4,512', 'test:e2e', '...', 'Okay, sure. Fine!']) {
      if (text.includes(keep)) expect(out).toContain(keep);
    }
  });

  it('applies to Chinese and Japanese targets only', () => {
    expect(['zh-Hans', 'zh-Hant', 'ZH', 'ja', 'yue'].map(usesFullWidthPunctuation)).toEqual([true, true, true, true, true]);
    expect(['en', 'ko', 'de', 'es'].map(usesFullWidthPunctuation)).toEqual([false, false, false, false]);
    expect(translationSystemPrompt('en', 'zh-Hans')).toContain('full-width punctuation');
    expect(translationSystemPrompt('en', 'ja')).toContain('full-width punctuation');
    expect(translationSystemPrompt('zh-Hans', 'en')).not.toContain('full-width');
    expect(translationSystemPrompt('en', 'ko')).not.toContain('full-width');
  });

  it.each([1, 2, 3, 5, 8])('streams to exactly the normalised text, never taking back what was shown (%i characters at a time)', (size) => {
    for (const text of ['如果我们把它拆开呢?', '合同还没签, 我们得等. 好吗?', '先看 Jira, 然后 p99 从 3,000 ms 降到 1.5 s, 对吧?', '时间是 10:30, 文件是 a.txt.', 'Okay, sure.']) {
      const stream = new StreamingPunctuation();
      let shown = '';
      for (let i = 0; i < text.length; i += size) {
        const piece = stream.push(text.slice(i, i + size));
        shown += piece;
        // What is on screen is always the start of the final text.
        expect(normalizeFullWidthPunctuation(text).startsWith(shown)).toBe(true);
      }
      shown += stream.finish(text);
      expect(shown).toBe(normalizeFullWidthPunctuation(text));
      expect(stream.text).toBe(shown);
    }
  });

  async function translate(targetLang: string, answer: string, count = 1) {
    const items: TranslationItem[] = Array.from({ length: count }, (_, i) => ({ utterance: { id: `u${i + 1}`, turnId: 't', startMs: i, endMs: i + 1, text: `Sentence ${i + 1}.` }, speaker: 'A' }));
    const deltas: Record<string, string> = {};
    const done: Record<string, string> = {};
    const chunks: string[] = [];
    for (let i = 0; i < answer.length; i += 3) chunks.push(answer.slice(i, i + 3));
    await translateItems({
      llm: new FakeLlmClient(() => ({ chunks })),
      model: 'm',
      sourceLang: 'en',
      targetLang,
      items,
      context: [],
      glossary: [],
      onDelta: (item, delta) => (deltas[item.utterance.id] = (deltas[item.utterance.id] ?? '') + delta),
      onDone: (item, text) => (done[item.utterance.id] = text),
      onReset: () => {},
    });
    return { deltas, done };
  }

  it('a one-sentence answer with a half-width mark is stored and streamed with the full-width one', async () => {
    const { deltas, done } = await translate('zh-Hans', '如果我们把它拆开呢?');
    expect(done).toEqual({ u1: '如果我们把它拆开呢？' });
    expect(deltas).toEqual(done);
  });

  it('works per sentence in a numbered answer, and leaves other target languages untouched', async () => {
    const zh = await translate('zh-Hans', '[1] 合同还没签,我们得等.\n[2] 用 Jira 跟踪, 好吗?', 2);
    expect(zh.done).toEqual({ u1: '合同还没签，我们得等。', u2: '用 Jira 跟踪，好吗？' });
    expect(zh.deltas).toEqual(zh.done);
    const en = await translate('en', '[1] Wait, what?\n[2] Fine.', 2);
    expect(en.done).toEqual({ u1: 'Wait, what?', u2: 'Fine.' });
  });
});
