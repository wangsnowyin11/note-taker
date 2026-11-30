/** The speech-key check (M4-A): one real, minimal connection, here against a local fake of each provider. */
import type { IncomingMessage } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { STT_PROVIDER_IDS } from '@shared/settings';
import { STT_PROVIDERS, verifySttKey } from '../src/main/stt';

type Server = { url: string; connections: { auth: string | undefined; texts: string[]; binary: number; closed: boolean }[]; close(): Promise<void> };

/** A WebSocket server that answers the handshake with `rejectStatus` or plays `onOpen` / `onText`. */
async function server(options: { rejectStatus?: number; onOpen?: (ws: WebSocket) => void; onText?: (ws: WebSocket, text: string) => void } = {}): Promise<Server> {
  const connections: Server['connections'] = [];
  const wss = new WebSocketServer({
    port: 0,
    host: '127.0.0.1',
    verifyClient: (_info: { req: IncomingMessage }, done: (ok: boolean, code?: number, message?: string) => void) =>
      options.rejectStatus ? done(false, options.rejectStatus, 'rejected') : done(true),
  });
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
  wss.on('connection', (ws, req) => {
    const conn = { auth: req.headers.authorization, texts: [] as string[], binary: 0, closed: false };
    connections.push(conn);
    ws.on('message', (data, isBinary) => {
      if (isBinary) conn.binary++;
      else {
        const text = data.toString();
        conn.texts.push(text);
        options.onText?.(ws, text);
      }
    });
    ws.on('close', () => (conn.closed = true));
    options.onOpen?.(ws);
  });
  const address = wss.address() as { port: number };
  return {
    url: `ws://127.0.0.1:${address.port}`,
    connections,
    close: () =>
      new Promise((resolve) => {
        for (const client of wss.clients) client.terminate();
        wss.close(() => resolve());
      }),
  };
}

let open: Server[] = [];
afterEach(async () => {
  await Promise.all(open.map((s) => s.close()));
  open = [];
});
const start = async (options?: Parameters<typeof server>[0]): Promise<Server> => {
  const s = await server(options);
  open.push(s);
  return s;
};
const key = (value: string | null) => () => value;
const fast = { timeoutMs: 2_000, closeTimeoutMs: 300 };

describe('verifySttKey', () => {
  it('every provider that needs a key has a verify hook; the mock has nothing to verify', async () => {
    for (const id of STT_PROVIDER_IDS) expect(Boolean(STT_PROVIDERS[id].verifyConnector)).toBe(STT_PROVIDERS[id].requiresKey);
    expect(await verifySttKey('mock', { getProviderKey: key(null) })).toMatchObject({ ok: false, code: 'not-needed' });
  });

  it('no key stored: "not set up", and no connection is made', async () => {
    const s = await start();
    expect(await verifySttKey('deepgram', { getProviderKey: key('   '), url: s.url, ...fast })).toMatchObject({ ok: false, code: 'no-key' });
    expect(s.connections).toHaveLength(0);
  });

  it('Deepgram: an accepted handshake is a valid key; no audio is sent and the connection is closed', async () => {
    const s = await start({ onText: (ws, text) => { if (text.includes('CloseStream')) ws.close(); } });
    expect(await verifySttKey('deepgram', { getProviderKey: key('dg-SECRET'), url: s.url, ...fast })).toEqual({ ok: true });
    expect(s.connections).toHaveLength(1);
    expect(s.connections[0]!.auth).toBe('Token dg-SECRET');
    expect(s.connections[0]!.binary).toBe(0);
    await new Promise((r) => setTimeout(r, 50));
    expect(s.connections[0]!.closed).toBe(true);
  });

  it('a 401 handshake is a refused key, said in words that do not contain the key', async () => {
    const s = await start({ rejectStatus: 401 });
    const result = await verifySttKey('deepgram', { getProviderKey: key('dg-SECRET'), url: s.url, ...fast });
    expect(result).toMatchObject({ ok: false, code: 'auth' });
    expect(JSON.stringify(result)).not.toContain('SECRET');
    expect((result as { message: string }).message).toMatch(/Deepgram did not accept this key/);
  });

  it('a service that cannot be reached says nothing about the key', async () => {
    const s = await start();
    const url = s.url;
    await s.close();
    open = [];
    expect(await verifySttKey('deepgram', { getProviderKey: key('dg'), url, ...fast })).toMatchObject({ ok: false, code: 'network' });
    const busy = await start({ rejectStatus: 503 });
    expect(await verifySttKey('deepgram', { getProviderKey: key('dg'), url: busy.url, ...fast })).toMatchObject({ ok: false, code: 'network' });
  });

  it('a service that never answers times out as "not reached"', async () => {
    // Speechmatics accepts the socket but never sends RecognitionStarted.
    const s = await start();
    const result = await verifySttKey('speechmatics', { getProviderKey: key('sm'), url: s.url, timeoutMs: 300, closeTimeoutMs: 100 });
    expect(result).toMatchObject({ ok: false, code: 'network' });
  });

  it('Speechmatics: valid once the service has started recognition', async () => {
    const s = await start({
      onText: (ws, text) => {
        const msg = JSON.parse(text) as { message?: string };
        if (msg.message === 'StartRecognition') ws.send(JSON.stringify({ message: 'RecognitionStarted' }));
        else ws.close();
      },
    });
    expect(await verifySttKey('speechmatics', { getProviderKey: key('sm-key'), url: s.url, ...fast })).toEqual({ ok: true });
    expect(s.connections[0]!.auth).toBe('Bearer sm-key');
  });

  it('Soniox: refused in a message after the socket opens', async () => {
    const refused = await start({ onText: (ws) => ws.send(JSON.stringify({ error_code: 401, error_type: 'unauthorized', error_message: 'Invalid API key.' })) });
    expect(await verifySttKey('soniox', { getProviderKey: key('sx'), url: refused.url, ...fast })).toMatchObject({ ok: false, code: 'auth' });
    const accepted = await start({ onText: (ws, text) => { if (text === '') ws.close(); } });
    expect(await verifySttKey('soniox', { getProviderKey: key('sx'), url: accepted.url, ...fast })).toEqual({ ok: true });
  });

  it('AssemblyAI: valid at "Begin", and the billed session is ended with Terminate', async () => {
    const s = await start({
      onOpen: (ws) => ws.send(JSON.stringify({ type: 'Begin', id: 's1', configuration: {} })),
      onText: (ws, text) => {
        if ((JSON.parse(text) as { type?: string }).type === 'Terminate') {
          ws.send(JSON.stringify({ type: 'Termination' }));
          ws.close();
        }
      },
    });
    expect(await verifySttKey('assemblyai', { getProviderKey: key('aai-key'), url: s.url, ...fast })).toEqual({ ok: true });
    expect(s.connections[0]!.auth).toBe('aai-key');
    expect(s.connections[0]!.texts.some((t) => t.includes('Terminate'))).toBe(true);
  });
});
