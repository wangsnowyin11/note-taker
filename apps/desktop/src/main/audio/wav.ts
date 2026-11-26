/** Minimal RIFF/WAVE reading and header writing for 16 kHz mono 16-bit PCM. */
import { BYTES_PER_SAMPLE, SAMPLE_RATE } from './protocol';

export const WAV_HEADER_BYTES = 44;

export type WavInfo = {
  /** 1 = integer PCM. */
  format: number;
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
};

export type Pcm = { info: WavInfo; data: Buffer };

export class WavFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WavFormatError';
  }
}

/** The canonical 44-byte header for `dataBytes` of PCM. */
export function wavHeader(dataBytes: number, channels = 1, sampleRate = SAMPLE_RATE): Buffer {
  const size = Math.min(dataBytes, 0xffffffff - 36);
  const header = Buffer.alloc(WAV_HEADER_BYTES);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + size, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * BYTES_PER_SAMPLE, 28);
  header.writeUInt16LE(channels * BYTES_PER_SAMPLE, 32);
  header.writeUInt16LE(BYTES_PER_SAMPLE * 8, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(size, 40);
  return header;
}

export function encodeWav(pcm: Buffer, channels = 1, sampleRate = SAMPLE_RATE): Buffer {
  return Buffer.concat([wavHeader(pcm.length, channels, sampleRate), pcm]);
}

/** Parses a RIFF/WAVE buffer. Tolerates extra chunks and streamed-size headers. */
export function parseWav(buf: Buffer): Pcm {
  if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new WavFormatError('not a RIFF/WAVE file');
  }
  let info: WavInfo | null = null;
  let off = 12;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === 'fmt ') {
      if (body + 16 > buf.length) throw new WavFormatError('truncated fmt chunk');
      let format = buf.readUInt16LE(body);
      // WAVE_FORMAT_EXTENSIBLE: the real format is the first two bytes of the sub-format GUID.
      if (format === 0xfffe && size >= 26 && body + 26 <= buf.length) format = buf.readUInt16LE(body + 24);
      info = {
        format,
        channels: buf.readUInt16LE(body + 2),
        sampleRate: buf.readUInt32LE(body + 4),
        bitsPerSample: buf.readUInt16LE(body + 14),
      };
    } else if (id === 'data') {
      if (!info) throw new WavFormatError('data chunk before fmt chunk');
      // A file whose writer died before fixing the header may say 0 or 0xFFFFFFFF,
      // or less than what is really there: take the rest of the file.
      const end = size === 0 || size === 0xffffffff ? buf.length : Math.min(body + size, buf.length);
      return { info, data: buf.subarray(body, end) };
    }
    off = body + size + (size % 2);
  }
  throw new WavFormatError(info ? 'missing data chunk' : 'missing fmt chunk');
}

/**
 * Returns one mono 16 kHz 16-bit buffer per channel of the file (a stereo
 * file gives two). Throws `WavFormatError` for any other format.
 */
export function readPipelineWav(buf: Buffer, label: string): Buffer[] {
  const { info, data } = parseWav(buf);
  if (info.format !== 1 || info.sampleRate !== SAMPLE_RATE || info.bitsPerSample !== 16 || info.channels < 1 || info.channels > 2) {
    throw new WavFormatError(
      `${label}: expected 16 kHz 16-bit PCM with 1 or 2 channels, got format ${info.format}, ${info.sampleRate} Hz, ` +
        `${info.channels} channel(s), ${info.bitsPerSample}-bit. Convert with: ffmpeg -i in.wav -ac 1 -ar 16000 -c:a pcm_s16le out.wav`,
    );
  }
  if (info.channels === 1) return [data.subarray(0, data.length - (data.length % 2))];
  const frames = Math.floor(data.length / 4);
  const left = Buffer.allocUnsafe(frames * 2);
  const right = Buffer.allocUnsafe(frames * 2);
  for (let i = 0; i < frames; i++) {
    data.copy(left, i * 2, i * 4, i * 4 + 2);
    data.copy(right, i * 2, i * 4 + 2, i * 4 + 4);
  }
  return [left, right];
}
