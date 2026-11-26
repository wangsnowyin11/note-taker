/** WebSocket helpers shared by the provider adapters. */
import WebSocket from 'ws';
import { SttAuthError, SttFatalError } from './connection';

/**
 * Opens a WebSocket and resolves once it is open. A rejected handshake becomes
 * an error carrying the HTTP status and never the request headers:
 * 401 / 403 -> `SttAuthError`; other 4xx except 408 and 429 -> `SttFatalError`;
 * everything else is a plain (retryable) error.
 */
export function openSocket(
  url: string,
  headers: Record<string, string>,
  label: string,
  /**
   * Attached before the connection opens: some providers send their first
   * message in the same packet as the handshake response, and a listener
   * added after `open` would miss it.
   */
  onMessage: (data: WebSocket.RawData, isBinary: boolean) => void,
  handshakeTimeoutMs = 15_000,
): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers, handshakeTimeout: handshakeTimeoutMs, perMessageDeflate: false });
    ws.on('message', onMessage);
    const fail = (err: Error): void => {
      ws.removeAllListeners();
      ws.on('error', () => {});
      try {
        ws.terminate();
      } catch {
        // Already closed.
      }
      reject(err);
    };
    ws.once('open', () => {
      ws.removeAllListeners('error');
      ws.removeAllListeners('unexpected-response');
      resolve(ws);
    });
    ws.once('unexpected-response', (_req, res) => {
      const status = res.statusCode ?? 0;
      res.resume();
      const message = `${label}: connection rejected with HTTP ${status}`;
      if (status === 401 || status === 403) fail(new SttAuthError(`${message} (the API key was not accepted)`));
      else if (status >= 400 && status < 500 && status !== 408 && status !== 429) fail(new SttFatalError(message));
      else fail(new Error(message));
    });
    ws.once('error', (err) => fail(new Error(`${label}: connection failed: ${err.message}`)));
  });
}

/** Resolves when the socket closes, or after `timeoutMs` (then terminates it). */
export function waitForClose(ws: WebSocket, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    if (ws.readyState === WebSocket.CLOSED) return resolve();
    const timer = setTimeout(() => {
      try {
        ws.terminate();
      } catch {
        // Already closed.
      }
      resolve();
    }, timeoutMs);
    ws.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export function parseJson(data: WebSocket.RawData): unknown {
  try {
    return JSON.parse(data.toString());
  } catch {
    return null;
  }
}

export function isOpen(ws: WebSocket | null): ws is WebSocket {
  return ws !== null && ws.readyState === WebSocket.OPEN;
}
