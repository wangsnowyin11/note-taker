#!/usr/bin/env node
/**
 * End-to-end smoke check of the built app (npm run test:e2e).
 *
 * Launches the real Electron app from `out/` with a throwaway data directory,
 * drives the renderer over the DevTools protocol and asserts on what the UI
 * shows and on what ends up in the store and on disk.
 *
 * Needs no microphone, no macOS permission, no API key and no network:
 * captions come from a replay log and from the mock STT provider fed by a
 * generated WAV (NOTE_TAKER_AUDIO_FILE). The Keychain is never touched.
 *
 * A check tagged `known` documents a defect from docs/m1/test-report.md. It is
 * reported as KNOWN while it still fails (exit code stays 0) and as FIXED once
 * it passes, at which point the tag should be removed.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const electron = readFileSync(join(root, 'node_modules/electron/path.txt'), 'utf8');
const electronBin = join(root, 'node_modules/electron/dist', electron);
if (!existsSync(join(root, 'out/main/index.js'))) throw new Error('out/ is missing: run "npm run build" first.');

const work = mkdtempSync(join(tmpdir(), 'note-taker-e2e-'));
const userData = join(work, 'data');
const port = 9300 + Math.floor(Math.random() * 500);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 6 s of a 440 Hz tone, 16 kHz mono s16le: enough for the mock provider to caption. */
function writeToneWav(file, seconds = 6) {
  const n = 16000 * seconds;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(16000, 24); buf.writeUInt32LE(32000, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / 16000)), 44 + i * 2);
  writeFileSync(file, buf);
}
const tone = join(work, 'tone.wav');
writeToneWav(tone);

const app = spawn(electronBin, [root, `--remote-debugging-port=${port}`], {
  env: {
    ...process.env,
    NOTE_TAKER_USER_DATA: userData,
    NOTE_TAKER_REPLAY: join(root, 'fixtures/replay/mixed-language.jsonl'),
    NOTE_TAKER_REPLAY_SPEED: '20',
    NOTE_TAKER_AUDIO_FILE: tone,
    NOTE_TAKER_STT_PROVIDER: '', // the setting decides, so the missing-key path can be checked
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let appLog = '';
app.stdout.on('data', (d) => (appLog += d));
app.stderr.on('data', (d) => (appLog += d));

/* ------------------------------------------------------------ DevTools client */
async function connect() {
  for (let i = 0; i < 60; i++) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      const page = targets.find((t) => t.type === 'page');
      if (page) {
        const ws = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise((ok, fail) => { ws.onopen = ok; ws.onerror = fail; });
        return ws;
      }
    } catch { /* not up yet */ }
    await sleep(250);
  }
  throw new Error('The app did not open a window.');
}
const ws = await connect();
let nextId = 0;
const waiting = new Map();
ws.onmessage = (m) => { const d = JSON.parse(m.data); waiting.get(d.id)?.(d); waiting.delete(d.id); };
const send = (method, params = {}) => new Promise((r) => { const id = ++nextId; waiting.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
/** Evaluates an async function body in the page and returns its value. */
async function page(body) {
  const r = await send('Runtime.evaluate', { expression: `(async () => { ${body} })()`, awaitPromise: true, returnByValue: true });
  if (r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? 'page error');
  return r.result.result.value;
}
async function until(body, what, timeoutMs = 15000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) { if (await page(body)) return; await sleep(150); }
  throw new Error(`Timed out waiting for: ${what}`);
}

/* --------------------------------------------------------------------- checks */
const results = [];
async function check(name, fn, known) {
  let error = null;
  try { await fn(); } catch (err) { error = err instanceof Error ? err.message : String(err); }
  const status = error ? (known ? 'KNOWN' : 'FAIL') : known ? 'FIXED' : 'PASS';
  results.push({ name, status });
  console.log(`${status.padEnd(5)} ${name}${known ? ` [${known}]` : ''}${error ? `\n      ${error}` : ''}`);
}
const assert = (ok, message) => { if (!ok) throw new Error(message); };
const api = 'window.noteTaker';
const idle = `return (await ${api}.session.getState()).status === 'idle' && (await ${api}.meetings.list()).length > 0;`;
const startLive = (req) => page(`return await ${api}.session.start(${JSON.stringify(req)});`);
const stop = () => page(`return await ${api}.session.stop();`);

try {
  await until(`return !!window.noteTaker && !!document.querySelector('[data-testid=session-status]');`, 'the renderer');

  await check('replay: meeting is saved complete, with an end time', async () => {
    await until(idle, 'the replay to finish');
    const d = await page(`const [m] = await ${api}.meetings.list(); return await ${api}.meetings.get(m.id);`);
    assert(d.meeting.endedAt > d.meeting.startedAt, 'no end time');
    assert(d.turns.length === 6, `expected 6 turns, got ${d.turns.length}`);
    const sentences = d.turns.flatMap((t) => t.utterances);
    assert(sentences.length === 7, `expected 7 sentences, got ${sentences.length}`);
    assert(d.turns.some((t) => t.sourceLang.startsWith('zh')), 'no Chinese turn');
  });

  await check('replay: the window shows every turn, Chinese turns tagged with their language', async () => {
    const ui = await page(`return { turns: document.querySelectorAll('[data-testid=turn]').length,
      zh: document.querySelectorAll('.turn-text[lang^=zh] .sentence').length, partials: document.querySelectorAll('.partial').length };`);
    assert(ui.turns === 6 && ui.zh === 3 && ui.partials === 0, JSON.stringify(ui));
  });

  await check('rename applies to every turn of the speaker and is saved', async () => {
    const key = await page(`const [m] = await ${api}.meetings.list(); const d = await ${api}.meetings.get(m.id);
      const s = d.speakers.find((x) => !x.isSelf); await ${api}.speakers.rename({ meetingId: m.id, speakerKey: s.speakerKey, displayName: 'Priya' });
      return d.turns.filter((t) => t.speakerKey === s.speakerKey).length;`);
    await until(`return [...document.querySelectorAll('.speaker-label')].filter((b) => b.textContent === 'Priya').length === ${key};`, 'the new name on every turn');
    const saved = await page(`const [m] = await ${api}.meetings.list(); return (await ${api}.meetings.get(m.id)).speakers.some((s) => s.displayName === 'Priya');`);
    assert(saved, 'the name is not in the store');
  });

  await check('live (mock provider): captions arrive, Stop saves the meeting, no audio kept by default', async () => {
    await page(`await ${api}.settings.set({ sttProvider: 'mock', keepRawAudio: false });`);
    const s = await startLive({ scenario: 'room', title: 'e2e live' });
    assert(s.status === 'starting' || s.status === 'listening', `start gave ${s.status}: ${s.error?.message ?? ''}`);
    await until(`return document.querySelector('[data-testid=session-status]').dataset.status === 'listening';`, 'the listening indicator');
    await until(`return document.querySelectorAll('.sentence, .partial').length > 0;`, 'a caption', 20000);
    await stop();
    const d = await page(`const [m] = await ${api}.meetings.list(); return await ${api}.meetings.get(m.id);`);
    assert(d.meeting.title === 'e2e live' && d.meeting.endedAt, 'meeting not closed');
    assert(d.meeting.audioDir === null && !existsSync(join(userData, 'audio')), 'audio was kept although the setting is off');
  });

  await check('live: "Keep raw audio" writes a valid, non-silent ch0.wav and shows the badge', async () => {
    await page(`await ${api}.settings.set({ keepRawAudio: true });`);
    await startLive({ scenario: 'room', title: 'e2e audio' });
    await until(`return /Keeping audio/.test(document.querySelector('[data-testid=session-status]').textContent);`, 'the "Keeping audio" badge');
    await sleep(1500);
    await stop();
    const dir = await page(`const [m] = await ${api}.meetings.list(); return m.audioDir;`);
    const wav = readFileSync(join(dir, 'ch0.wav'));
    assert(wav.toString('latin1', 0, 4) === 'RIFF' && wav.readUInt32LE(40) === wav.length - 44, 'bad WAV header');
    let peak = 0;
    for (let i = 44; i + 1 < wav.length; i += 2) peak = Math.max(peak, Math.abs(wav.readInt16LE(i)));
    assert(wav.length > 44 + 16000 && peak > 1000, `silent or too short (bytes ${wav.length}, peak ${peak})`);
    await page(`const [m] = await ${api}.meetings.list(); await ${api}.meetings.delete(m.id);`);
    assert(!existsSync(dir), 'deleting the meeting left its audio on disk');
    await page(`await ${api}.settings.set({ keepRawAudio: false });`);
  });

  await check('missing API key: Start ends in a clear stt-auth error with a way to Settings', async () => {
    await page(`await ${api}.settings.set({ sttProvider: 'deepgram' });`);
    const s = await startLive({ scenario: 'room', title: 'e2e no key' });
    const state = s.status === 'error' ? s : await page(`return await ${api}.session.getState();`);
    assert(state.error?.code === 'stt-auth', `expected stt-auth, got ${JSON.stringify(state.error)}`);
    await until(`return !!document.querySelector('[role=alert]') && [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Open Settings');`, 'the error banner');
  });

  await check('a Start that fails leaves no empty meeting behind', async () => {
    const titles = await page(`return (await ${api}.meetings.list()).map((m) => m.title);`);
    assert(!titles.includes('e2e no key'), 'the failed start is listed under Meetings');
    assert((await page(`return await ${api}.session.getState();`)).meetingId === null, 'the error state still names a meeting');
  });

  await check('a long meeting title does not widen the page (indicator and Settings stay visible)', async () => {
    await page(`await ${api}.settings.set({ sttProvider: 'mock' });`);
    await startLive({ scenario: 'room', title: 'Quarterly planning review with the platform, billing and customer success teams about the launch date and vendor contract' });
    await until(`return document.querySelector('[data-testid=meeting-title]')?.textContent.startsWith('Quarterly');`, 'the title');
    await until(`return document.querySelectorAll('.sentence, .partial').length > 0;`, 'a caption', 20000);
    const measure = () => page(`const right = (el) => Math.ceil(el.getBoundingClientRect().right);
      const settings = [...document.querySelectorAll('.top-bar .tab')].find((b) => b.textContent.trim() === 'Settings');
      return { doc: document.documentElement.scrollWidth, win: innerWidth, indicatorRight: right(document.querySelector('.indicator')),
        settingsRight: right(settings), textRight: Math.max(...[...document.querySelectorAll('.turn-text')].map(right)) };`);
    const fits = (m) => m.doc <= m.win && m.indicatorRight <= m.win && m.settingsRight <= m.win && m.textRight <= m.win;
    const wide = await measure();
    // The same at the 480 px minimum window width.
    await send('Emulation.setDeviceMetricsOverride', { width: 480, height: 360, deviceScaleFactor: 0, mobile: false });
    await until(`return innerWidth === 480;`, 'the page to take the minimum window size');
    await sleep(300);
    const narrow = await measure();
    await send('Emulation.clearDeviceMetricsOverride');
    await stop();
    assert(fits(wide), `default window: ${JSON.stringify(wide)}`);
    assert(fits(narrow), `minimum window: ${JSON.stringify(narrow)}`);
  });

  await check('meeting title: renamed in the top bar during a live session and after Stop; the title is persisted', async () => {
    await page(`await ${api}.settings.set({ sttProvider: 'mock' });`);
    const s = await startLive({ scenario: 'room', title: 'e2e before rename' });
    const titleIs = (t) => `return document.querySelector('[data-testid=meeting-title]')?.textContent === ${JSON.stringify(t)};`;
    await until(titleIs('e2e before rename'), 'the title in the top bar');
    await until(`return document.querySelector('[data-testid=session-status]').dataset.status === 'listening';`, 'the listening indicator');
    // Through the UI, as a user does it: click the title, type, Enter.
    const renameInTopBar = async (title) => {
      await page(`document.querySelector('[data-testid=meeting-title] button').click();`);
      await until(`return document.activeElement?.classList.contains('title-edit-input');`, 'the title field');
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: process.platform === 'darwin' ? 4 : 2, commands: ['selectAll'] });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65 });
      await send('Input.insertText', { text: title });
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
      await until(titleIs(title.trim()), `the title "${title.trim()}"`);
    };
    await renameInTopBar('  e2e renamed live 周会 ');
    const during = await page(`return { session: (await ${api}.session.getState()).status, title: (await ${api}.meetings.get(${JSON.stringify(s.meetingId)})).meeting.title };`);
    assert(during.session === 'listening' && during.title === 'e2e renamed live 周会', JSON.stringify(during));
    await stop();
    await until(`return (await ${api}.session.getState()).status === 'idle';`, 'the session to stop');
    await renameInTopBar('e2e renamed after stop');
    const saved = await page(`const m = (await ${api}.meetings.list()).find((x) => x.id === ${JSON.stringify(s.meetingId)}); return { title: m.title, ended: m.endedAt !== null };`);
    assert(saved.title === 'e2e renamed after stop' && saved.ended, JSON.stringify(saved));
    // A reload reads the title back from the store.
    await send('Page.reload');
    await until(`return !!window.noteTaker && (await ${api}.meetings.get(${JSON.stringify(s.meetingId)}))?.meeting.title === 'e2e renamed after stop';`, 'the stored title after a reload');
    // An empty title resets to the default; an over-long one is refused.
    const reset = await page(`return (await ${api}.meetings.rename({ meetingId: ${JSON.stringify(s.meetingId)}, title: '   ' })).title;`);
    assert(/^Meeting \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(reset), `reset gave "${reset}"`);
    const tooLong = await page(`try { await ${api}.meetings.rename({ meetingId: ${JSON.stringify(s.meetingId)}, title: 'x'.repeat(121) }); return 'accepted'; } catch (e) { return e.message; }`);
    assert(/at most 120/.test(tooLong), `121 characters: ${tooLong}`);
  });

  await check('settings survive in settings.json; no provider key material in it', async () => {
    const file = JSON.parse(readFileSync(join(userData, 'settings.json'), 'utf8'));
    assert(file.sttProvider === 'mock' && file.keepRawAudio === false, JSON.stringify(file));
    assert(!('providerKeys' in file) && !existsSync(join(userData, 'secrets.json')), 'unexpected key storage');
  });
} finally {
  ws.close();
  app.kill('SIGTERM');
  await new Promise((r) => { app.once('exit', r); setTimeout(r, 5000); });
  rmSync(work, { recursive: true, force: true });
}

const failed = results.filter((r) => r.status === 'FAIL');
const count = (s) => results.filter((r) => r.status === s).length;
console.log(`\n${count('PASS')} passed, ${failed.length} failed, ${count('KNOWN')} known defects still present, ${count('FIXED')} known defects now passing`);
if (failed.length > 0) {
  console.log('\n--- app log (last lines) ---\n' + appLog.split('\n').slice(-25).join('\n'));
  process.exit(1);
}
