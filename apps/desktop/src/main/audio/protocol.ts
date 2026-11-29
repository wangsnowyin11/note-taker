/**
 * Decoder for the audio helper's stream protocol v1
 * (native/audio-helper/README.md, "Stream protocol").
 *
 *   offset 0  2 bytes  magic "AH"
 *   offset 2  1 byte   version (1)
 *   offset 3  1 byte   channel: 0 mic, 1 system audio, 255 JSON event
 *   offset 4  u32 LE   timestampMs of the first sample
 *   offset 8  u32 LE   payloadLen
 *   offset 12          payload
 */
import type { AudioFrame, AudioSourceEvent } from '../session/seams';

export const PROTOCOL_VERSION = 1;
export const HEADER_BYTES = 12;
export const EVENT_CHANNEL = 255;
export const SAMPLE_RATE = 16_000;
export const BYTES_PER_SAMPLE = 2;
export const FRAME_MS = 20;
/** 20 ms of 16 kHz mono 16-bit PCM. */
export const FRAME_BYTES = (SAMPLE_RATE * BYTES_PER_SAMPLE * FRAME_MS) / 1000;
/** Bytes of one channel per millisecond. */
export const BYTES_PER_MS = (SAMPLE_RATE * BYTES_PER_SAMPLE) / 1000;

/** No legitimate frame is anywhere near this; a larger length means the stream is corrupt. */
const MAX_PAYLOAD_BYTES = 1 << 20;

export type DecodedItem =
  | { kind: 'audio'; frame: AudioFrame }
  | { kind: 'event'; timestampMs: number; event: AudioSourceEvent };

export class ProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProtocolError';
  }
}

/**
 * Incremental decoder: feed it stdout chunks of any size, in order. A frame
 * split across chunks (even inside its header) is completed by a later chunk.
 * Throws `ProtocolError` on a corrupt stream; the decoder must not be used
 * after that.
 */
export class StreamDecoder {
  private pending: Buffer = Buffer.alloc(0);

  /** Bytes received that do not form a complete frame yet. */
  get bufferedBytes(): number {
    return this.pending.length;
  }

  push(chunk: Buffer): DecodedItem[] {
    let buf = this.pending.length === 0 ? chunk : Buffer.concat([this.pending, chunk]);
    const out: DecodedItem[] = [];
    while (buf.length >= HEADER_BYTES) {
      if (buf[0] !== 0x41 || buf[1] !== 0x48) throw new ProtocolError('bad frame magic');
      if (buf[2] !== PROTOCOL_VERSION) throw new ProtocolError(`unsupported protocol version ${buf[2]}`);
      const channel = buf[3]!;
      const timestampMs = buf.readUInt32LE(4);
      const len = buf.readUInt32LE(8);
      if (len > MAX_PAYLOAD_BYTES) throw new ProtocolError(`implausible payload length ${len}`);
      if (buf.length < HEADER_BYTES + len) break;
      const payload = buf.subarray(HEADER_BYTES, HEADER_BYTES + len);
      buf = buf.subarray(HEADER_BYTES + len);
      if (channel === EVENT_CHANNEL) {
        const event = parseEvent(payload);
        if (event) out.push({ kind: 'event', timestampMs, event });
      } else if (channel === 0 || channel === 1) {
        // Copied: the frame may be kept (reconnect buffer) long after the chunk is gone.
        out.push({ kind: 'audio', frame: { channel, timestampMs, pcm: Buffer.from(payload) } });
      }
      // Any other channel id: skip, as the protocol asks.
    }
    // Copy the tail so a large chunk is not kept alive by a few leftover bytes.
    this.pending = buf.length === 0 ? Buffer.alloc(0) : Buffer.from(buf);
    return out;
  }
}

function parseEvent(payload: Buffer): AudioSourceEvent | null {
  try {
    const value: unknown = JSON.parse(payload.toString('utf8'));
    if (value && typeof value === 'object' && typeof (value as { event?: unknown }).event === 'string') {
      return value as AudioSourceEvent;
    }
  } catch {
    // A malformed event must not end the audio stream.
  }
  return null;
}

/** Encodes one frame. Used by tests and the fake helper; the real encoder is the Swift helper. */
export function encodeFrame(channel: number, timestampMs: number, payload: Buffer): Buffer {
  const header = Buffer.alloc(HEADER_BYTES);
  header[0] = 0x41;
  header[1] = 0x48;
  header[2] = PROTOCOL_VERSION;
  header[3] = channel;
  header.writeUInt32LE(timestampMs >>> 0, 4);
  header.writeUInt32LE(payload.length, 8);
  return Buffer.concat([header, payload]);
}

export function encodeEvent(timestampMs: number, event: AudioSourceEvent): Buffer {
  return encodeFrame(EVENT_CHANNEL, timestampMs, Buffer.from(JSON.stringify(event), 'utf8'));
}
