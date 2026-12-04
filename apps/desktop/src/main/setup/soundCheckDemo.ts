/**
 * The sound check in demo mode (M4-D-03). The demo speech service cannot hear:
 * it plays prepared text. During a sound check that text is the sample's own
 * sentences, timed like the spoken sample, so the screen shows the words the
 * user hears instead of an unrelated conversation. Nothing about the demo
 * service itself changes: this wraps the pipeline factory and hands the same
 * `MockSttProvider` another script, for the sound-check session only.
 */
import type { PipelineFactory } from '../session/seams';
import { MockSttProvider, scriptToEvents, type MockLine } from '../stt';
import { SOUND_CHECK_TEXT } from './sample';

/** The sample's sentences, each starting about when the system voice reaches it. */
export const SOUND_CHECK_LINES: readonly MockLine[] = (() => {
  const sentences = SOUND_CHECK_TEXT.match(/[^.!?]+[.!?]/g)?.map((s) => s.trim()) ?? [SOUND_CHECK_TEXT];
  let startMs = 300;
  return sentences.map((text) => {
    const line: MockLine = { channel: 1, speaker: '0', language: 'en', startMs, text };
    // The mock "speaks" at 70 ms per character plus 60 ms between words; the next sentence follows a short breath later.
    startMs += text.length * 70 + text.split(/\s+/).length * 60 + 350;
    return line;
  });
})();

export function withSoundCheckDemo(factory: PipelineFactory, check: { starting: () => boolean; provider: () => string }): PipelineFactory {
  return {
    createAssembler: (ctx) => factory.createAssembler(ctx),
    createAudioSource: (ctx) => factory.createAudioSource(ctx),
    createSttProvider: (ctx) =>
      check.starting() && check.provider() === 'mock' ? new MockSttProvider({ events: scriptToEvents(SOUND_CHECK_LINES) }) : factory.createSttProvider(ctx),
  };
}
