import { describe, expect, it } from 'vitest';
import { NumberedOutputParser } from '../src/main/translation/outputParser';

/** Feeds `text` in pieces of `size` characters and returns everything the parser reported. */
function run(count: number, text: string, size = text.length || 1) {
  const deltas: [number, string][] = [];
  const done: [number, string][] = [];
  const parser = new NumberedOutputParser(
    count,
    (index, delta) => deltas.push([index, delta]),
    (index, full) => done.push([index, full]),
  );
  for (let i = 0; i < text.length; i += size) parser.push(text.slice(i, i + size));
  const missing = parser.end();
  const streamed = Array.from({ length: count }, (_, i) => deltas.filter(([index]) => index === i).map(([, d]) => d).join(''));
  return { deltas, done, missing, streamed };
}

describe('NumberedOutputParser', () => {
  const answer = '[1] 好的，我想大家都到了。\n[2] 今天的主要议题是上线日期。\n[3] 当然，请说。';

  it('maps each numbered line to its sentence', () => {
    const { done, missing } = run(3, answer);
    expect(done).toEqual([
      [0, '好的，我想大家都到了。'],
      [1, '今天的主要议题是上线日期。'],
      [2, '当然，请说。'],
    ]);
    expect(missing).toEqual([]);
  });

  it.each([1, 2, 3, 5, 7])('gives the same result whatever the chunk size (%i characters)', (size) => {
    const { done, streamed, missing } = run(3, answer, size);
    expect(done.map(([, text]) => text)).toEqual(['好的，我想大家都到了。', '今天的主要议题是上线日期。', '当然，请说。']);
    // What was streamed for a sentence is exactly its final text: the UI never has to correct itself.
    expect(streamed).toEqual(done.map(([, text]) => text));
    expect(missing).toEqual([]);
  });

  it('streams text as soon as it is known to belong to a sentence, and never before its marker is resolved', () => {
    const deltas: [number, string][] = [];
    const parser = new NumberedOutputParser(2, (i, d) => deltas.push([i, d]), () => {});
    parser.push('[');
    parser.push('1');
    expect(deltas).toEqual([]);
    parser.push('] Hel');
    expect(deltas).toEqual([[0, 'Hel']]);
    parser.push('lo \n[2');
    expect(deltas).toEqual([[0, 'Hel'], [0, 'lo']]);
    parser.push('] World');
    expect(deltas.at(-1)).toEqual([1, 'World']);
  });

  it('drops a preamble, blank lines and a closing remark that follows no marker rule', () => {
    const { done, missing } = run(2, 'Here are the translations:\n\n[1] Eins.\n\n[2] Zwei.\n');
    expect(done).toEqual([[0, 'Eins.'], [1, 'Zwei.']]);
    expect(missing).toEqual([]);
  });

  it('reports a sentence the model skipped', () => {
    const { done, missing } = run(3, '[1] A\n[3] C');
    expect(done).toEqual([[0, 'A'], [2, 'C']]);
    expect(missing).toEqual([1]);
  });

  it('reports the second of two sentences the model merged into one line', () => {
    const { done, missing } = run(3, '[1] A and B together\n[3] C');
    expect(done.map(([i]) => i)).toEqual([0, 2]);
    expect(missing).toEqual([1]);
  });

  it('treats an empty line for a sentence as missing', () => {
    expect(run(2, '[1] \n[2] B').missing).toEqual([0]);
    expect(run(2, '[1]\n[2] B').missing).toEqual([0]);
  });

  it('reports everything missing when the answer has no markers at all', () => {
    const { done, missing, deltas } = run(2, 'Just some text\nand more');
    expect(done).toEqual([]);
    expect(deltas).toEqual([]);
    expect(missing).toEqual([0, 1]);
  });

  it('needs no marker for a single sentence, and accepts one', () => {
    expect(run(1, '只有发票部分。').done).toEqual([[0, '只有发票部分。']]);
    expect(run(1, '[1] 只有发票部分。', 2).done).toEqual([[0, '只有发票部分。']]);
    expect(run(1, '').missing).toEqual([0]);
  });

  it('keeps bracketed numbers inside a translation as text', () => {
    const { done } = run(2, '[1] See item [2] in the list\n[2] Version [10] is out');
    expect(done).toEqual([[0, 'See item [2] in the list'], [1, 'Version [10] is out']]);
  });

  it('ignores a marker that is out of range or repeated', () => {
    const { done, missing } = run(2, '[1] A\n[1] A again\n[7] stray\n[2] B');
    // "[7] stray" is not one of ours: it is a continuation line of sentence 1.
    expect(done).toEqual([[0, 'A [7] stray'], [1, 'B']]);
    expect(missing).toEqual([]);
  });

  it('joins a translation the model wrapped over two lines: a space for spaced scripts, nothing for Chinese', () => {
    expect(run(2, '[1] first part\nsecond part\n[2] B').done[0]).toEqual([0, 'first part second part']);
    expect(run(2, '[1] 第一部分，\n第二部分。\n[2] B').done[0]).toEqual([0, '第一部分，第二部分。']);
  });

  it('accepts markers in any order', () => {
    const { done, missing } = run(3, '[2] B\n[1] A\n[3] C');
    expect(done).toEqual([[1, 'B'], [0, 'A'], [2, 'C']]);
    expect(missing).toEqual([]);
  });

  it('handles Windows line endings and trailing spaces', () => {
    expect(run(2, '[1] A  \r\n[2] B \r\n', 3).done).toEqual([[0, 'A'], [1, 'B']]);
  });

  it('says which sentences are complete while the answer is still coming', () => {
    const parser = new NumberedOutputParser(2, () => {}, () => {});
    parser.push('[1] A\n[2] B so far');
    expect(parser.isDone(0)).toBe(true);
    expect(parser.isDone(1)).toBe(false);
  });
});
