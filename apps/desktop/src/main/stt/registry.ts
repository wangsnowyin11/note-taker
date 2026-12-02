/**
 * The STT providers this build can use, keyed by the `sttProvider` setting.
 * The provider is NOT finally chosen, so nothing outside this file may name one.
 *
 * To add a provider: add `providers/<id>.ts` exporting a connector factory,
 * add the id and its description to `src/shared/settings.ts`, and add an
 * entry here. A provider without two-channel streaming is wrapped in
 * `perChannelConnector` (one connection per channel).
 *
 * ElevenLabs (in the bake-off) is deliberately not here: its documentation
 * says speech-to-text data is retained by default and zero retention is for
 * selected enterprise customers only (read 2026-11-29).
 */
import { sttProviderKeyId, type ProviderKeyId, type SttProviderId } from '@shared/settings';
import { PipelineError, type SessionSttProvider } from '../session/seams';
import type { ProviderConfig, SttConnector } from './connection';
import { perChannelConnector } from './perChannel';
import { createAssemblyAiConnector } from './providers/assemblyai';
import { createDeepgramConnector } from './providers/deepgram';
import { DEFAULT_MOCK_LOOP_MS, MockSttProvider } from './providers/mock';
import { createSonioxConnector } from './providers/soniox';
import { createSpeechmaticsConnector } from './providers/speechmatics';
import { ResilientSttProvider, type ResilientOptions } from './resilientProvider';

export type SttProviderEntry = {
  id: SttProviderId;
  label: string;
  /** False for providers that work without an API key (the mock). */
  requiresKey: boolean;
  create(cfg: ProviderConfig, resilience?: ResilientOptions): SessionSttProvider;
  /**
   * M4-A, "verify key" hook: one plain single-channel connector, without reconnects, for checking a
   * key with a minimal real connection (`verify.ts`). Absent for a provider that has no service to reach.
   */
  verifyConnector?(cfg: ProviderConfig): SttConnector;
};

export const STT_PROVIDERS: Record<SttProviderId, SttProviderEntry> = {
  deepgram: {
    id: 'deepgram',
    label: 'Deepgram Nova-3',
    requiresKey: true,
    create: (cfg, resilience) =>
      new ResilientSttProvider(createDeepgramConnector(cfg), { label: 'Deepgram', ...resilience }),
    verifyConnector: createDeepgramConnector,
  },
  speechmatics: {
    id: 'speechmatics',
    label: 'Speechmatics Enhanced',
    requiresKey: true,
    create: (cfg, resilience) =>
      new ResilientSttProvider(createSpeechmaticsConnector(cfg), { label: 'Speechmatics', ...resilience }),
    verifyConnector: createSpeechmaticsConnector,
  },
  soniox: {
    id: 'soniox',
    label: 'Soniox stt-rt-v6',
    requiresKey: true,
    create: (cfg, resilience) =>
      new ResilientSttProvider(perChannelConnector(() => createSonioxConnector(cfg)), { label: 'Soniox', ...resilience }),
    verifyConnector: (cfg) => createSonioxConnector(cfg),
  },
  assemblyai: {
    id: 'assemblyai',
    label: 'AssemblyAI STT 3.7 Realtime',
    requiresKey: true,
    create: (cfg, resilience) =>
      new ResilientSttProvider(perChannelConnector(() => createAssemblyAiConnector(cfg)), { label: 'AssemblyAI', ...resilience }),
    verifyConnector: (cfg) => createAssemblyAiConnector(cfg),
  },
  mock: {
    id: 'mock',
    label: 'Mock (scripted captions, no network)',
    requiresKey: false,
    create: () => new MockSttProvider({ loopMs: DEFAULT_MOCK_LOOP_MS }),
  },
};

export type CreateSttOptions = {
  /** Reads a key from secure storage. The value must never be logged. */
  getProviderKey: (id: ProviderKeyId) => string | null;
  /** Overrides the provider's URL (tests). */
  url?: string;
  resilience?: ResilientOptions;
};

/**
 * Builds the configured provider. Throws `PipelineError('stt-auth')` when the
 * provider needs a key and none is stored.
 */
export function createSttProvider(id: string, options: CreateSttOptions): SessionSttProvider {
  const entry = (STT_PROVIDERS as Record<string, SttProviderEntry | undefined>)[id];
  if (!entry) throw new PipelineError('stt-failed', `Unknown speech-to-text provider "${id}".`);
  let apiKey = '';
  if (entry.requiresKey) {
    apiKey = options.getProviderKey(sttProviderKeyId(entry.id))?.trim() ?? '';
    if (!apiKey) {
      throw new PipelineError('stt-auth', `No API key is stored for ${entry.label}. Add one in Settings.`);
    }
  }
  return entry.create({ apiKey, url: options.url }, options.resilience);
}
