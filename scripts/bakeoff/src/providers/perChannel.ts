import type { LangCode, SttStartOptions } from '../stt/types.ts';
import { BaseProvider, type BakeoffProvider, type ProviderInfo } from './base.ts';

/**
 * Runs one single-channel session per audio channel for providers that have
 * no multichannel streaming, and re-tags their segments with the channel.
 */
export class PerChannelProvider extends BaseProvider {
  readonly info: ProviderInfo;
  readonly supportedLanguages: readonly LangCode[];
  readonly supportsAutoDetect: boolean;
  private sessions: BakeoffProvider[] = [];
  private readonly make: () => BakeoffProvider;

  constructor(make: () => BakeoffProvider) {
    super();
    this.make = make;
    const probe = make();
    this.info = probe.info;
    this.supportedLanguages = probe.supportedLanguages;
    this.supportsAutoDetect = probe.supportsAutoDetect;
  }

  async start(opts: SttStartOptions): Promise<void> {
    this.sessions = [];
    for (let ch = 0; ch < opts.channels; ch++) {
      const s = this.make();
      s.on('partial', (seg) => this.emitSegment({ ...seg, channel: ch }));
      s.on('final', (seg) => this.emitSegment({ ...seg, channel: ch }));
      s.onError((err) => this.emitError(new Error(`[channel ${ch}] ${err.message}`)));
      s.onRaw((msg) => this.emitRaw({ channel: ch, msg }));
      this.sessions.push(s);
    }
    try {
      await Promise.all(this.sessions.map((s) => s.start({ ...opts, channels: 1 })));
    } catch (err) {
      await Promise.allSettled(this.sessions.map((s) => s.stop()));
      throw err;
    }
  }

  pushAudio(channel: number, pcm: Buffer): void {
    this.sessions[channel]?.pushAudio(0, pcm);
  }

  async stop(): Promise<void> {
    await Promise.allSettled(this.sessions.map((s) => s.stop()));
  }
}
