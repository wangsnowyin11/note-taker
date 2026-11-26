import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deepgramUrl, interleave, parseDeepgramResults } from '../src/providers/deepgram.ts';
import { parseSpeechmaticsTranscript, speechmaticsStartMessage } from '../src/providers/speechmatics.ts';
import { assemblyaiUrl, parseAssemblyaiTurn } from '../src/providers/assemblyai.ts';
import { SonioxAssembler, sonioxStartMessage, sonioxTokensToWords } from '../src/providers/soniox.ts';
import { ElevenLabsAssembler, elevenlabsUrl } from '../src/providers/elevenlabs.ts';
import { DEFAULT_PROVIDER_IDS, PROVIDERS } from '../src/providers/registry.ts';

const opts = { channels: 1 as const, language: 'en', keyterms: ['Kubernetes', 'Azure DevOps'] };

test('registry: five real providers plus the mock, each with an env var', () => {
  assert.deepEqual(DEFAULT_PROVIDER_IDS, ['deepgram', 'speechmatics', 'assemblyai', 'soniox', 'elevenlabs']);
  for (const p of PROVIDERS) {
    const instance = p.create('test-key', {});
    assert.ok(instance.supportedLanguages.includes('en'), p.info.id);
    assert.equal(typeof instance.supportsAutoDetect, 'boolean');
  }
});

test('deepgram: URL carries model, PCM format, diarization, opt-out and repeated keyterms', () => {
  const q = new URL(deepgramUrl('wss://x/v1/listen', { ...opts, channels: 2 })).searchParams;
  assert.equal(q.get('model'), 'nova-3');
  assert.equal(q.get('encoding'), 'linear16');
  assert.equal(q.get('sample_rate'), '16000');
  assert.equal(q.get('channels'), '2');
  assert.equal(q.get('multichannel'), 'true');
  assert.equal(q.get('diarize_model'), 'latest');
  assert.equal(q.get('interim_results'), 'true');
  assert.equal(q.get('mip_opt_out'), 'true');
  assert.deepEqual(q.getAll('keyterm'), ['Kubernetes', 'Azure DevOps']);
  assert.equal(new URL(deepgramUrl('wss://x', { ...opts, language: 'auto' })).searchParams.get('language'), 'multi');
});

test('deepgram: Results message becomes a segment in milliseconds', () => {
  const msg = {
    type: 'Results',
    channel_index: [1, 2],
    start: 1.0,
    duration: 1.5,
    is_final: true,
    speech_final: true,
    channel: {
      alternatives: [
        {
          transcript: 'Hello there, Priya.',
          words: [
            { word: 'hello', punctuated_word: 'Hello', start: 1.04, end: 1.36, speaker: 0 },
            { word: 'there', punctuated_word: 'there,', start: 1.36, end: 1.6, speaker: 0 },
            { word: 'priya', punctuated_word: 'Priya.', start: 1.7, end: 2.2, speaker: 1 },
          ],
        },
      ],
    },
  };
  const seg = parseDeepgramResults(msg, 'en')!;
  assert.equal(seg.channel, 1);
  assert.equal(seg.isFinal, true);
  assert.equal(seg.text, 'Hello there, Priya.');
  assert.equal(seg.speaker, '0');
  assert.equal(seg.language, 'en');
  assert.deepEqual(seg.words[2], { text: 'Priya.', start: 1700, end: 2200, speaker: '1' });
  assert.equal(seg.startMs, 1040);
  assert.equal(seg.endMs, 2200);
  assert.equal(parseDeepgramResults({ ...msg, is_final: false }, 'en')!.isFinal, false);
  assert.equal(parseDeepgramResults({ type: 'Results', channel: { alternatives: [{ transcript: '', words: [] }] } }, 'en'), null);
  assert.equal(parseDeepgramResults({ type: 'UtteranceEnd' }, 'en'), null);
});

test('deepgram: per-word language is used in auto mode', () => {
  const seg = parseDeepgramResults(
    { type: 'Results', is_final: true, channel: { alternatives: [{ transcript: 'hola', words: [{ word: 'hola', start: 0, end: 0.3, language: 'es' }] }] } },
    'auto',
  )!;
  assert.equal(seg.language, 'es');
});

test('deepgram: interleave pairs samples L R L R', () => {
  const a = Buffer.from([1, 2, 3, 4]);
  const b = Buffer.from([9, 8, 7, 6]);
  assert.deepEqual([...interleave(a, b)], [1, 2, 9, 8, 3, 4, 7, 6]);
});

test('speechmatics: start message for one channel, two channels and auto language', () => {
  const one = speechmaticsStartMessage({ ...opts, keyterms: ['Kubernetes', 'one two three four five six seven'] }) as any;
  assert.deepEqual(one.audio_format, { type: 'raw', encoding: 'pcm_s16le', sample_rate: 16000 });
  assert.equal(one.transcription_config.model, 'enhanced');
  assert.equal(one.transcription_config.diarization, 'speaker');
  assert.equal(one.transcription_config.enable_partials, true);
  assert.deepEqual(one.transcription_config.additional_vocab, [{ content: 'Kubernetes' }]);

  const two = speechmaticsStartMessage({ ...opts, channels: 2 }) as any;
  assert.equal(two.transcription_config.diarization, 'channel_and_speaker');
  assert.deepEqual(two.transcription_config.channel_diarization_labels, ['ch0', 'ch1']);

  const auto = speechmaticsStartMessage({ ...opts, language: 'auto' }) as any;
  assert.equal(auto.transcription_config.model, 'melia-1');
  assert.equal(auto.transcription_config.language, 'multi');
  assert.equal(auto.transcription_config.additional_vocab, undefined);
  assert.equal(auto.transcription_config.max_delay, undefined);
});

test('speechmatics: transcript results become words with attached punctuation', () => {
  const msg = {
    message: 'AddTranscript',
    channel: 'ch1',
    metadata: { start_time: 0.5, end_time: 1.4, transcript: 'Hello, world. ' },
    results: [
      { type: 'word', start_time: 0.5, end_time: 0.9, alternatives: [{ content: 'Hello', confidence: 1, speaker: 'S1' }] },
      { type: 'punctuation', start_time: 0.9, end_time: 0.9, attaches_to: 'previous', alternatives: [{ content: ',' }] },
      { type: 'word', start_time: 1.0, end_time: 1.4, alternatives: [{ content: 'world', speaker: 'UU' }] },
      { type: 'punctuation', start_time: 1.4, end_time: 1.4, is_eos: true, alternatives: [{ content: '.' }] },
    ],
  };
  const seg = parseSpeechmaticsTranscript(msg, 'en')!;
  assert.equal(seg.text, 'Hello, world.');
  assert.equal(seg.channel, 1);
  assert.equal(seg.isFinal, true);
  assert.equal(seg.speaker, 'S1');
  assert.deepEqual(seg.words, [
    { text: 'Hello,', start: 500, end: 900, speaker: 'S1' },
    { text: 'world.', start: 1000, end: 1400 },
  ]);
  assert.equal(parseSpeechmaticsTranscript({ ...msg, message: 'AddPartialTranscript' }, 'en')!.isFinal, false);
  assert.equal(parseSpeechmaticsTranscript({ message: 'AddTranscript', results: [] }, 'en'), null);
});

test('assemblyai: URL carries model, diarization, language and bounded keyterms', () => {
  const long = 'x'.repeat(51);
  const q = new URL(assemblyaiUrl('wss://x/v3/ws', { ...opts, keyterms: ['Priya', long] })).searchParams;
  assert.equal(q.get('speech_model'), 'assemblyai-stt-3-7-realtime');
  assert.equal(q.get('speaker_labels'), 'true');
  assert.equal(q.get('encoding'), 'pcm_s16le');
  assert.equal(q.get('language_codes'), '["en"]');
  assert.equal(q.get('keyterms_prompt'), '["Priya"]');
  const auto = new URL(assemblyaiUrl('wss://x', { ...opts, language: 'auto' })).searchParams;
  assert.equal(auto.get('language_detection'), 'true');
  assert.equal(auto.get('language_codes'), null);
});

test('assemblyai: Turn message becomes a partial or final; placeholder speakers are dropped', () => {
  const turn = {
    type: 'Turn',
    turn_order: 3,
    end_of_turn: false,
    transcript: 'thanks priya',
    words: [
      { text: 'thanks', start: 7200, end: 7600, word_is_final: true },
      { text: 'priya', start: 7600, end: 8100, word_is_final: false },
    ],
    speaker_label: 'PENDING',
  };
  const partial = parseAssemblyaiTurn(turn, 'en')!;
  assert.equal(partial.isFinal, false);
  assert.equal(partial.speaker, null);
  assert.equal(partial.startMs, 7200);
  const final = parseAssemblyaiTurn({ ...turn, end_of_turn: true, transcript: 'Thanks, Priya.', speaker_label: 'B', language_code: 'en' }, 'auto')!;
  assert.equal(final.isFinal, true);
  assert.equal(final.speaker, 'B');
  assert.equal(final.text, 'Thanks, Priya.');
  assert.equal(final.words[0]!.speaker, 'B');
  assert.equal(final.language, 'en');
  assert.equal(parseAssemblyaiTurn({ type: 'Turn', transcript: '', words: [] }, 'en'), null);
});

test('soniox: start message', () => {
  const m = sonioxStartMessage(opts) as any;
  assert.equal(m.model, 'stt-rt-v6');
  assert.equal(m.audio_format, 'pcm_s16le');
  assert.equal(m.enable_speaker_diarization, true);
  assert.deepEqual(m.language_hints, ['en']);
  assert.deepEqual(m.context, { terms: ['Kubernetes', 'Azure DevOps'] });
  assert.equal(m.api_key, undefined, 'the key goes in the Authorization header, never in the message');
  assert.equal((sonioxStartMessage({ ...opts, language: 'auto' }) as any).language_hints, undefined);
});

test('soniox: sub-word tokens join into words', () => {
  const words = sonioxTokensToWords([
    { text: 'Kub', start_ms: 100, end_ms: 200, speaker: '1' },
    { text: 'ernetes', start_ms: 200, end_ms: 500, speaker: '1' },
    { text: ' is', start_ms: 520, end_ms: 600, speaker: '1' },
    { text: ' great', start_ms: 620, end_ms: 900, speaker: '1' },
    { text: '.', start_ms: 900, end_ms: 900, speaker: '1' },
    { text: '<end>' },
  ]);
  assert.deepEqual(words, [
    { text: 'Kubernetes', start: 100, end: 500, speaker: '1' },
    { text: 'is', start: 520, end: 600, speaker: '1' },
    { text: 'great.', start: 620, end: 900, speaker: '1' },
  ]);
});

test('soniox: final tokens accumulate, non-final are replaced, <end> closes the utterance', () => {
  const a = new SonioxAssembler('auto');
  const f = (text: string, s: number, e: number, speaker = '1') => ({ text, start_ms: s, end_ms: e, is_final: true, speaker, language: 'en' });
  const n = (text: string, s: number, e: number, speaker = '1') => ({ text, start_ms: s, end_ms: e, is_final: false, speaker });

  let out = a.push({ tokens: [n('Hel', 0, 100), n('lo', 100, 200)] });
  assert.deepEqual(out.map((s) => [s.isFinal, s.text]), [[false, 'Hello']]);

  out = a.push({ tokens: [f('Hello', 0, 200), n(' word', 250, 400)] });
  assert.deepEqual(out.map((s) => [s.isFinal, s.text]), [[false, 'Hello word']]);

  out = a.push({ tokens: [f(' world', 250, 450), { text: '<end>', is_final: true }, n(' Next', 900, 1000, '2')] });
  assert.deepEqual(out.map((s) => [s.isFinal, s.text, s.speaker, s.language]), [
    [true, 'Hello world', '1', 'en'],
    [false, 'Next', '2', 'und'],
  ]);

  // A speaker change in final tokens closes the previous utterance; `finished` flushes the rest.
  out = a.push({ tokens: [f(' Next', 900, 1000, '2'), f(' Mine', 1100, 1300, '1')] });
  assert.deepEqual(out.map((s) => [s.isFinal, s.text]), [[true, 'Next'], [false, 'Mine']]);
  out = a.push({ tokens: [], finished: true });
  assert.deepEqual(out.map((s) => [s.isFinal, s.text, s.startMs, s.endMs]), [[true, 'Mine', 1100, 1300]]);
});

test('elevenlabs: URL', () => {
  const q = new URL(elevenlabsUrl('wss://x/realtime', opts)).searchParams;
  assert.equal(q.get('model_id'), 'scribe_v3_live');
  assert.equal(q.get('audio_format'), 'pcm_16000');
  assert.equal(q.get('diarize'), 'true');
  assert.equal(q.get('include_timestamps'), 'true');
  assert.equal(q.get('language_code'), 'en');
  assert.deepEqual(q.getAll('keyterms'), ['Kubernetes', 'Azure DevOps']);
  const auto = new URL(elevenlabsUrl('wss://x', { ...opts, language: 'auto' })).searchParams;
  assert.equal(auto.get('language_code'), null);
  assert.equal(auto.get('multilang_mode'), 'true');
});

test('elevenlabs: the diarized transcript is the final; merges apply to later words; flush covers stragglers', () => {
  const a = new ElevenLabsAssembler('en');
  const w = (text: string, start: number, end: number, speaker_id: string) => ({ text, start, end, type: 'word', speaker_id });
  const space = { text: ' ', start: 0, end: 0, type: 'spacing' };

  assert.deepEqual(a.push({ message_type: 'partial_transcript', text: 'Good mor' }).map((s) => [s.isFinal, s.text, s.words.length]), [[false, 'Good mor', 0]]);
  assert.deepEqual(a.push({ message_type: 'committed_transcript', segment_index: 0, text: 'Good morning.' }), []);
  assert.deepEqual(
    a.push({ message_type: 'committed_transcript_with_timestamps', segment_index: 0, text: 'Good morning.', language_code: 'en', words: [w('Good', 0.2, 0.4, 'speaker_0'), space, w('morning.', 0.4, 0.8, 'speaker_0')] }),
    [],
  );
  assert.equal(a.pendingCount, 1);
  let out = a.push({ message_type: 'diarized_transcript', segment_index: 0, text: 'Good morning.', words: [w('Good', 0.2, 0.4, 'speaker_1'), space, w('morning.', 0.4, 0.8, 'speaker_1')] });
  assert.equal(out.length, 1);
  assert.equal(out[0]!.isFinal, true);
  assert.equal(out[0]!.speaker, 'speaker_1');
  assert.deepEqual(out[0]!.words[1], { text: 'morning.', start: 400, end: 800, speaker: 'speaker_1' });
  assert.equal(a.pendingCount, 0);

  a.push({ message_type: 'speakers_merged', from_speaker_id: 'speaker_1', to_speaker_id: 'speaker_0' });
  out = a.push({ message_type: 'diarized_transcript', segment_index: 1, text: 'Sure.', words: [w('Sure.', 4.0, 4.3, 'speaker_1')] });
  assert.equal(out[0]!.speaker, 'speaker_0');

  a.push({ message_type: 'committed_transcript_with_timestamps', segment_index: 2, text: 'Bye.', words: [w('Bye.', 6, 6.4, 'speaker_0')] });
  out = a.flush();
  assert.deepEqual(out.map((s) => [s.isFinal, s.text, s.startMs]), [[true, 'Bye.', 6000]]);
});
