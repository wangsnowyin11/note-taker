/**
 * The live pipeline (workstream D): a `PipelineFactory` whose three methods
 * build the real components:
 *
 *   createAudioSource  -> src/main/audio   (client for native/audio-helper, stream protocol v1;
 *                                           binary path from `deps.platform.paths.audioHelperBinary()`)
 *   createSttProvider  -> src/main/stt     (adapter for the chosen provider; key from
 *                                           `deps.settings.getProviderKey(sttProviderKeyId(...))`)
 *   createAssembler    -> src/main/pipeline (TranscriptAssembler, TECH_DESIGN 3.3)
 *
 * Live as of M1-D: `session.start` runs audio helper -> STT provider ->
 * TranscriptAssembler -> contract events.
 */
import { FileAudioSource, FRAME_MS, HelperAudioSource } from '../audio';
import { createLogger } from '../log';
import type { Platform } from '../platform';
import type { AudioSource, PipelineFactory, SessionContext } from '../session/seams';
import type { SettingsStore } from '../settings/settingsStore';
import type { Store } from '../store';
import { planKeyterms } from '@shared/glossary';
import { createSttProvider } from '../stt';
import { LiveTranscriptAssembler } from './assembler';

export { LiveTranscriptAssembler, type AssemblerOptions } from './assembler';
export { recordReplayLog, type RecordReplayOptions, type RecordReplayResult } from './recordReplay';

const log = createLogger('pipeline');

export type PipelineDeps = {
  platform: Platform;
  settings: SettingsStore;
  store: Store;
};

/** Development overrides. None of them is needed for a normal session. */
export type PipelineOptions = {
  /**
   * Play this recording (a directory with `ch0.wav` [+ `ch1.wav`], or one WAV)
   * instead of capturing audio. No microphone and no macOS permission needed.
   */
  audioFile?: string | null;
  /** Playback speed of `audioFile`; 1 = real time (default). */
  audioFileSpeed?: number | null;
  /** Use this provider instead of the `sttProvider` setting. */
  sttProvider?: string | null;
  /** Override the provider's WebSocket URL. */
  sttUrl?: string | null;
};

/** `NOTE_TAKER_AUDIO_FILE`, `NOTE_TAKER_AUDIO_SPEED`, `NOTE_TAKER_STT_PROVIDER`, `NOTE_TAKER_STT_URL`. */
export function pipelineOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): PipelineOptions {
  return {
    audioFile: env.NOTE_TAKER_AUDIO_FILE || null,
    audioFileSpeed: env.NOTE_TAKER_AUDIO_SPEED ? Number(env.NOTE_TAKER_AUDIO_SPEED) : null,
    sttProvider: env.NOTE_TAKER_STT_PROVIDER || null,
    sttUrl: env.NOTE_TAKER_STT_URL || null,
  };
}

export function createPipelineFactory(
  deps: PipelineDeps,
  options: PipelineOptions = pipelineOptionsFromEnv(),
): PipelineFactory {
  // The assembler measures its timeouts on the audio timeline. The session
  // wiring (LiveSource) hands the same context object to all three factory
  // methods, which is how a session's audio source finds its assembler.
  const assemblers = new WeakMap<SessionContext, LiveTranscriptAssembler>();

  return {
    createAudioSource(ctx): AudioSource {
      let source: AudioSource;
      if (options.audioFile) {
        log.info(`audio comes from a recording (${options.audioFile}), not from capture`);
        source = new FileAudioSource({ path: options.audioFile, speed: options.audioFileSpeed ?? 1, atEnd: 'silence' });
      } else {
        source = new HelperAudioSource({ binary: () => deps.platform.paths.audioHelperBinary() });
      }
      source.onFrame((frame) => assemblers.get(ctx)?.advance(frame.timestampMs + FRAME_MS));
      return source;
    },

    createSttProvider() {
      const id = options.sttProvider ?? deps.settings.get().sttProvider;
      log.info(`speech-to-text provider: ${id}`);
      const provider = createSttProvider(id, {
        getProviderKey: (keyId) => deps.settings.getProviderKey(keyId),
        url: options.sttUrl ?? undefined,
      });
      // M4 glossary: the session's key terms, cut to what this provider documents it accepts.
      const start = provider.start.bind(provider);
      provider.start = (opts) => {
        const plan = planKeyterms(id, opts.keyterms);
        if (opts.keyterms.length > 0) {
          log.info(
            `key terms: ${plan.terms.length} of ${opts.keyterms.length} sent to ${id}` +
              (plan.overLimit ? `, ${plan.overLimit} over its limit (${plan.limit})` : '') +
              (plan.unusable ? `, ${plan.unusable} it cannot take` : ''),
          );
        }
        return start({ ...opts, keyterms: plan.terms });
      };
      return provider;
    },

    createAssembler(ctx) {
      const assembler = new LiveTranscriptAssembler({ meetingId: ctx.meetingId, scenario: ctx.scenario });
      assemblers.set(ctx, assembler);
      return assembler;
    },
  };
}
