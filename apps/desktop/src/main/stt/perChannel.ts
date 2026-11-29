/**
 * For providers without two-channel streaming: one single-channel connection
 * per audio channel, presented as one connection. Segments and progress are
 * re-tagged with the channel they came from; speaker ids stay per channel,
 * which is what `makeSpeakerKey(channel, id)` expects.
 *
 * The pair lives and dies together: if either connection drops, the other is
 * aborted and the drop is reported once, so `ResilientSttProvider` reconnects
 * both and replays each channel's buffered audio.
 */
import type { SttStartOptions } from '@shared/stt';
import { worstError, type ConnectionHandlers, type SttConnection, type SttConnector } from './connection';

export function perChannelConnector(make: () => SttConnector): SttConnector {
  const probe = make();
  return {
    supportedLanguages: probe.supportedLanguages,
    supportsAutoDetect: probe.supportsAutoDetect,
    async connect(opts: SttStartOptions, handlers: ConnectionHandlers): Promise<SttConnection> {
      let dropped: Error | null = null;
      let live: SttConnection[] | null = null;
      let over = false;
      const abortAll = (conns: readonly SttConnection[]): void => {
        for (const conn of conns) conn.abort();
      };

      const attempts = await Promise.allSettled(
        Array.from({ length: opts.channels }, (_, channel) =>
          make().connect(
            { ...opts, channels: 1 },
            {
              onSegment: (segment) => {
                if (!over) handlers.onSegment({ ...segment, channel });
              },
              onProgress: (_channel, upToMs) => {
                if (!over) handlers.onProgress(channel, upToMs);
              },
              onClose: (reason) => {
                if (over || dropped) return;
                dropped = reason;
                if (!live) return; // still connecting: handled below
                over = true;
                abortAll(live);
                handlers.onClose(reason);
              },
            },
          ),
        ),
      );

      const opened = attempts.flatMap((a) => (a.status === 'fulfilled' ? [a.value] : []));
      const failures = attempts.flatMap((a) => (a.status === 'rejected' ? [a.reason as unknown] : []));
      if (dropped) failures.push(dropped);
      if (failures.length > 0) {
        // Never leave half a pair open (some providers bill for connection time).
        over = true;
        abortAll(opened);
        throw worstError(failures);
      }
      live = opened;

      return {
        send: (channel, pcm) => live?.[channel]?.send(0, pcm),
        async close() {
          await Promise.allSettled(opened.map((conn) => conn.close()));
          over = true;
        },
        abort() {
          over = true;
          abortAll(opened);
        },
      };
    },
  };
}
