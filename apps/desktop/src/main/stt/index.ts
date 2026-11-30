export {
  SttAuthError,
  SttFatalError,
  fallbackLanguage,
  segmentFromWords,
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
export { perChannelConnector } from './perChannel';
export { SegmentLog, segmentLogLine } from './segmentLog';
export {
  SPEECHMATICS_URL,
  createSpeechmaticsConnector,
  parseSpeechmaticsTranscript,
  speechmaticsError,
  speechmaticsProgress,
  speechmaticsStartMessage,
} from './providers/speechmatics';
export {
  SONIOX_URL,
  SonioxStream,
  createSonioxConnector,
  sonioxError,
  sonioxStartMessage,
  sonioxTokensToWords,
  type SonioxResponse,
  type SonioxToken,
} from './providers/soniox';
export {
  ASSEMBLYAI_URL,
  assemblyaiCloseError,
  assemblyaiUrl,
  createAssemblyAiConnector,
  parseAssemblyaiTurn,
} from './providers/assemblyai';
export { verifySttKey, type VerifySttOptions, type VerifySttResult } from './verify'; // M4-A
