import { test } from 'node:test';
import assert from 'node:assert/strict';
import { countPhrase, keytermRecall, normalizeWords, wordErrorRate } from '../src/metrics/wer.ts';
import { parseRttm, parseSpeakerLines, speakerAgreement, speakerStats, speakerWords } from '../src/metrics/speakers.ts';
import { latencySamples, percentile, summarizeLatency, type LatencyEvent } from '../src/metrics/latency.ts';
import type { SttSegment } from '../src/stt/types.ts';

test('normalizeWords lower-cases, strips punctuation and keeps apostrophes', () => {
  assert.deepEqual(normalizeWords("Hello, World! It’s 3 o'clock — OK?"), ['hello', 'world', "it's", '3', "o'clock", 'ok']);
});

test('WER: identical text is 0', () => {
  const r = wordErrorRate('the quick brown fox', 'The quick, brown fox.');
  assert.equal(r.wer, 0);
  assert.equal(r.hits, 4);
});

test('WER counts substitutions, deletions and insertions', () => {
  // ref: the cat sat on the mat (6)   hyp: oh the cat sit on mat
  const r = wordErrorRate('the cat sat on the mat', 'oh the cat sit on mat');
  assert.equal(r.substitutions, 1);
  assert.equal(r.deletions, 1);
  assert.equal(r.insertions, 1);
  assert.equal(r.wer, 3 / 6);
});

test('WER: empty hypothesis is 100%, empty reference is null', () => {
  assert.equal(wordErrorRate('one two three', '').wer, 1);
  assert.equal(wordErrorRate('', 'extra words').wer, null);
  assert.equal(wordErrorRate('', 'extra words').insertions, 2);
});

test('countPhrase matches whole word sequences without overlap', () => {
  assert.equal(countPhrase(['a', 'a', 'a', 'a'], ['a', 'a']), 2);
  assert.equal(countPhrase(['new', 'york', 'newyork'], ['new', 'york']), 1);
});

test('key-term recall is capped per term by the reference count', () => {
  const ref = 'Kubernetes is great. Priya runs Kubernetes on Azure DevOps.';
  const hyp = 'Cooper Netties is great. Priya runs Kubernetes on Azure DevOps, Priya Priya.';
  const r = keytermRecall(['Kubernetes', 'Priya', 'Azure DevOps', 'Terraform'], hyp, ref);
  // reference occurrences: 2 + 1 + 1 + 0 = 4; found: 1 + 1 + 1 = 3
  assert.equal(r.recall, 3 / 4);
  assert.deepEqual(r.terms[0], { term: 'Kubernetes', inReference: 2, inHypothesis: 1 });
  assert.equal(r.terms[1]!.inHypothesis, 3);
});

test('key-term recall is null without a reference', () => {
  const r = keytermRecall(['Priya'], 'thanks Priya', null);
  assert.equal(r.recall, null);
  assert.deepEqual(r.terms, [{ term: 'Priya', inReference: null, inHypothesis: 1 }]);
});

test('speakerStats counts speakers and label switches', () => {
  const turns = ['A', 'A', 'B', 'A', 'C', 'C'].map((speaker) => ({ speaker }));
  assert.deepEqual(speakerStats(turns), { speakers: 3, switches: 3 });
  assert.deepEqual(speakerStats([]), { speakers: 0, switches: 0 });
});

test('parseRttm reads SPEAKER lines and sorts by onset', () => {
  const rttm = parseRttm(
    ['SPEAKER m 1 4.00 2.50 <NA> <NA> bob <NA> <NA>', '# comment', 'SPEAKER m 1 0.20 3.30 <NA> <NA> alice <NA> <NA>', 'LEXEME x'].join('\n'),
  );
  assert.deepEqual(rttm, [
    { speaker: 'alice', startMs: 200, endMs: 3500 },
    { speaker: 'bob', startMs: 4000, endMs: 6500 },
  ]);
  assert.deepEqual(speakerStats(rttm), { speakers: 2, switches: 1 });
});

test('parseSpeakerLines needs a prefix on every line', () => {
  assert.deepEqual(parseSpeakerLines('Alice: Hi there.\n\nBob: Hello: again.'), [
    { speaker: 'Alice', text: 'Hi there.' },
    { speaker: 'Bob', text: 'Hello: again.' },
  ]);
  assert.equal(parseSpeakerLines('Alice: Hi there.\nJust a plain line.'), null);
  assert.equal(parseSpeakerLines('A plain transcript.'), null);
});

const seg = (channel: number, speaker: string | null, words: [string, number, number, string?][]): SttSegment => ({
  channel,
  speaker,
  language: 'en',
  text: words.map((w) => w[0]).join(' '),
  words: words.map(([text, start, end, sp]) => (sp ? { text, start, end, speaker: sp } : { text, start, end })),
  isFinal: true,
  startMs: words[0]![1],
  endMs: words[words.length - 1]![2],
});

test('speakerWords keys by channel:speaker and counts switches at word level', () => {
  const words = speakerWords([
    seg(0, '0', [['hi', 0, 100], ['there', 100, 200]]),
    seg(0, '0', [['yes', 300, 400, '1'], ['ok', 400, 500, '0']]),
    seg(1, '0', [['remote', 600, 700]]),
  ]);
  assert.deepEqual(words.map((w) => w.speakerKey), ['0:0', '0:0', '0:1', '0:0', '1:0']);
  assert.deepEqual(speakerStats(words.map((w) => ({ speaker: w.speakerKey }))), { speakers: 3, switches: 3 });
});

test('speakerAgreement maps labels to reference speakers and scores words', () => {
  const rttm = parseRttm('SPEAKER m 1 0 1 <NA> <NA> alice <NA> <NA>\nSPEAKER m 1 1 1 <NA> <NA> bob <NA> <NA>');
  const words = speakerWords([
    seg(0, 'S1', [['a', 0, 200], ['b', 200, 400], ['c', 400, 600]]),
    seg(0, 'S2', [['d', 1100, 1300], ['e', 1300, 1500]]),
    seg(0, 'S1', [['f', 1600, 1800]]), // wrong: bob is speaking
    seg(0, 'S1', [['g', 5000, 5200]]), // outside the reference: not scored
  ]);
  const r = speakerAgreement(words, rttm);
  assert.deepEqual(r.mapping, { '0:S1': 'alice', '0:S2': 'bob' });
  assert.equal(r.scoredWords, 6);
  assert.equal(r.correctWords, 5);
});

test('percentile interpolates', () => {
  assert.equal(percentile([], 50), null);
  assert.equal(percentile([10], 95), 10);
  assert.equal(percentile([40, 10, 30, 20], 50), 25);
  assert.equal(percentile([0, 100], 95), 95);
});

const ev = (kind: 'partial' | 'final', audioSentMs: number, startMs: number, endMs: number, channel = 0): LatencyEvent => ({
  kind,
  channel,
  audioSentMs,
  startMs,
  endMs,
  hasText: true,
});

test('latency: first text, final delay and partial lag per utterance', () => {
  const s = latencySamples([
    ev('partial', 700, 200, 500), // first text 500 ms after the utterance began; 200 ms behind live
    ev('partial', 1300, 200, 1000), // 300 ms behind live
    ev('final', 2100, 200, 1500), // final 600 ms after the last word
    ev('final', 4000, 3000, 3600), // no partial: the final is the first text
  ]);
  assert.deepEqual(s.firstPartial, [500, 1000]);
  assert.deepEqual(s.final, [600, 400]);
  assert.deepEqual(s.partialLag, [200, 300]);
});

test('latency: channels are tracked separately and a late final does not steal the next partial', () => {
  const s = latencySamples([
    ev('partial', 400, 100, 300, 0),
    ev('partial', 900, 500, 800, 1),
    ev('partial', 2300, 2000, 2200, 0), // next utterance on channel 0 starts before the final for the first arrives
    ev('final', 1500, 500, 1200, 1),
    ev('final', 2400, 100, 900, 0),
    ev('final', 3500, 2000, 3000, 0),
  ]);
  // ch1: 900-500; ch0 first utterance: 400-100; ch0 second: its own partial was displaced, so the final counts
  assert.deepEqual(s.firstPartial, [400, 300, 1500]);
});

test('latency: events without text or timings are not scored', () => {
  const s = latencySamples([
    { ...ev('partial', 500, 0, 0), hasText: false },
    { ...ev('partial', 900, 0, 0), timed: false },
    { ...ev('final', 2000, 0, 0), timed: false },
  ]);
  assert.deepEqual(s, { firstPartial: [], final: [], partialLag: [] });
  const sum = summarizeLatency([ev('partial', 700, 200, 500), ev('final', 2100, 200, 1500)]);
  assert.equal(sum.firstPartialMs.median, 500);
  assert.equal(sum.finalMs.p95, 600);
});
