import { readFileSync, existsSync, statSync, readdirSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';

export const SAMPLE_RATE = 16_000;
export const BYTES_PER_SAMPLE = 2;
export const FRAME_MS = 20;
/** 20 ms of 16 kHz mono 16-bit PCM. */
export const FRAME_BYTES = (SAMPLE_RATE * BYTES_PER_SAMPLE * FRAME_MS) / 1000;

export type WavInfo = {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  /** 1 = integer PCM */
  format: number;
};

export type Pcm = {
  info: WavInfo;
  /** Raw sample data (little-endian). */
  data: Buffer;
  durationMs: number;
};

export class WavFormatError extends Error {}

/** Parses a RIFF/WAVE buffer. Tolerates extra chunks (LIST, fact, ...). */
export function parseWav(buf: Buffer): Pcm {
  if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new WavFormatError('not a RIFF/WAVE file');
  }
  let info: WavInfo | null = null;
  let data: Buffer | null = null;
  let off = 12;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === 'fmt ') {
      if (body + 16 > buf.length) throw new WavFormatError('truncated fmt chunk');
      let format = buf.readUInt16LE(body);
      // WAVE_FORMAT_EXTENSIBLE: real format is the first two bytes of the sub-format GUID.
      if (format === 0xfffe && size >= 26) format = buf.readUInt16LE(body + 24);
      info = {
        format,
        channels: buf.readUInt16LE(body + 2),
        sampleRate: buf.readUInt32LE(body + 4),
        bitsPerSample: buf.readUInt16LE(body + 14),
      };
    } else if (id === 'data') {
      // Streamed WAVs may carry 0 or 0xFFFFFFFF as size: take the rest of the file.
      const end = size === 0 || size === 0xffffffff ? buf.length : Math.min(body + size, buf.length);
      data = buf.subarray(body, end);
      break;
    }
    off = body + size + (size % 2);
  }
  if (!info) throw new WavFormatError('missing fmt chunk');
  if (!data) throw new WavFormatError('missing data chunk');
  const bytesPerSecond = info.sampleRate * info.channels * (info.bitsPerSample / 8);
  return { info, data, durationMs: bytesPerSecond > 0 ? (data.length / bytesPerSecond) * 1000 : 0 };
}

/** Throws unless the audio is 16 kHz mono 16-bit integer PCM. */
export function assertBakeoffFormat(pcm: Pcm, label: string): void {
  const { format, sampleRate, channels, bitsPerSample } = pcm.info;
  if (format !== 1 || sampleRate !== SAMPLE_RATE || channels !== 1 || bitsPerSample !== 16) {
    throw new WavFormatError(
      `${label}: expected 16 kHz mono 16-bit PCM, got format=${format} ${sampleRate} Hz, ` +
        `${channels} channel(s), ${bitsPerSample}-bit. Convert with: ` +
        `ffmpeg -i in.wav -ac 1 -ar 16000 -c:a pcm_s16le out.wav`,
    );
  }
}

export function readBakeoffWav(path: string): Pcm {
  const pcm = parseWav(readFileSync(path));
  assertBakeoffFormat(pcm, path);
  return pcm;
}

/** Builds a WAV file in memory (used by tests and synthetic fixtures). */
export function encodeWav(samples: Int16Array, sampleRate = SAMPLE_RATE, channels = 1): Buffer {
  const data = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

/**
 * Splits PCM into fixed-size frames. The last frame is zero-padded so every
 * frame is exactly `frameBytes` long.
 */
export function* frames(data: Buffer, frameBytes = FRAME_BYTES): Generator<Buffer> {
  for (let off = 0; off < data.length; off += frameBytes) {
    const slice = data.subarray(off, off + frameBytes);
    if (slice.length === frameBytes) {
      yield slice;
    } else {
      const padded = Buffer.alloc(frameBytes);
      slice.copy(padded);
      yield padded;
    }
  }
}

export function frameCount(dataBytes: number, frameBytes = FRAME_BYTES): number {
  return Math.ceil(dataBytes / frameBytes);
}

export type Recording = {
  /** Used for result folders and to find `<name>.ref.txt` / `<name>.ref.rttm`. */
  name: string;
  /** One path per channel: [mono] or [ch0 (mic), ch1 (system)]. */
  channelPaths: string[];
  /** Directories searched for reference files, in order. */
  refDirs: string[];
};

/**
 * Resolves `--audio`:
 *  - a `.wav` file            -> one mono recording named after the file
 *  - a dir with ch0.wav[+ch1] -> one recording named after the dir
 *  - any other dir            -> every recording directly inside it
 */
export function resolveRecordings(input: string): Recording[] {
  const path = resolve(input);
  if (!existsSync(path)) throw new Error(`--audio: no such file or directory: ${input}`);
  if (statSync(path).isFile()) {
    if (extname(path).toLowerCase() !== '.wav') throw new Error(`--audio: not a .wav file: ${input}`);
    return [{ name: basename(path, extname(path)), channelPaths: [path], refDirs: [dirname(path)] }];
  }
  const ch0 = join(path, 'ch0.wav');
  if (existsSync(ch0)) {
    const ch1 = join(path, 'ch1.wav');
    return [
      {
        name: basename(path),
        channelPaths: existsSync(ch1) ? [ch0, ch1] : [ch0],
        refDirs: [path, dirname(path)],
      },
    ];
  }
  const out: Recording[] = [];
  for (const entry of readdirSync(path).sort()) {
    if (entry.startsWith('.')) continue;
    const child = join(path, entry);
    const st = statSync(child);
    if (st.isDirectory() && existsSync(join(child, 'ch0.wav'))) out.push(...resolveRecordings(child));
    else if (st.isFile() && extname(entry).toLowerCase() === '.wav') out.push(...resolveRecordings(child));
  }
  if (out.length === 0) {
    throw new Error(`--audio: no recordings in ${input} (expected <name>.wav, or <name>/ch0.wav [+ ch1.wav])`);
  }
  return out;
}

export type LoadedRecording = Recording & {
  /** PCM per channel, padded with silence to the same length. */
  channels: Buffer[];
  durationMs: number;
};

export function loadRecording(rec: Recording): LoadedRecording {
  const pcms = rec.channelPaths.map((p) => readBakeoffWav(p));
  const maxLen = Math.max(...pcms.map((p) => p.data.length));
  const channels = pcms.map((p) => {
    if (p.data.length === maxLen) return p.data;
    const padded = Buffer.alloc(maxLen);
    p.data.copy(padded);
    return padded;
  });
  return { ...rec, channels, durationMs: (maxLen / (SAMPLE_RATE * BYTES_PER_SAMPLE)) * 1000 };
}
