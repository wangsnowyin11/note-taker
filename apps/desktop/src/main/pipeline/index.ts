/**
 * WORKSTREAM D PLUGS IN HERE.
 *
 * Return a `PipelineFactory` whose three methods build the real components:
 *
 *   createAudioSource  -> src/main/audio   (client for native/audio-helper, stream protocol v1;
 *                                           binary path from `deps.platform.paths.audioHelperBinary()`)
 *   createSttProvider  -> src/main/stt     (adapter for the chosen provider; key from
 *                                           `deps.settings.getProviderKey(sttProviderKeyId(...))`)
 *   createAssembler    -> src/main/pipeline (TranscriptAssembler, TECH_DESIGN 3.3)
 *
 * While this returns null, `session.start` ends in the `pipeline-unavailable`
 * error state and only replay mode produces captions.
 */
import type { Platform } from '../platform';
import type { PipelineFactory } from '../session/seams';
import type { SettingsStore } from '../settings/settingsStore';
import type { Store } from '../store';

export type PipelineDeps = {
  platform: Platform;
  settings: SettingsStore;
  store: Store;
};

export function createPipelineFactory(_deps: PipelineDeps): PipelineFactory | null {
  return null;
}
