/**
 * The STT providers this build can use, keyed by the `sttProvider` setting.
 * The provider is NOT finally chosen (the live bake-off is pending), so
 * nothing outside this file may name one.
 *
 * To port another bake-off adapter (Speechmatics, AssemblyAI, Soniox,
 * ElevenLabs): add `providers/<id>.ts` exporting a connector factory, add the
 * id to `STT_PROVIDER_IDS` in `src/shared/settings.ts`, and add an entry here.
 */
import { sttProviderKeyId, type ProviderKeyId, type SttProviderId } from '@shared/settings';
import { PipelineError, type SessionSttProvider } from '../session/seams';
import type { ProviderConfig } from './connection';
import { createDeepgramConnector } from './providers/deepgram';
import { DEFAULT_MOCK_LOOP_MS, MockSttProvider } from './providers/mock';
import { ResilientSttProvider, type ResilientOptions } from './resilientProvider';

export type SttProviderEntry = {
  id: SttProviderId;
  label: string;
  /** False for providers that work without an API key (the mock). */
  requiresKey: boolean;
  create(cfg: ProviderConfig, resilience?: ResilientOptions): SessionSttProvider;
};

export const STT_PROVIDERS: Record<SttProviderId, SttProviderEntry> = {
  deepgram: {
    id: 'deepgram',
    label: 'Deepgram Nova-3',
    requiresKey: true,
    create: (cfg, resilience) =>
      new ResilientSttProvider(createDeepgramConnector(cfg), { label: 'Deepgram', ...resilience }),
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
