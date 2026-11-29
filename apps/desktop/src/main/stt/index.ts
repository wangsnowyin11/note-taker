export {
  SttAuthError,
  SttFatalError,
  fallbackLanguage,
  type ConnectionHandlers,
  type ProviderConfig,
  type SttConnection,
  type SttConnector,
} from './connection';
export { STT_PROVIDERS, createSttProvider, type CreateSttOptions, type SttProviderEntry } from './registry';
export { ResilientSttProvider, toPipelineError, type ResilientOptions } from './resilientProvider';
export {
  DEEPGRAM_URL,
  createDeepgramConnector,
  deepgramProgress,
  deepgramUrl,
  interleave,
  parseDeepgramResults,
} from './providers/deepgram';
export {
  DEFAULT_MOCK_LOOP_MS,
  DEFAULT_MOCK_SCRIPT,
  OVERLAP_MOCK_LOOP_MS,
  OVERLAP_MOCK_SCRIPT,
  MockSttProvider,
  scriptToEvents,
  type MockEvent,
  type MockLine,
  type MockProviderOptions,
} from './providers/mock';
