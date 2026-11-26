import type { BakeoffProvider, ProviderInfo } from './base.ts';
import { PerChannelProvider } from './perChannel.ts';
import { DeepgramProvider, DEEPGRAM_INFO } from './deepgram.ts';
import { SpeechmaticsProvider, SPEECHMATICS_INFO } from './speechmatics.ts';
import { AssemblyAiProvider, ASSEMBLYAI_INFO } from './assemblyai.ts';
import { SonioxProvider, SONIOX_INFO } from './soniox.ts';
import { ElevenLabsProvider, ELEVENLABS_INFO } from './elevenlabs.ts';
import { MockProvider, MOCK_INFO, loadMockEvents } from './mock.ts';

export type ProviderEntry = {
  info: ProviderInfo;
  /** `apiKey` is '' for providers that need none. */
  create(apiKey: string, opts: { mockLog?: string }): BakeoffProvider;
};

export const PROVIDERS: ProviderEntry[] = [
  { info: DEEPGRAM_INFO, create: (apiKey) => new DeepgramProvider({ apiKey }) },
  { info: SPEECHMATICS_INFO, create: (apiKey) => new SpeechmaticsProvider({ apiKey }) },
  { info: ASSEMBLYAI_INFO, create: (apiKey) => new PerChannelProvider(() => new AssemblyAiProvider({ apiKey })) },
  { info: SONIOX_INFO, create: (apiKey) => new PerChannelProvider(() => new SonioxProvider({ apiKey })) },
  { info: ELEVENLABS_INFO, create: (apiKey) => new PerChannelProvider(() => new ElevenLabsProvider({ apiKey })) },
  { info: MOCK_INFO, create: (_k, opts) => new MockProvider(opts.mockLog ? loadMockEvents(opts.mockLog) : undefined) },
];

/** Real providers, i.e. everything except the mock. */
export const DEFAULT_PROVIDER_IDS = PROVIDERS.filter((p) => p.info.envVar !== null).map((p) => p.info.id);

export function findProvider(id: string): ProviderEntry | undefined {
  return PROVIDERS.find((p) => p.info.id === id);
}
