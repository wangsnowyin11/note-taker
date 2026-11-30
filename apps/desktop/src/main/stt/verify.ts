/**
 * Checks a speech service's API key with one real, minimal connection (M4-A).
 *
 * Every adapter's `connect` already resolves only once the service has accepted
 * the request, and rejects with `SttAuthError` when it refuses the key. So the
 * check is: connect with one channel and no key terms, send no audio, close.
 * What "accepted" means, and what it costs, differs per provider:
 *
 *   Deepgram      the key is checked in the WebSocket handshake (HTTP 401 / 403). No audio is
 *                 sent, and Deepgram bills by audio duration, so the check is free.
 *   Speechmatics  the handshake checks the key; `connect` then waits for `RecognitionStarted`,
 *                 so the start message is validated too. No audio, nothing billed.
 *   Soniox        the key is refused in a message AFTER the socket opens. `connect` waits 0.8 s
 *                 for that message: no refusal in that time counts as accepted (weaker than the others).
 *   AssemblyAI    `connect` waits for the session's `Begin`. A session is billed by connection
 *                 time, so the check costs a second or two of it; `close` sends `Terminate`.
 *   mock          has no service: nothing to verify.
 *
 * Only Deepgram has been run against the live service (docs/m4/onboarding-notes.md).
 */
import { sttProviderKeyId, type ProviderKeyId } from '@shared/settings';
import { SttAuthError, SttFatalError, type SttConnection } from './connection';
import { STT_PROVIDERS, type SttProviderEntry } from './registry';

export type VerifySttOptions = {
  /** Reads a key from secure storage. The value must never be logged. */
  getProviderKey: (id: ProviderKeyId) => string | null;
  /** Overrides the provider's URL (tests). */
  url?: string;
  /** How long to wait for the service to answer. Default 12 s. */
  timeoutMs?: number;
  /** How long to wait for a clean close before dropping the connection. Default 3 s. */
  closeTimeoutMs?: number;
};

export type VerifySttResult =
  | { ok: true }
  /** `not-needed`: this provider has no key. `no-key`: none is stored. */
  | { ok: false; code: 'not-needed' | 'no-key' | 'auth' | 'network' | 'failed'; message: string };

export async function verifySttKey(id: string, options: VerifySttOptions): Promise<VerifySttResult> {
  const entry = (STT_PROVIDERS as Record<string, SttProviderEntry | undefined>)[id];
  if (!entry) return { ok: false, code: 'failed', message: `Unknown speech service "${id}".` };
  const name = entry.label.split(' ')[0]!;
  if (!entry.requiresKey || !entry.verifyConnector) return { ok: false, code: 'not-needed', message: `${name} needs no key.` };
  const apiKey = options.getProviderKey(sttProviderKeyId(entry.id))?.trim() ?? '';
  if (!apiKey) return { ok: false, code: 'no-key', message: `No key is saved for ${name}.` };

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const connecting = entry
      .verifyConnector({ apiKey, url: options.url })
      .connect({ channels: 1, language: 'en', keyterms: [] }, { onSegment: () => {}, onProgress: () => {}, onClose: () => {} });
    // A connection that opens after the timeout must not stay open (AssemblyAI bills for it).
    let timedOut = false;
    connecting.then(
      (late) => {
        if (timedOut) late.abort();
      },
      () => {},
    );
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new Error('timed out'));
      }, options.timeoutMs ?? 12_000);
    });
    const opened = await Promise.race([connecting, timeout]);
    await closeQuickly(opened, options.closeTimeoutMs ?? 3_000);
    return { ok: true };
  } catch (err) {
    if (err instanceof SttAuthError) return { ok: false, code: 'auth', message: `${name} did not accept this key. Check that it was copied completely and is still active.` };
    if (err instanceof SttFatalError) return { ok: false, code: 'failed', message: `${name} refused the connection. ${withoutLabel(err.message, name)}` };
    return { ok: false, code: 'network', message: `${name} could not be reached, so the key was not checked. Check the internet connection and try again.` };
  } finally {
    clearTimeout(timer);
  }
}

/** A clean close (the provider is told the session is over); dropped if that takes too long. */
async function closeQuickly(conn: SttConnection, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([conn.close(), new Promise<void>((resolve) => (timer = setTimeout(resolve, timeoutMs)))]);
  } catch {
    // The answer is already known; a failed close changes nothing.
  } finally {
    clearTimeout(timer);
    conn.abort();
  }
}

function withoutLabel(message: string, name: string): string {
  const text = message.replace(new RegExp(`^${name}:\\s*`, 'i'), '').trim();
  return text ? `${text[0]!.toUpperCase()}${text.slice(1)}.`.replace(/\.\.$/, '.') : '';
}
