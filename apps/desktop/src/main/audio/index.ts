export { FileAudioSource, loadChannels, type FileAudioSourceOptions } from './fileAudioSource';
export {
  HelperAudioSource,
  LevelMeter,
  errorForExit,
  helperArgs,
  type HelperAudioSourceOptions,
  type SpawnFn,
} from './helperAudioSource';
export {
  BYTES_PER_MS,
  BYTES_PER_SAMPLE,
  FRAME_BYTES,
  FRAME_MS,
  SAMPLE_RATE,
  ProtocolError,
  StreamDecoder,
  encodeEvent,
  encodeFrame,
  type DecodedItem,
} from './protocol';
export { RawAudioWriter, type RawAudioWriterOptions } from './rawAudioWriter';
export { WavFormatError, encodeWav, parseWav, readPipelineWav, wavHeader } from './wav';
