/**
 * Keeps a session's raw audio as `ch0.wav` / `ch1.wav` (TECH_DESIGN 3.7,
 * "Raw audio"): 16 kHz mono 16-bit PCM, the format replay and the bake-off
 * harness read. Used only when the user turned `keepRawAudio` on.
 *
 * Crash safety: each file starts with a valid header and the header's sizes
 * are rewritten every `syncEveryMs` of audio. If the app dies, the file is a
 * valid WAV whose header is at most that much audio short; the samples after
 * it are still in the file and readers that take "the rest of the file"
 * (ours do) recover them.
 */
import { closeSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { createLogger } from '../log';
import type { AudioFrame } from '../session/seams';
import { BYTES_PER_MS } from './protocol';
import { WAV_HEADER_BYTES, wavHeader } from './wav';

const log = createLogger('raw-audio');

type ChannelFile = { fd: number; path: string; dataBytes: number; syncedBytes: number; pending: Buffer[]; pendingBytes: number };

export type RawAudioWriterOptions = {
  /** How much audio may be written between two header updates. Default 1000 ms. */
  syncEveryMs?: number;
};

export class RawAudioWriter {
  private readonly files = new Map<number, ChannelFile>();
  private readonly syncBytes: number;
  private closed = false;
  private failed = false;

  constructor(
    private readonly dir: string,
    options: RawAudioWriterOptions = {},
  ) {
    this.syncBytes = Math.max(1, options.syncEveryMs ?? 1000) * BYTES_PER_MS;
  }

  /** Appends one frame to its channel's file, creating the directory and file on first use. */
  write(frame: Pick<AudioFrame, 'channel' | 'pcm'>): void {
    if (this.closed || this.failed) return;
    if (frame.channel !== 0 && frame.channel !== 1) return;
    try {
      const file = this.files.get(frame.channel) ?? this.open(frame.channel);
      file.pending.push(frame.pcm);
      file.pendingBytes += frame.pcm.length;
      if (file.dataBytes + file.pendingBytes - file.syncedBytes >= this.syncBytes) this.sync(file);
    } catch (err) {
      // Keeping audio is a debug aid: a full disk must not end the meeting.
      this.failed = true;
      log.error('could not write raw audio; no more audio will be kept for this session', err);
      this.closeFiles();
    }
  }

  /** Writes what is pending and finalizes the headers. Safe to call twice. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const file of this.files.values()) {
      try {
        this.sync(file);
      } catch (err) {
        log.error(`could not finalize ${file.path}`, err);
      }
    }
    this.closeFiles();
  }

  private open(channel: number): ChannelFile {
    mkdirSync(this.dir, { recursive: true });
    const path = join(this.dir, `ch${channel}.wav`);
    const fd = openSync(path, 'w');
    writeSync(fd, wavHeader(0), 0, WAV_HEADER_BYTES, 0);
    const file: ChannelFile = { fd, path, dataBytes: 0, syncedBytes: 0, pending: [], pendingBytes: 0 };
    this.files.set(channel, file);
    return file;
  }

  /** Appends the pending samples, then makes the header describe everything written so far. */
  private sync(file: ChannelFile): void {
    if (file.pendingBytes > 0) {
      const data = Buffer.concat(file.pending, file.pendingBytes);
      writeSync(file.fd, data, 0, data.length, WAV_HEADER_BYTES + file.dataBytes);
      file.dataBytes += data.length;
      file.pending = [];
      file.pendingBytes = 0;
    }
    if (file.syncedBytes !== file.dataBytes) {
      writeSync(file.fd, wavHeader(file.dataBytes), 0, WAV_HEADER_BYTES, 0);
      file.syncedBytes = file.dataBytes;
    }
  }

  private closeFiles(): void {
    for (const file of this.files.values()) {
      try {
        closeSync(file.fd);
      } catch {
        // Already closed.
      }
    }
    this.files.clear();
  }
}
