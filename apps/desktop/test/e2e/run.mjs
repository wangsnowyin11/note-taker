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
 * Translation runs against the fake Claude backend (NOTE_TAKER_LLM_BACKEND=fake).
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

/**
 * A replay log for the M2-D-07 check: 24 turns of different lengths within two seconds, then
 * nothing for two minutes. While it plays at 1x the list is following the live edge and no
 * caption arrives, so any movement after a translate click is caused by that click alone.
 */
function writeQuietReplay(file) {
  const lines = [JSON.stringify({ replay: 1, title: 'e2e quiet replay', scenario: 'online', sourceLang: 'en' })];
  const speaker = (n) => ({ speakerKey: `ch1:${n}`, displayName: null, isSelf: false, ordinal: n + 1 });
  for (let i = 0; i < 24; i++) {
    const id = `q${i}`;
    const at = 100 + i * 100;
    // Sixteen two-line turns fill the list; the last eight are 3 characters apart around the width of one line
    // (about 100 characters in the default window), so the fake translation's 10 extra characters give one of them a second line.
    const text = ('ab cd ef gh ij kl mn op qr st uv wx yz '.repeat(8)).slice(0, i < 16 ? 150 : 88 + (i - 16) * 3).trim() + '.';
    lines.push(JSON.stringify({ atMs: at, event: { type: 'turn.started', meetingId: 'replay', turn: { id, meetingId: 'replay', speakerKey: `ch1:${i % 3}`, sourceLang: 'en', startMs: at, endMs: null, displayLang: 'source' }, speaker: speaker(i % 3) } }));
    lines.push(JSON.stringify({ atMs: at + 50, event: { type: 'utterance.final', meetingId: 'replay', turnId: id, utterance: { id: `${id}u`, turnId: id, startMs: at, endMs: at + 50, text } } }));
  }
  lines.push(JSON.stringify({ atMs: 120000, event: { type: 'turn.started', meetingId: 'replay', turn: { id: 'qz', meetingId: 'replay', speakerKey: 'ch1:0', sourceLang: 'en', startMs: 120000, endMs: null, displayLang: 'source' }, speaker: speaker(0) } }));
  writeFileSync(file, lines.join('\n') + '\n');
}
const quietReplay = join(work, 'quiet.jsonl');
writeQuietReplay(quietReplay);

const mainPort = port + 500;
let appLog = '';
/**
 * The app's windows open behind whatever the person at this Mac is working in, or on a locked
 * screen. Chromium stops rendering a window that is completely covered: no frames, no
 * ResizeObserver or scroll events, timers once a second. Checks that measure layout or time
 * would then be measuring a paused page (that was the cause of a check that failed in one
 * checkout and passed in another). These switches keep a covered window rendering, so a run
 * does not depend on what is in front of it. A window that is hidden on purpose still pauses;
 * the "hidden window" check below relies on that.
 */
const KEEP_RENDERING = [
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--disable-background-timer-throttling',
  '--disable-features=MacWebContentsOcclusion',
];
/** Starts the app on the throwaway data directory. `--inspect` lets the checks read window state from the main process. */
function launchApp(extraEnv = {}, cwd = undefined) {
  const child = spawn(electronBin, [`--inspect=${mainPort}`, root, `--remote-debugging-port=${port}`, ...KEEP_RENDERING], {
    ...(cwd ? { cwd } : {}),
    env: {
      ...process.env,
      NOTE_TAKER_USER_DATA: userData,
      NOTE_TAKER_AUDIO_FILE: tone,
      NOTE_TAKER_STT_PROVIDER: '', // the setting decides, so the missing-key path can be checked
      NOTE_TAKER_TEST_HOOKS: '1', // exposes the shell (windows, tray, hotkeys) to the main-process inspector
      // Translation: a deterministic stand-in for Claude (no account, no network). It answers
      // "⟦lang⟧ <original>" per sentence after 120 ms, and fails once for the turn named here.
      NOTE_TAKER_LLM_BACKEND: 'fake',
      NOTE_TAKER_FAKE_LLM_DELAY_MS: '120',
      NOTE_TAKER_FAKE_LLM_FAIL_ONCE: 'Good point',
      // M4-A: a fresh data directory would open guided setup over the start screen. The checks that
      // are about setup switch it back on (`NOTE_TAKER_ONBOARDING: ''`).
      NOTE_TAKER_ONBOARDING: 'off',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => (appLog += d));
  child.stderr.on('data', (d) => (appLog += d));
  return child;
}
let app = launchApp({ NOTE_TAKER_REPLAY: join(root, 'fixtures/replay/mixed-language.jsonl'), NOTE_TAKER_REPLAY_SPEED: '20' });

/* ------------------------------------------------------------ DevTools client */
const isOverlayUrl = (url) => url.endsWith('#overlay');
/** Connects to a DevTools target and returns `send`, `page` (evaluate an async body) and `until`. */
async function client(listUrl, pick, what, prefix = '') {
  let ws = null;
  for (let i = 0; i < 60 && !ws; i++) {
    try {
      const target = (await (await fetch(listUrl)).json()).find(pick);
      if (target) {
        ws = new WebSocket(target.webSocketDebuggerUrl);
        await new Promise((ok, fail) => { ws.onopen = ok; ws.onerror = fail; });
      }
    } catch { ws = null; }
    if (!ws) await sleep(250);
  }
  if (!ws) throw new Error(`Could not connect to ${what}.`);
  let nextId = 0;
  const waiting = new Map();
  ws.onmessage = (m) => { const d = JSON.parse(m.data); waiting.get(d.id)?.(d); waiting.delete(d.id); };
  const send = (method, params = {}) => new Promise((r) => { const id = ++nextId; waiting.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
  const page = async (body) => {
    const r = await send('Runtime.evaluate', { expression: `(async () => { ${prefix} ${body} })()`, awaitPromise: true, returnByValue: true });
    if (r.error) throw new Error(r.error.message);
    if (r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? 'page error');
    return r.result.result.value;
  };
  const until = async (body, label, timeoutMs = 15000) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) { if (await page(body)) return; await sleep(150); }
    throw new Error(`Timed out waiting for: ${label}`);
  };
  return { send, page, until, close: () => ws.close() };
}
const fullWindow = () => client(`http://127.0.0.1:${port}/json`, (t) => t.type === 'page' && !isOverlayUrl(t.url), 'the full window');
const overlayWindow = () => client(`http://127.0.0.1:${port}/json`, (t) => t.type === 'page' && isOverlayUrl(t.url), 'the overlay window');
/** Evaluates in the main process: `E` is Electron, `T` the shell (see NOTE_TAKER_TEST_HOOKS). */
const mainProcess = () => client(`http://127.0.0.1:${mainPort}/json`, () => true, 'the main process',
  `const E = process.mainModule.require('electron'); const T = globalThis.__noteTakerTest;
   const overlayWin = () => E.BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('#overlay'));
   const fullWin = () => E.BrowserWindow.getAllWindows().find((w) => !w.webContents.getURL().endsWith('#overlay'));`);
/** Quits through the app's own quit path (sessions stop, state is saved) and waits for the process to end. */
async function quitApp() {
  let gone = false;
  const exited = new Promise((r) => app.once('exit', () => { gone = true; r(); }));
  try {
    const inspector = await mainProcess();
    // Not awaited: the answer may never come once the app is quitting. The connection is then
    // closed, because a Node process started with --inspect waits at exit for its debugger to leave.
    void inspector.send('Runtime.evaluate', { expression: `setTimeout(() => process.mainModule.require('electron').app.quit(), 50)` });
    await sleep(400);
    inspector.close();
  } catch { app.kill('SIGTERM'); }
  await Promise.race([exited, sleep(10000)]);
  if (!gone) { app.kill('SIGKILL'); await exited; throw new Error('The app did not quit by itself within 10 s.'); }
}

let full = await fullWindow();
let { send, page, until } = full;
let main = await mainProcess();

/* --------------------------------------------------------------------- checks */
const results = [];
/**
 * `npm run test:e2e -- --only "caption list"` runs only the checks whose name contains the text
 * (case-insensitive; repeat --only for several). The app is still launched and relaunched the same
 * way, so a check finds the state it expects from the launches; state that another, skipped
 * check would have left behind is not there. Without --only every check runs.
 */
const only = process.argv.flatMap((arg, i, all) => (arg === '--only' && all[i + 1] ? [all[i + 1].toLowerCase()] : arg.startsWith('--only=') ? [arg.slice(7).toLowerCase()] : []));
const selected = (name) => only.length === 0 || only.some((text) => name.toLowerCase().includes(text));
async function check(name, fn, known) {
  if (!selected(name)) {
    results.push({ name, status: 'SKIP' });
    return;
  }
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
  // Part of the launch, not of one check: every check below starts from the finished launch replay.
  await until(idle, 'the launch replay to finish');
  // Automatic notes (M3) are off for the run, so a check that ends a live session does not also start a
  // notes request it knows nothing about. The "after the meeting" checks switch them on for their own session.
  await page(`await ${api}.settings.set({ autoNotes: false });`);

  await check('replay: meeting is saved complete, with an end time', async () => {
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

  /* ------------------------------------------------------------- translation (M2-F) */
  const latencyFile = join(userData, 'translation-latency.jsonl');
  const latency = () => (existsSync(latencyFile) ? readFileSync(latencyFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  // Helpers that run in the page. A turn is found by a piece of its original text (ids change per replay).
  const pageLib = `
    const turnOf = (piece) => [...document.querySelectorAll('[data-testid=turn]')].find((t) => t.dataset.piece === piece)
      ?? (() => { const t = [...document.querySelectorAll('[data-testid=turn]')].find((x) => x.querySelector('.turn-text').textContent.includes(piece)); if (t) t.dataset.piece = piece; return t; })();
    const textOf = (piece) => turnOf(piece).querySelector('.turn-text').textContent;
    const states = (piece) => [...turnOf(piece).querySelectorAll('.sentence')].map((s) => s.dataset.state);
    const settled = (piece) => states(piece).every((s) => s === 'translated' || s === 'source') && !turnOf(piece).querySelector('[data-testid=translate-button]').dataset.busy;
    const tops = () => Object.fromEntries([...document.querySelectorAll('[data-testid=turn]')].map((t) => [t.dataset.turnId, Math.round(t.getBoundingClientRect().top * 10) / 10]));
    const scrollTop = () => document.querySelector('.captions-scroll').scrollTop;
  `;
  const P = (body) => page(pageLib + body);
  const replayId = await page(`return (await ${api}.meetings.list()).find((m) => m.title.startsWith('Sample: mixed'))?.id ?? null;`);

  await check('translate button: on every turn in another language, labelled with the language it switches to; none on turns already in my language', async () => {
    const ui = await P(`return [...document.querySelectorAll('[data-testid=turn]')].map((t) => ({ lang: t.querySelector('.turn-text').lang,
      button: t.querySelector('[data-testid=translate-button]')?.textContent ?? null, slot: !!t.querySelector('[data-slot=translate]') }));`);
    assert(ui.length === 6 && ui.every((t) => t.slot), JSON.stringify(ui));
    for (const t of ui) assert(t.lang.startsWith('zh') ? t.button === null : t.button === '中', `turn in ${t.lang} has button ${t.button}`);
  });

  await check('translate: a click replaces the turn\'s text in place with the streamed translation; turns above do not move; first text under 1 s', async () => {
    const piece = 'vendor contract';
    const before = await P(`return { tops: tops(), scroll: scrollTop(), text: textOf(${JSON.stringify(piece)}), id: turnOf(${JSON.stringify(piece)}).dataset.turnId };`);
    // Click, and time the first translated text in the DOM (what the user sees).
    const clicked = await P(`const turn = turnOf(${JSON.stringify(piece)});
      const finished = getComputedStyle(turn.querySelector('.sentence')).color;
      const t0 = performance.now(); let waiting = null;
      const first = new Promise((resolve) => { const mo = new MutationObserver(() => {
        const w = turn.querySelector('[data-state=waiting]'); if (w && !waiting) waiting = getComputedStyle(w).color;
        if (turn.querySelector('[data-state=streaming],[data-state=translated]')) { mo.disconnect(); resolve(performance.now() - t0); } });
        mo.observe(turn, { subtree: true, childList: true, characterData: true, attributes: true }); });
      turn.querySelector('[data-testid=translate-button]').click();
      const ms = await first;
      const probe = document.createElement('span'); probe.className = 'partial'; turn.querySelector('.turn-text').append(probe); const inProgress = getComputedStyle(probe).color; probe.remove();
      return { ms, finished, waiting, inProgress };`);
    const firstTextMs = clicked.ms;
    // M2-D-03: while its translation is on the way a sentence is drawn like the in-progress line, not like finished text.
    assert(clicked.waiting === clicked.inProgress && clicked.waiting !== clicked.finished, `waiting text colour: ${JSON.stringify(clicked)}`);
    await until(pageLib + `return settled(${JSON.stringify(piece)}) && turnOf(${JSON.stringify(piece)}).dataset.display === 'preferred';`, 'the translation to complete');
    const after = await P(`return { tops: tops(), scroll: scrollTop(), text: textOf(${JSON.stringify(piece)}), states: states(${JSON.stringify(piece)}),
      button: turnOf(${JSON.stringify(piece)}).querySelector('[data-testid=translate-button]').textContent,
      sentences: turnOf(${JSON.stringify(piece)}).querySelectorAll('.sentence').length };`);
    console.log(`      click to first translated text in the window: ${Math.round(firstTextMs)} ms (fake backend answers after 120 ms)`);
    assert(firstTextMs < 1000, `first text after ${Math.round(firstTextMs)} ms`);
    assert(after.text === '⟦zh-Hans⟧ ' + before.text, `text is "${after.text}"`);
    assert(after.sentences === 1 && after.states.join() === 'translated', 'the turn shows something besides its translation');
    assert(after.button === 'EN', `the button now says "${after.button}"`);
    assert(after.scroll === before.scroll, `scroll moved ${before.scroll} -> ${after.scroll}`);
    // It is the first turn; every other turn is below it and may only have shifted together.
    const shifts = new Set(Object.keys(before.tops).filter((id) => id !== before.id).map((id) => Math.round((after.tops[id] - before.tops[id]) * 10)));
    assert(after.tops[before.id] === before.tops[before.id] && shifts.size === 1, `uneven movement: ${JSON.stringify([before.tops, after.tops])}`);
    const d = await page(`return await ${api}.meetings.get(${JSON.stringify(replayId)});`);
    const turn = d.turns.find((t) => t.id === before.id);
    assert(turn.displayLang === 'preferred', 'the view is not stored');
    assert(d.translations.length === 1 && d.translations[0].lang === 'zh-Hans' && d.translations[0].utteranceId === turn.utterances[0].id, JSON.stringify(d.translations));
  });

  await check('translate: clicking again shows the original, and the next click is instant from the stored translation (no model request)', async () => {
    const piece = 'vendor contract';
    const requestsBefore = latency().filter((e) => !e.cached).length;
    await P(`turnOf(${JSON.stringify(piece)}).querySelector('[data-testid=translate-button]').click();`);
    await until(pageLib + `return turnOf(${JSON.stringify(piece)}).dataset.display === 'source';`, 'the original');
    const original = await P(`return { text: textOf(${JSON.stringify(piece)}), button: turnOf(${JSON.stringify(piece)}).querySelector('[data-testid=translate-button]').textContent };`);
    assert(original.text.startsWith('We need to move') && original.button === '中', JSON.stringify(original));
    // Timed by a MutationObserver, which fires when the text changes. (A polling loop on setTimeout measured the
    // browser's timer throttling instead: a window that is not in front gets its timers delayed by up to a second,
    // which showed up here as 166 ms and 923 ms while the text itself had changed within a few milliseconds.)
    const ms = await P(`const turn = turnOf(${JSON.stringify(piece)});
      const shown = () => turn.dataset.display === 'preferred' && !!turn.querySelector('[data-state=translated]');
      const t0 = performance.now();
      const done = new Promise((resolve) => { const mo = new MutationObserver(() => { if (shown()) { mo.disconnect(); resolve(performance.now() - t0); } });
        mo.observe(turn, { subtree: true, childList: true, characterData: true, attributes: true }); });
      turn.querySelector('[data-testid=translate-button]').click();
      return await done;`);
    console.log(`      stored translation shown ${Math.round(ms)} ms after the click`);
    assert(ms < 100, `switching to a stored translation took ${Math.round(ms)} ms`);
    await sleep(200);
    const log = latency();
    assert(log.filter((e) => !e.cached).length === requestsBefore, 'a stored translation was requested again');
    assert(log.at(-1).cached === true && log.at(-1).firstTextMs === 0, JSON.stringify(log.at(-1)));
  });

  await check('translate: a failure shows inside the turn with "Try again"; the retry translates it; turns above stay where they are', async () => {
    const piece = 'Good point';
    await P(`turnOf(${JSON.stringify(piece)}).querySelector('[data-testid=translate-button]').click();`);
    await until(pageLib + `return !!turnOf(${JSON.stringify(piece)}).querySelector('[data-testid=translation-error]');`, 'the inline error');
    const failed = await P(`const t = turnOf(${JSON.stringify(piece)}); return { text: textOf(${JSON.stringify(piece)}), error: t.querySelector('[data-testid=translation-error]').textContent,
      others: document.querySelectorAll('[data-testid=translation-error]').length, tops: tops(), scroll: scrollTop(), id: t.dataset.turnId };`);
    assert(failed.text.startsWith('Good point') && /busy|Try again/.test(failed.error) && failed.others === 1, JSON.stringify(failed));
    // M2-D-06: the turn shows its original, so the button must not read as "translated".
    const btn = await P(`const b = turnOf(${JSON.stringify(piece)}).querySelector('[data-testid=translate-button]'); return { text: b.textContent, pressed: b.getAttribute('aria-pressed'), state: turnOf(${JSON.stringify(piece)}).querySelector('.sentence').dataset.state };`);
    assert(btn.text === '中' && btn.pressed === 'false' && btn.state === 'failed', `after a failure the button says ${JSON.stringify(btn)}`);
    await P(`turnOf(${JSON.stringify(piece)}).querySelector('.turn-retry').click();`);
    await until(pageLib + `return settled(${JSON.stringify(piece)}) && textOf(${JSON.stringify(piece)}).startsWith('⟦zh-Hans⟧');`, 'the retry to succeed');
    const after = await P(`return { error: !!turnOf(${JSON.stringify(piece)}).querySelector('[data-testid=translation-error]'), tops: tops(), scroll: scrollTop(),
      order: [...document.querySelectorAll('[data-testid=turn]')].map((t) => t.dataset.turnId) };`);
    assert(!after.error, 'the error is still shown');
    assert(after.scroll === failed.scroll, 'scroll moved');
    const above = after.order.slice(0, after.order.indexOf(failed.id));
    assert(above.length === 2 && above.every((id) => after.tops[id] === failed.tops[id]), `a turn above moved: ${JSON.stringify([failed.tops, after.tops])}`);
    const log = latency().filter((e) => !e.cached).slice(-2);
    assert(log[0].outcome === 'overloaded' && log[1].reason === 'retry' && log[1].outcome === 'ok', JSON.stringify(log));
  });

  await check('hotkey "translate the latest turn": switches the newest turn with text and back; does nothing when that turn is already in my language', async () => {
    // The OS cannot be made to deliver a global key press here, so the shell's own hotkey entry point is used
    // (the same function the registered shortcut calls).
    const press = () => main.page(`T.simulate({ hotkey: 'translateLatest' }); return true;`);
    const views = () => P(`return [...document.querySelectorAll('[data-testid=turn]')].map((t) => t.dataset.display);`);
    const piece = 'Sounds good';
    const before = await views();
    assert((await page(`return (await ${api}.hotkeys.getStatus()).find((h) => h.action === 'translateLatest').state;`)) !== 'reserved', 'the hotkey is still marked as not available');
    await press();
    await until(pageLib + `return turnOf(${JSON.stringify(piece)}).dataset.display === 'preferred' && settled(${JSON.stringify(piece)}) && textOf(${JSON.stringify(piece)}).startsWith('⟦zh-Hans⟧');`, 'the latest turn translated');
    const after = await views();
    assert(after.length === before.length && after.slice(0, -1).join() === before.slice(0, -1).join() && after.at(-1) === 'preferred', `only the last turn may change: ${before} -> ${after}`);
    await press();
    await until(pageLib + `return turnOf(${JSON.stringify(piece)}).dataset.display === 'source' && textOf(${JSON.stringify(piece)}).startsWith('Sounds good');`, 'the original again');
    // With English as "my language" the newest turn needs no translation: the hotkey must do nothing.
    await page(`await ${api}.settings.set({ preferredLang: 'en' });`);
    const entries = latency().length;
    try {
      await press();
      await sleep(400);
      const d = await page(`return await ${api}.meetings.get(${JSON.stringify(replayId)});`);
      assert(d.turns.at(-1).displayLang === 'source' && latency().length === entries, 'the hotkey acted on a turn that is already in my language');
    } finally {
      await page(`await ${api}.settings.set({ preferredLang: 'zh-Hans' });`);
    }
  });

  await check('M2-D-05: changing "My language" calls no model: translated turns go back to the original and offer the new language; the old translations are kept', async () => {
    const displays = () => P(`return [...document.querySelectorAll('[data-testid=turn]')].map((t) => [t.dataset.display, t.querySelector('[data-testid=translate-button]')?.textContent ?? null]);`);
    // The hotkey check above changed the language and back, which already put every turn in its original.
    assert((await displays()).every(([d]) => d === 'source'), 'the earlier language change left a turn in translated view');
    const showStored = async () => {
      for (const piece of ['vendor contract', 'Good point']) {
        await P(`turnOf(${JSON.stringify(piece)}).querySelector('[data-testid=translate-button]').click();`);
        await until(pageLib + `return turnOf(${JSON.stringify(piece)}).dataset.display === 'preferred' && textOf(${JSON.stringify(piece)}).startsWith('⟦zh-Hans⟧');`, 'the stored translation');
      }
    };
    await showStored();
    await sleep(200);
    const before = await displays();
    assert(before.filter(([d]) => d === 'preferred').length === 2, `expected two translated turns, got ${JSON.stringify(before)}`);
    const entries = latency().length;
    const stored = (await page(`return (await ${api}.meetings.get(${JSON.stringify(replayId)})).translations.length;`));
    await page(`await ${api}.settings.set({ preferredLang: 'ja' });`);
    await until(pageLib + `return [...document.querySelectorAll('[data-testid=turn]')].every((t) => t.dataset.display === 'source');`, 'every turn back in the original');
    await sleep(700); // longer than the row's own wait before it would ask for missing sentences
    const inJa = await displays();
    // With Japanese as "my language" every turn here (English and Chinese) can be translated, and offers it.
    assert(inJa.every(([d, label]) => d === 'source' && label === '日'), JSON.stringify(inJa));
    const d = await page(`return await ${api}.meetings.get(${JSON.stringify(replayId)});`);
    assert(latency().length === entries, 'changing the language made a translation request');
    assert(d.translations.length === stored && d.translations.every((x) => x.lang === 'zh-Hans'), 'stored translations changed');
    assert(d.turns.every((x) => x.displayLang === 'source'), 'the stored view was not reset');
    assert(!/-> *ja|->ja/.test(appLog), 'the app log shows a request into the new language');
    await page(`await ${api}.settings.set({ preferredLang: 'zh-Hans' });`);
    await sleep(300);
    assert((await displays()).every(([d2]) => d2 === 'source'), 'switching back translated turns by itself');
    // The two turns come back from the stored translations on a click, without the model.
    await showStored();
    await sleep(200);
    assert(latency().filter((e) => !e.cached).length === latency().slice(0, entries).filter((e) => !e.cached).length, 'a stored translation was requested again');
  });

  /* ------------------------------------------------- M3 assistant (Explain and Ask) */
  const assistantLog = join(userData, 'assistant-latency.jsonl');
  const assistantEntries = () => (existsSync(assistantLog) ? readFileSync(assistantLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  /** A real click (press and release) in the middle of an element's first line. */
  const clickAt = async (selectorBody) => {
    const at = await page(`const el = (() => { ${selectorBody} })(); const r = el.getClientRects()[0]; return { x: r.left + Math.min(r.width / 2, 60), y: r.top + r.height / 2 };`);
    for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x: at.x, y: at.y, button: 'left', clickCount: 1 });
  };
  const pressKey = async (key, code, vk) => {
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: vk, ...(key === 'Enter' ? { text: '\r' } : {}) });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk });
  };
  const sentenceOf = (piece) => `return [...document.querySelectorAll('.sentence')].find((s) => s.textContent.includes(${JSON.stringify(piece)}));`;
  const popover = `document.querySelector('[data-testid=explain-popover]')`;

  await check('assistant: explain: a click on a sentence opens a popover with the streamed explanation, moves no caption text, closes with Escape, and is instant the second time', async () => {
    await until(idle, 'the replay to finish');
    await until(`return document.querySelectorAll('[data-testid=turn]').length === 6;`, 'the transcript on screen');
    const piece = 'Sounds good';
    const layout = () => page(`return { tops: [...document.querySelectorAll('[data-testid=turn]')].map((t) => Math.round(t.getBoundingClientRect().top * 10) / 10), scroll: document.querySelector('.captions-scroll').scrollTop,
      text: [...document.querySelectorAll('.turn-text')].map((t) => t.textContent).join('|') };`);
    const before = await layout();
    const t0 = Date.now();
    await clickAt(sentenceOf(piece));
    await until(`return ${popover}?.dataset.status === 'done';`, 'the explanation');
    const shown = await page(`const p = ${popover}; const r = p.getBoundingClientRect(); const s = (() => { ${sentenceOf(piece)} })().getBoundingClientRect();
      const bar = document.querySelector('.session-bar').getBoundingClientRect(); const top = document.querySelector('.top-bar').getBoundingClientRect();
      return { text: p.querySelector('.explain-text').textContent, what: p.querySelector('.explain-what').textContent, role: p.getAttribute('role'), side: p.dataset.side,
        coversSentence: !(r.bottom <= s.top || r.top >= s.bottom), inside: r.top >= top.bottom && r.bottom <= bar.top && r.left >= 0 && r.right <= innerWidth };`);
    console.log(`      explanation complete ${Date.now() - t0} ms after the click (fake backend answers after 120 ms; the click waits 220 ms for a double-click)`);
    assert(shown.text === '⟦explain sentence⟧ Sounds good, talk next week.' && shown.what.startsWith('Sounds good') && shown.role === 'dialog', JSON.stringify(shown));
    assert(!shown.coversSentence && shown.inside, `the popover covers its sentence or leaves the window: ${JSON.stringify(shown)}`);
    const during = await layout();
    assert(JSON.stringify(during) === JSON.stringify(before), `caption text or position changed: ${JSON.stringify([before, during])}`);
    await pressKey('Escape', 'Escape', 27);
    await until(`return !${popover};`, 'the popover to close');
    assert(await page(`return document.querySelectorAll('[data-testid=turn]').length === 6 && !!document.querySelector('.captions-scroll');`), 'Escape left the captions');
    // Again: served from the store.
    const requests = assistantEntries().filter((e) => !e.cached).length;
    await clickAt(sentenceOf(piece));
    await until(`return ${popover}?.dataset.status === 'done';`, 'the stored explanation');
    await sleep(200);
    const log = assistantEntries();
    assert(log.filter((e) => !e.cached).length === requests && log.at(-1).cached === true && log.at(-1).kind === 'explain', `the explanation was requested again: ${JSON.stringify(log.at(-1))}`);
    // A click elsewhere closes it.
    await clickAt(`return document.querySelector('.top-title');`);
    await until(`return !${popover};`, 'the popover to close on a click elsewhere');
  });

  await check('assistant: explain: selecting a phrase shows an "Explain" chip and nothing else; the chip explains the phrase; a double-click opens nothing', async () => {
    await until(idle, 'the replay to finish');
    const piece = 'Thanks';
    // A double-click selects a word: no popover, but the chip for the selected word.
    const at = await page(`const el = (() => { ${sentenceOf(piece)} })(); const r = el.getClientRects()[0]; return { x: r.left + 12, y: r.top + r.height / 2 };`);
    for (const clickCount of [1, 2]) for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x: at.x, y: at.y, button: 'left', clickCount });
    await sleep(500);
    const afterDouble = await page(`return { popover: !!${popover}, chip: !!document.querySelector('[data-testid=explain-chip]'), selected: getSelection().toString() };`);
    assert(!afterDouble.popover && afterDouble.chip && afterDouble.selected.trim() === 'Thanks', JSON.stringify(afterDouble));
    const copied = await page(`return getSelection().toString();`);
    assert(copied.trim() === 'Thanks', 'the selection was lost');
    await clickAt(`return document.querySelector('[data-testid=explain-chip]');`);
    await until(`return ${popover}?.dataset.status === 'done';`, 'the explanation of the phrase');
    const text = await page(`return ${popover}.querySelector('.explain-text').textContent;`);
    assert(text === '⟦explain phrase⟧ Thanks', text);
    const d = assistantEntries().at(-1);
    assert(d.kind === 'explain' && d.outcome === 'ok' && d.firstTextMs >= 100 && d.firstTextMs < 1000, JSON.stringify(d));
    await pressKey('Escape', 'Escape', 27);
    await until(`return !${popover};`, 'the popover to close');
    // The translate button still does its own thing, and opens no explanation. On the turn the hotkey check
    // above has already translated, and put back afterwards: translating a new turn here would leave
    // "Translate all" (below) with nothing to do.
    const { turnId, was } = await page(`getSelection().removeAllRanges(); const t = [...document.querySelectorAll('[data-testid=turn]')].find((t) => t.textContent.includes('Sounds good'));
      const was = t.dataset.display; t.querySelector('[data-testid=translate-button]').click(); return { turnId: t.dataset.turnId, was };`);
    // By id: while a translation streams in, the turn's text is not the sentence yet.
    const turnWith = `document.querySelector('[data-testid=turn][data-turn-id="${turnId}"]')`;
    await until(`return ${turnWith}.dataset.display !== ${JSON.stringify(was)};`, 'the translate button to work');
    await sleep(400);
    assert(!(await page(`return !!${popover};`)), 'the translate button opened an explanation');
    // Put it back. Run on its own, this is the first translation, which the dev fake fails once: then the
    // first click here is the retry and the second one switches back.
    const back = await page(`const t = ${turnWith}; for (let i = 0; i < 3 && t.dataset.display !== ${JSON.stringify(was)}; i++) { t.querySelector('[data-testid=translate-button]').click(); await new Promise((r) => setTimeout(r, 700)); } return t.dataset.display;`);
    assert(back === was, `the turn was left in "${back}" view`);
  });

  await check('assistant: ask: a streamed answer whose citations scroll to and mark the source sentence; "not mentioned" for a question outside the meeting; the history is kept with the meeting', async () => {
    await until(idle, 'the replay to finish');
    const input = `document.querySelector('.transcript-page [data-testid=ask] input')`;
    const askIt = async (question) => {
      await page(`${input}.focus();`);
      await send('Input.insertText', { text: question });
      await pressKey('Enter', 'Enter', 13);
    };
    // The side region is not there until asked for (M4-D-07). On a finished meeting's page the one way in is "Ask".
    const openMixed = async () => {
      await page(`[...document.querySelectorAll('.top-bar .tab')].find((b) => b.textContent.trim() === 'Meetings').click();`);
      await until(`return [...document.querySelectorAll('button')].some((b) => b.textContent.includes('Sample: mixed'));`, 'the meetings list');
      await page(`[...document.querySelectorAll('button')].find((b) => b.textContent.includes('Sample: mixed')).click();`);
      await until(`return document.querySelectorAll('[data-testid=turn]').length === 6 && !!document.querySelector('.transcript-page [data-testid=ask-button]');`, 'the saved transcript');
    };
    await openMixed();
    const closedRegion = await page(`const region = document.querySelector('.transcript-page [data-testid=side-region]'); return { hidden: region.hidden, width: region.getBoundingClientRect().width, tabsOnScreen: [...region.querySelectorAll('[role=tab]')].filter((t) => t.getBoundingClientRect().width > 0).length };`);
    assert(closedRegion.hidden && closedRegion.width === 0 && closedRegion.tabsOnScreen === 0, `the side region before it is asked for: ${JSON.stringify(closedRegion)}`);
    await page(`document.querySelector('.transcript-page [data-testid=ask-button]').click();`);
    await until(`return document.querySelector('.transcript-page [data-testid=side-region]').dataset.tab === 'ask' && document.activeElement === ${input};`, 'the Ask view with the question box focused');
    assert(await page(`return !${input}.disabled;`), 'the Ask box is disabled although a meeting is on screen');
    await askIt('What did they say about the launch?');
    await until(`return document.querySelectorAll('[data-testid=ask-entry]').length === 1 && !document.querySelector('[data-testid=ask-pending]');`, 'the answer');
    const first = await page(`const e = document.querySelector('[data-testid=ask-entry]'); return { q: e.querySelector('.ask-question').textContent, a: e.querySelector('.ask-answer').textContent, cites: [...e.querySelectorAll('.ask-cite')].map((b) => b.textContent) };`);
    assert(first.q === 'What did they say about the launch?' && first.a.startsWith('⟦answer⟧ What did they say about the launch?') && first.cites.join() === '1,2', JSON.stringify(first));
    assert(!first.a.includes('FOUND'), 'the flag line is shown');
    // The second citation points at the second sentence of the meeting (a Chinese turn); it is brought into view and marked.
    await page(`document.querySelectorAll('[data-testid=ask-entry] .ask-cite')[1].click();`);
    await until(`return !!document.querySelector('.sentence-focus');`, 'the cited sentence to be marked');
    const cited = await page(`const s = document.querySelector('.sentence-focus'); const r = s.getBoundingClientRect(); const list = document.querySelector('.captions-scroll').getBoundingClientRect();
      return { text: s.textContent, visible: r.top >= list.top && r.bottom <= list.bottom, marked: document.querySelectorAll('.sentence-focus').length, panel: !!document.querySelector('[data-testid=ask-panel]') };`);
    assert(cited.text.startsWith('我同意') && cited.visible && cited.marked === 1 && cited.panel, JSON.stringify(cited));
    await until(`return !document.querySelector('.sentence-focus');`, 'the mark to fade', 6000);

    await askIt('What is the budget?');
    await until(`return document.querySelectorAll('[data-testid=ask-entry]').length === 2 && !document.querySelector('[data-testid=ask-pending]');`, 'the second answer');
    const second = await page(`const e = document.querySelectorAll('[data-testid=ask-entry]')[1]; return { a: e.querySelector('.ask-answer').textContent, flagged: e.dataset.notInMeeting, cites: e.querySelectorAll('.ask-cite').length };`);
    assert(second.a === '⟦not mentioned in the meeting⟧' && second.flagged === 'true' && second.cites === 0, JSON.stringify(second));
    const lat = assistantEntries().filter((e) => e.kind === 'ask');
    assert(lat.length === 2 && lat.every((e) => e.model === 'claude-sonnet-5-5' && e.outcome === 'ok' && e.firstTextMs < 1000), JSON.stringify(lat));
    assert(!/launch\?|budget|answer⟧|explain /.test(readFileSync(assistantLog, 'utf8')) && !/What did they say|What is the budget|⟦answer⟧|⟦explain/.test(appLog), 'a question, an answer or an explanation is in a log');

    // Where the panel is: beside the caption list on a wide window, under it at the minimum size; never over it.
    const place = () => page(`const box = (el) => { const r = el.getBoundingClientRect(); return { left: Math.floor(r.left), right: Math.ceil(r.right), top: Math.floor(r.top), bottom: Math.ceil(r.bottom), width: Math.round(r.width) }; };
      const list = box(document.querySelector('.captions-scroll')); const region = box(document.querySelector('[data-testid=side-region]'));
      return { doc: document.documentElement.scrollWidth, win: innerWidth, list, region, input: box(${input}), panel: box(document.querySelector('[data-testid=ask-panel]')),
        overlap: !(region.left >= list.right - 1 || region.top >= list.bottom - 1), bar: Math.round(document.querySelector('.session-bar').getBoundingClientRect().height) };`);
    const wide = await place();
    assert(!wide.overlap && wide.region.left >= wide.list.right && wide.bar <= 56, `at the default width: ${JSON.stringify(wide)}`);
    // The minimum width; tall enough for a saved meeting's page, whose header and tabs take 175 px.
    await send('Emulation.setDeviceMetricsOverride', { width: 480, height: 640, deviceScaleFactor: 0, mobile: false });
    await until(`return innerWidth === 480;`, 'the minimum window width');
    await sleep(300);
    const narrow = await place();
    await send('Emulation.clearDeviceMetricsOverride');
    const inside = (b) => b && b.left >= 0 && b.right <= narrow.win;
    assert(narrow.doc <= narrow.win && inside(narrow.input) && inside(narrow.panel) && !narrow.overlap, `at 480 px: ${JSON.stringify(narrow)}`);
    assert(narrow.input.width >= 120 && narrow.bar <= 56 && narrow.list.bottom - narrow.list.top >= 84, `at 480 px the Ask box is ${narrow.input.width} px wide, the bar ${narrow.bar} px tall, the captions ${narrow.list.bottom - narrow.list.top} px tall`);

    // Escape closes the region and stays on the page; the saved meeting has the same history.
    await page(`${input}.focus();`);
    await pressKey('Escape', 'Escape', 27);
    await until(`return document.querySelector('[data-testid=side-region]').dataset.open === 'false';`, 'the region to close');
    const id = await page(`return (await ${api}.meetings.list()).find((m) => m.title.startsWith('Sample: mixed')).id;`);
    const stored = await page(`return await ${api}.assistant.askHistory(${JSON.stringify(id)});`);
    assert(stored.length === 2 && stored[0].citations.length === 2 && stored[1].notInMeeting === true, JSON.stringify(stored));
    await page(`[...document.querySelectorAll('.top-bar .tab')].find((b) => b.textContent.trim() === 'Meetings').click();`);
    await until(`return [...document.querySelectorAll('button')].some((b) => b.textContent.includes('Sample: mixed'));`, 'the meetings list');
    assert(await page(`return !document.querySelector('[data-testid=ask]') && !document.querySelector('[data-testid=ask-button]');`), 'there is an Ask box or button with no meeting on screen');
    await openMixed();
    await page(`document.querySelector('.transcript-page [data-testid=ask-button]').click();`);
    await until(`return document.querySelectorAll('[data-testid=ask-entry]').length === 2;`, 'the history in the saved meeting');
    // A saved meeting's page has no session controls and no Catch me up (M3-D-10).
    const savedBar = await page(`const bar = document.querySelector('.session-bar'); return { buttons: [...bar.querySelectorAll('button, input')].filter((el) => el.getBoundingClientRect().width > 0).map((el) => el.getAttribute('aria-label') ?? el.textContent.trim()),
      status: !!bar.querySelector('[data-testid=session-status]'), catchUpTab: !!document.querySelector('[data-testid=side-tab-catchUp]') || !!document.querySelector('[data-testid=catch-up-button]') };`);
    assert(savedBar.status && savedBar.buttons.length === 1 && /Privacy/.test(savedBar.buttons[0]) && !savedBar.catchUpTab, `the bar on a saved meeting: ${JSON.stringify(savedBar)}`);
    // Explain works on a saved transcript too.
    await page(`document.querySelector('[data-testid=side-region] .side-close').click();`);
    await page(`(() => { ${sentenceOf('Sounds good')} })().scrollIntoView({ block: 'center' });`);
    await sleep(300);
    await clickAt(sentenceOf('Sounds good'));
    await until(`return ${popover}?.dataset.status === 'done';`, 'an explanation in the saved transcript');
    await pressKey('Escape', 'Escape', 27);
    await until(`return !${popover};`, 'the popover to close');
    assert(await page(`return document.querySelectorAll('[data-testid=turn]').length === 6;`), 'Escape left the saved transcript while a popover was open');
    await page(`[...document.querySelectorAll('.top-bar .tab')].find((b) => b.textContent.trim() === 'Live').click();`);
  });
  /* ------------------------------------------------- end M3 assistant */

  await check('saved transcript: "Translate all" runs with progress, translates every other-language turn and leaves the rest; "Show original" goes back', async () => {
    await page(`[...document.querySelectorAll('.top-bar .tab')].find((b) => b.textContent.trim() === 'Meetings').click();`);
    await until(`return [...document.querySelectorAll('button')].some((b) => b.textContent.includes('Sample: mixed'));`, 'the meetings list');
    await page(`[...document.querySelectorAll('button')].find((b) => b.textContent.includes('Sample: mixed')).click();`);
    await until(`return !!document.querySelector('[data-testid=translate-all]') && document.querySelectorAll('[data-testid=turn]').length === 6;`, 'the saved transcript');
    // The two turns translated above come back translated from the store (no request), the others in the original.
    const opened = await P(`return [...document.querySelectorAll('[data-testid=turn]')].map((t) => t.dataset.display);`);
    assert(opened.filter((d) => d === 'preferred').length === 2, JSON.stringify(opened));
    const seen = await page(`const bar = document.querySelector('[data-testid=translate-all]'); const seen = [];
      const mo = new MutationObserver(() => seen.push(bar.dataset.state + ':' + (bar.querySelector('[role=status]')?.textContent ?? '')));
      mo.observe(bar, { subtree: true, childList: true, characterData: true, attributes: true });
      [...bar.querySelectorAll('button')].find((b) => b.textContent.startsWith('Translate all')).click();
      const end = Date.now() + 10000;
      while (bar.dataset.state !== 'done' && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
      mo.disconnect(); return seen;`);
    assert(seen.some((s) => /^running:Translating to Simplified Chinese… \d of \d sentences/.test(s)), `no progress seen: ${JSON.stringify(seen.slice(0, 6))}`);
    await until(pageLib + `return [...document.querySelectorAll('[data-testid=turn]')].every((t) => !t.querySelector('[data-testid=translate-button]') || t.dataset.display === 'preferred');`, 'every turn translated');
    const ui = await P(`return [...document.querySelectorAll('[data-testid=turn]')].map((t) => ({ lang: t.querySelector('.turn-text').lang, text: t.querySelector('.turn-text').textContent }));`);
    for (const t of ui) assert(t.lang.startsWith('zh') ? !t.text.includes('⟦') : t.text.startsWith('⟦zh-Hans⟧ '), JSON.stringify(t));
    const d = await page(`return await ${api}.meetings.get(${JSON.stringify(replayId)});`);
    assert(d.translations.length === 4, `expected 4 stored translations, got ${d.translations.length}`);
    await page(`[...document.querySelectorAll('[data-testid=translate-all] button')].find((b) => b.textContent === 'Show original').click();`);
    await until(pageLib + `return [...document.querySelectorAll('[data-testid=turn]')].every((t) => t.dataset.display === 'source');`, 'the original everywhere');
  });

  await check('translations and each turn\'s view survive a reload; translated turns need no new request', async () => {
    await page(`[...document.querySelectorAll('[data-testid=turn]')].find((t) => t.querySelector('.turn-text').textContent.includes('Sounds good')).querySelector('[data-testid=translate-button]').click();`);
    await until(`return [...document.querySelectorAll('[data-testid=turn]')].some((t) => t.dataset.display === 'preferred');`, 'one turn translated');
    await sleep(200);
    const entries = latency().length;
    await send('Page.reload');
    await until(`return !!window.noteTaker && !!document.querySelector('[data-testid=session-status]');`, 'the renderer after reload');
    await page(`[...document.querySelectorAll('.top-bar .tab')].find((b) => b.textContent.trim() === 'Meetings').click();`);
    await until(`return [...document.querySelectorAll('button')].some((b) => b.textContent.includes('Sample: mixed'));`, 'the meetings list');
    await page(`[...document.querySelectorAll('button')].find((b) => b.textContent.includes('Sample: mixed')).click();`);
    await until(`return document.querySelectorAll('[data-testid=turn]').length === 6;`, 'the saved transcript');
    const ui = await page(`return [...document.querySelectorAll('[data-testid=turn]')].map((t) => [t.dataset.display, t.querySelector('.turn-text').textContent.slice(0, 22)]);`);
    const translated = ui.filter(([display]) => display === 'preferred');
    assert(translated.length === 1 && translated[0][1].startsWith('⟦zh-Hans⟧ Sounds good'), JSON.stringify(ui));
    await sleep(400);
    assert(latency().length === entries, 'reopening a translated transcript asked the model again');
    await page(`[...document.querySelectorAll('.top-bar .tab')].find((b) => b.textContent.trim() === 'Live').click();`);
  });

  await check('settings: the Claude connection defaults to the subscription; "Test connection" reports that it works; the choice is saved', async () => {
    await page(`[...document.querySelectorAll('.top-bar .tab')].find((b) => b.textContent.trim() === 'Settings').click();`);
    await until(`return !!document.querySelector('[data-testid=llm-connection] select');`, 'the Claude connection field');
    const before = await page(`const f = document.querySelector('[data-testid=llm-connection]'); return { value: f.querySelector('select').value, options: [...f.querySelectorAll('option')].map((o) => o.value) };`);
    assert(before.value === 'claude-subscription' && before.options.join() === 'claude-subscription,anthropic-api', JSON.stringify(before));
    try {
      await page(`[...document.querySelectorAll('[data-testid=llm-connection] button')].find((b) => b.textContent === 'Test connection').click();`);
      await until(`return /^Working\. First text after/.test(document.querySelector('[data-testid=llm-status]').textContent);`, 'the test result');
      const saved = await page(`const v = await ${api}.settings.set({ llmBackend: 'anthropic-api' }); return v.settings.llmBackend;`);
      assert(saved === 'anthropic-api' && JSON.parse(readFileSync(join(userData, 'settings.json'), 'utf8')).llmBackend === 'anthropic-api', 'the choice was not saved');
    } finally {
      await page(`await ${api}.settings.set({ llmBackend: 'claude-subscription' });`);
      await page(`[...document.querySelectorAll('.top-bar .tab')].find((b) => b.textContent.trim() === 'Live').click();`);
    }
  });

  await check('latency log: one line per translation with backend, model, turn length and times; no transcript text', async () => {
    const raw = readFileSync(latencyFile, 'utf8');
    const log = latency();
    const click = log.find((e) => e.reason === 'click' && !e.cached && e.outcome === 'ok');
    assert(click && click.backend === 'fake' && click.model === 'claude-haiku-5-5' && click.sentences === 1 && click.chars > 50, JSON.stringify(click));
    assert(click.firstTextMs >= 100 && click.firstTextMs < 1000 && click.completeMs >= click.firstTextMs, JSON.stringify(click));
    assert(log.some((e) => e.reason === 'batch' && e.sentences >= 1 && e.outcome === 'ok'), 'no "Translate all" entry');
    assert(!/vendor|contract|⟦|销售/.test(raw), 'the latency log contains transcript text');
    assert(/translation-latency: click fake claude-haiku-5-5 en->zh-Hans 1 sentences/.test(appLog), 'the app log has no latency line');
    assert(!/vendor contract|⟦zh-Hans⟧/.test(appLog), 'the app log contains transcript or translated text');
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

  /* ---------------------------------------------- compact overlay (workstream G) */
  const caption = `return document.querySelectorAll('.sentence, .partial').length > 0;`;
  const lastLine = `const t = [...document.querySelectorAll('.turn-text')].at(-1); return t ? t.textContent : null;`;
  const menuItem = (menu, label) => main.page(`E.Menu.getApplicationMenu().items.find((i) => i.label === ${JSON.stringify(menu)}).submenu.items.find((i) => i.label.startsWith(${JSON.stringify(label)})).click(); return true;`);
  let overlay = null;

  await check('overlay: a frameless always-on-top strip that shows live captions from a replay, with the listening state', async () => {
    await page(`await ${api}.settings.set({ sttProvider: 'mock', keepRawAudio: false });`);
    const shown = await page(`return await ${api}.overlay.setVisible(true);`);
    assert(shown.visible === true, JSON.stringify(shown));
    overlay = await overlayWindow();
    await overlay.until(`return !!document.querySelector('[data-testid=overlay]');`, 'the overlay page');
    const win = await main.page(`const w = overlayWin(); const b = w.getBounds(); const area = E.screen.getDisplayMatching(b).workArea;
      return { onTop: w.isAlwaysOnTop(), allSpaces: w.isVisibleOnAllWorkspaces(), focused: w.isFocused(), resizable: w.isResizable(), visible: w.isVisible(),
        inside: b.x >= area.x && b.y >= area.y && b.x + b.width <= area.x + area.width && b.y + b.height <= area.y + area.height };`);
    assert(win.onTop && win.visible && win.resizable && win.inside && !win.focused, JSON.stringify(win));
    assert(process.platform !== 'darwin' || win.allSpaces, 'not on all spaces');
    assert((await overlay.page(`return document.querySelector('[data-testid=session-status]').textContent;`)) === 'Not listening', 'idle state not shown');
    await menuItem('Developer', 'Replay: Mixed languages (1x)');
    await overlay.until(`return document.querySelector('[data-testid=session-status]').dataset.status === 'listening';`, 'the overlay listening indicator');
    await overlay.until(caption, 'a caption in the overlay');
    const ui = await overlay.page(`return { status: document.querySelector('[data-testid=session-status]').textContent, labels: document.querySelectorAll('.speaker-label').length,
      turns: document.querySelectorAll('[data-testid=turn]').length, slots: document.querySelectorAll('[data-slot=translate]').length };`);
    assert(/Replay/.test(ui.status) && /Listening/.test(ui.status), `indicator says "${ui.status}"`);
    assert(ui.labels >= 1 && ui.turns >= 1 && ui.turns <= 3 && ui.slots === ui.turns, JSON.stringify(ui));
    await stop();
  });

  await check('overlay: live mock session shows the same latest line as the full window; hide and show keep it', async () => {
    assert(overlay, 'the overlay did not open');
    await startLive({ scenario: 'room', title: 'e2e overlay' });
    await overlay.until(`return document.querySelector('[data-testid=session-status]').dataset.status === 'listening';`, 'the overlay listening indicator');
    await overlay.until(caption, 'a caption in the overlay', 20000);
    await until(caption, 'a caption in the full window');
    // The mock keeps talking, so compare until both windows show the same newest line.
    let same = false;
    for (let i = 0; i < 40 && !same; i++) {
      const [a, b] = [await overlay.page(lastLine), await page(lastLine)];
      same = a !== null && a === b;
      if (!same) await sleep(100);
    }
    assert(same, 'the overlay and the full window never showed the same latest line');
    const hidden = await page(`return await ${api}.overlay.setVisible(false);`);
    assert(hidden.visible === false && (await main.page(`return overlayWin().isVisible();`)) === false, 'the overlay did not hide');
    await until(`return document.querySelector('.top-bar [aria-pressed]').getAttribute('aria-pressed') === 'false';`, 'the Overlay button to follow');
    await page(`document.querySelector('.top-bar [aria-pressed]').click();`); // the full window's own switch
    await until(`return (await ${api}.overlay.getState()).visible;`, 'the overlay to come back');
    await overlay.until(caption, 'captions after showing the overlay again');
    assert((await main.page(`return T.describe().tray.state;`)) === 'listening', 'the menu-bar item does not say listening');
  });

  await check('overlay + translation: the button and the hotkey translate in the overlay and the full window alike; the overlay window keeps its size and its newest line', async () => {
    assert(overlay, 'the overlay did not open');
    // Still in the live mock session of the check above. Pick the newest turn in the overlay that has a finished sentence.
    const pick = `const turns = [...document.querySelectorAll('[data-testid=turn]')].filter((t) => t.querySelector('[data-testid=translate-button]') && t.querySelector('.sentence'));`;
    await overlay.until(`${pick} return turns.length > 0;`, 'a turn with a finished sentence in the overlay', 20000);
    const geometry = () => main.page(`return overlayWin().getBounds();`);
    const layout = () => overlay.page(`const box = document.querySelector('.overlay-captions').getBoundingClientRect(); const last = [...document.querySelectorAll('[data-testid=turn]')].at(-1).getBoundingClientRect();
      return { scrolls: document.documentElement.scrollHeight > innerHeight || document.documentElement.scrollWidth > innerWidth, lastBottom: Math.round(last.bottom), boxBottom: Math.round(box.bottom), inner: [innerWidth, innerHeight] };`);
    const boundsBefore = await geometry();
    const id = await overlay.page(`${pick} const t = turns.at(-1); t.querySelector('[data-testid=translate-button]').click(); return t.dataset.turnId;`);
    const translated = `const t = document.querySelector('[data-turn-id="${id}"]'); return !t || (t.dataset.display === 'preferred' && [...t.querySelectorAll('.sentence')].some((s) => s.dataset.state === 'translated' && s.textContent.includes('⟦zh-Hans⟧')));`;
    await overlay.until(translated, 'the translation in the overlay');
    // The full window shows the same turn translated: one state, two windows.
    await until(`const t = document.querySelector('[data-turn-id="${id}"]'); return !!t && t.dataset.display === 'preferred' && t.querySelector('.sentence').textContent.includes('⟦zh-Hans⟧');`, 'the same turn translated in the full window');
    const during = await layout();
    assert(!during.scrolls && during.lastBottom <= during.boxBottom + 1, `the overlay scrolls or lost its newest line: ${JSON.stringify(during)}`);
    // The hotkey acts on the newest turn with text, whichever that is by now; the overlay follows.
    const latestBefore = await page(`const m = (await ${api}.session.getState()).meetingId; const d = await ${api}.meetings.get(m); const t = d.turns.filter((x) => x.utterances.length).at(-1); return { id: t.id, display: t.displayLang };`);
    await main.page(`T.simulate({ hotkey: 'translateLatest' }); return true;`);
    await until(`const m = (await ${api}.session.getState()).meetingId; const d = await ${api}.meetings.get(m); return d.turns.some((t) => t.displayLang !== (t.id === ${JSON.stringify(latestBefore.id)} ? ${JSON.stringify(latestBefore.display)} : t.displayLang));`, 'the hotkey to switch a turn');
    await sleep(600);
    const boundsAfter = await geometry();
    const end = await layout();
    assert(JSON.stringify(boundsAfter) === JSON.stringify(boundsBefore), `the overlay window changed size or place: ${JSON.stringify([boundsBefore, boundsAfter])}`);
    assert(!end.scrolls && end.lastBottom <= end.boxBottom + 1 && end.inner.join() === during.inner.join(), JSON.stringify(end));
    assert((await overlay.page(`return document.querySelectorAll('[data-testid=turn]').length;`)) <= 3, 'the overlay shows more than three turns');
  });

  await check('overlay: closing the full window during a session keeps it visible in the overlay; hiding the overlay brings the window back', async () => {
    assert(overlay, 'the overlay did not open');
    // With the overlay on screen the close guard has nothing to ask.
    await main.page(`fullWin().close(); return true;`);
    await main.until(`return !fullWin();`, 'the full window to close without a question');
    const after = await main.page(`return { session: T.describe().tray.state, overlay: overlayWin().isVisible(), mainOpen: T.describe().mainOpen };`);
    assert(after.session === 'listening' && after.overlay && !after.mainOpen, JSON.stringify(after));
    await overlay.until(`return document.querySelector('[data-testid=session-status]').dataset.status === 'listening';`, 'the overlay to keep showing the session');
    // Hiding the last window of a running session is not allowed to leave nothing on screen.
    await overlay.page(`[...document.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === 'Hide the overlay').click();`);
    await main.until(`return !!fullWin() && !overlayWin().isVisible();`, 'the full window to reopen as the overlay hides');
    full.close();
    full = await fullWindow();
    ({ send, page, until } = full);
    await until(`return !!window.noteTaker && document.querySelector('[data-testid=session-status]')?.dataset.status === 'listening';`, 'the reopened window to show the session');
    await until(caption, 'the reopened window to catch up');
    await stop();
    await until(`return (await ${api}.session.getState()).status === 'idle';`, 'the session to stop');
  });

  await check('hotkeys: defaults are registered; a conflict is refused in plain words; the table persists', async () => {
    const status = await page(`return await ${api}.hotkeys.getStatus();`);
    const registered = status.filter((s) => s.state === 'registered').map((s) => s.action);
    // Another running app may already hold a default; that is reported, not an error.
    // Five actions since M3: "Catch me up" (H) and the bookmark shortcut (After the meeting) are both available.
    assert(status.length === 6 && status.some((s) => s.action === 'bookmark') && status.some((s) => s.action === 'catchUp') && status.find((s) => s.action === 'explainLatest').state === 'disabled', JSON.stringify(status)); // M4: the sixth is optional and unset
    assert(status.filter((s) => s.action !== 'explainLatest').every((s) => ['registered', 'unavailable'].includes(s.state)), JSON.stringify(status));
    assert((await main.page(`return ${JSON.stringify(registered)}.length === [${"'Control+Alt+S','Control+Alt+O','Control+Alt+T','Control+Alt+C','Control+Alt+B'"}].filter((a) => E.globalShortcut.isRegistered(a)).length;`)), 'globalShortcut disagrees with the reported status');
    const conflict = await page(`const h = (await ${api}.settings.get()).settings.hotkeys;
      try { await ${api}.settings.set({ hotkeys: { ...h, toggleOverlay: h.toggleSession } }); return 'accepted'; } catch (e) { return e.message; }`);
    assert(/^Shortcut .+ is already used for "Start or stop listening"\.$/.test(conflict), conflict);
    await page(`const h = (await ${api}.settings.get()).settings.hotkeys; await ${api}.settings.set({ hotkeys: { ...h, translateLatest: 'Control+Alt+Shift+Y' } });`);
    assert((await main.page(`return E.globalShortcut.isRegistered('Control+Alt+T');`)) === false, 'the old shortcut is still registered');
  });

  // Reattaches to the full window after a check closed it.
  const reopenFullWindow = async () => {
    if (!(await main.page(`return !!fullWin();`))) await main.page(`T.simulate({ tray: 'show-window' }); return true;`);
    await main.until(`return !!fullWin();`, 'the full window to reopen');
    full.close();
    full = await fullWindow();
    ({ send, page, until } = full);
    await until(`return !!window.noteTaker && !!document.querySelector('[data-testid=session-status]');`, 'the reopened window');
  };

  // M2-D-01 (fixed). Settings switches every global hotkey off while a shortcut is being recorded;
  // the window going away in that state (closed, reloaded) switches them back on.
  await check('hotkeys: closing the window while a shortcut is being recorded does not leave them switched off', async () => {
    let states = null;
    try {
      await page(`await ${api}.hotkeys.setSuspended(true);`); // what the recorder in Settings does
      await main.page(`fullWin().close(); return true;`);
      await main.until(`return !fullWin();`, 'the full window to close');
      await sleep(500);
      states = await main.page(`return T.describe().hotkeys.filter((h) => h.accelerator).map((h) => h.action + ':' + h.state);`);
    } finally {
      await reopenFullWindow();
      await page(`await ${api}.hotkeys.setSuspended(false);`);
    }
    assert(states.length > 0 && states.every((s) => !s.endsWith(':suspended')), `after the window closed: ${states.join(', ')}`);
    // The same for a reload of the page that was recording.
    await page(`await ${api}.hotkeys.setSuspended(true);`);
    assert((await main.page(`return T.describe().hotkeys[0].state;`)) === 'suspended', 'recording did not suspend the hotkeys');
    await send('Page.reload');
    await main.until(`return T.describe().hotkeys.filter((h) => h.accelerator).every((h) => h.state !== 'suspended');`, 'the hotkeys to come back after a reload');
    await until(`return !!window.noteTaker && !!document.querySelector('[data-testid=session-status]');`, 'the reloaded window');
  });

  // M2-D-02 (fixed). A start from the menu bar or a hotkey with no window open shows the overlay;
  // when that start fails the overlay says why and leads to the place to fix it, and so does the menu-bar item.
  await check('overlay: a Start that fails with only the overlay on screen says why', async () => {
    let text = '';
    let trayLabel = '';
    let opened = null;
    try {
      await page(`await ${api}.settings.set({ sttProvider: 'deepgram' });`); // no key is stored
      await main.page(`fullWin().close(); return true;`);
      await main.until(`return !fullWin();`, 'the full window to close');
      await main.page(`T.simulate({ tray: 'start' }); return true;`);
      await main.until(`return T.describe().tray.state === 'error';`, 'the start to fail');
      await main.until(`return !!overlayWin() && overlayWin().isVisible();`, 'the overlay to show');
      await sleep(500);
      const strip = await overlayWindow();
      text = await strip.page(`return document.body.innerText;`);
      trayLabel = await main.page(`return T.describe().tray.statusLabel;`);
      // The action opens the full window on Settings and leaves the overlay where it is.
      await strip.page(`[...document.querySelectorAll('[data-testid=overlay-error] button')].find((b) => b.textContent.trim() === 'Open Settings').click();`);
      await main.until(`return !!fullWin();`, 'the full window to open from the overlay');
      full.close();
      full = await fullWindow();
      ({ send, page, until } = full);
      await until(`return document.querySelector('h1')?.textContent === 'Settings';`, 'the full window to open on Settings');
      opened = await main.page(`return { overlayStillVisible: overlayWin().isVisible() };`);
      strip.close();
    } finally {
      if (!opened) await reopenFullWindow();
      await page(`await ${api}.settings.set({ sttProvider: 'mock' }); await ${api}.overlay.setVisible(false);`);
    }
    assert(/Captions need a speech service, and none is set up yet/i.test(text) && !/was not accepted/i.test(text) && /Open Settings/.test(text), `the overlay shows only: ${text.replace(/\s+/g, ' ').trim()}`);
    assert(/speech service key/.test(trayLabel), `the menu-bar item says "${trayLabel}"`);
    assert(opened?.overlayStillVisible, 'the overlay went away');
  });

  // Quits and starts the app again on the same data directory. Not a check: it always runs, so
  // the checks after it find the same launch whether or not the ones before it were selected.
  const relaunch = async (env, cwd) => {
    full.close();
    main.close();
    await quitApp();
    app = launchApp(env, cwd);
    full = await fullWindow();
    ({ send, page, until } = full);
    main = await mainProcess();
    await until(`return !!window.noteTaker && !!document.querySelector('[data-testid=session-status]');`, 'the renderer after a relaunch');
  };

  /* ------------------------------------------------- after the meeting (M3) */
  // Self-sufficient: `--only "after the meeting"` runs these four alone. Notes come from the fake
  // Claude backend (deterministic Markdown that cites sentences of the request).
  const inPage = `const $ = (s, r = document) => r.querySelector(s); const $$ = (s, r = document) => [...r.querySelectorAll(s)];
    const button = (name, r = document) => $$('button', r).find((b) => (b.getAttribute('aria-label') ?? b.textContent).trim() === name || b.textContent.trim() === name);
    const type = (el, v) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); };
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));`;
  const ui = (body) => page(inPage + body);
  let afterId = null;

  await check('after the meeting: bookmarks are set by the button and the hotkey during a session, marked in the transcript and stored', async () => {
    await page(`await ${api}.settings.set({ sttProvider: 'mock', keepRawAudio: false, autoNotes: true, notesAlsoInMeetingLang: false });`);
    await ui(`button('Live').click();`);
    const started = await startLive({ scenario: 'room', title: 'e2e after the meeting' });
    afterId = started.meetingId;
    await until(`return document.querySelector('[data-testid=session-status]').dataset.status === 'listening' && document.querySelectorAll('.sentence').length >= 1;`, 'a finished sentence', 30000);
    // M3-D-05: the marker is in the turn's margin; the turn it marks does not move.
    const sentenceTops = `[...document.querySelectorAll('[data-utterance-id]')].map((el) => [el.dataset.utteranceId, Math.round((el.getBoundingClientRect().top - document.querySelector('.captions-sizer').getBoundingClientRect().top) * 2) / 2])`;
    const marked = await ui(`const before = new Map(${sentenceTops}); $('[data-testid=bookmark-button]').click();
      for (let i = 0; i < 100 && !$('[data-testid=bookmark-marker]'); i++) await wait(30);
      const after = ${sentenceTops}; const m = $('[data-testid=bookmark-marker]');
      return { marker: !!m, moved: after.filter(([id, top]) => before.has(id) && Math.abs(before.get(id) - top) > 1), position: m ? getComputedStyle(m).position : null, gutterHeight: m ? m.parentElement.getBoundingClientRect().height : null };`);
    assert(marked.marker && marked.moved.length === 0 && marked.position === 'absolute' && marked.gutterHeight === 0, `the bookmark moved text or takes room: ${JSON.stringify(marked)}`);
    await until(`return document.querySelectorAll('[data-testid=bookmark-marker]').length === 1;`, 'the marker of the first bookmark');
    await sleep(1200);
    await main.page(`T.simulate({ hotkey: 'bookmark' }); return true;`); // what the global shortcut runs
    await until(`return (await ${api}.meetings.get(${JSON.stringify(afterId)})).bookmarks.length === 2;`, 'the bookmark from the hotkey');
    const seen = await ui(`return { count: $('[data-testid=bookmark-button] .bookmark-count')?.textContent, markers: $$('[data-testid=bookmark-marker]').length,
      stored: (await ${api}.meetings.get(${JSON.stringify(afterId)})).bookmarks, status: (await ${api}.session.getState()).status };`);
    assert(seen.count === '2' && seen.markers >= 1 && seen.status === 'listening', JSON.stringify(seen));
    assert(seen.stored.every((b) => Number.isInteger(b.id) && b.atMs > 0 && b.label === '') && seen.stored[1].atMs > seen.stored[0].atMs, JSON.stringify(seen.stored));
  });

  await check('after the meeting: on Stop the notes are written by themselves, streamed into the notes view, with citations that lead to the transcript', async () => {
    assert(afterId, 'the session of the previous check is missing');
    await stop();
    // The live view says so and leads to the notes.
    await until(`return ['generating', 'done'].includes(document.querySelector('[data-testid=notes-bar]')?.dataset.state);`, 'the notes bar after Stop');
    await ui(`button('Open notes', $('[data-testid=notes-bar]')).click();`);
    await until(`return document.querySelector('[data-testid=notes]')?.dataset.state === 'done';`, 'the finished notes', 20000);
    await page(`await ${api}.settings.set({ autoNotes: false });`); // back to how the run started
    const shown = await ui(`const n = $('[data-testid=notes]'); return { headings: $$('h3, h4', n).map((h) => h.textContent), citations: $$('.citation', n).length, text: n.textContent,
      tab: $('[data-testid=meeting-tab-notes]').getAttribute('aria-current') };`);
    assert(shown.tab === 'page' && shown.headings[0].startsWith('Summary ⟦zh-Hans⟧') && shown.headings.includes('Action items') && shown.headings.includes('Bookmarked moments'), JSON.stringify(shown.headings));
    assert(shown.citations >= 3 && !/\[s\d+\]/.test(shown.text), `citations: ${shown.citations}; text: ${shown.text.slice(0, 200)}`);
    const stored = await page(`return { view: await ${api}.notes.get(${JSON.stringify(afterId)}), meeting: (await ${api}.meetings.get(${JSON.stringify(afterId)})).meeting };`);
    const entry = stored.view.entries.find((e) => e.lang === 'zh-Hans');
    assert(stored.view.entries.length === 1 && entry.state === 'done' && entry.updatedAt > stored.meeting.startedAt, JSON.stringify(stored.view));
    assert(/\]\(#u-[^)]+\)/.test(entry.markdown) && !entry.markdown.includes('s99999'), 'the stored notes have no citation links, or kept an invented reference');
    assert(stored.meeting.mode === 'live' && stored.meeting.endedAt, JSON.stringify(stored.meeting));
    // A citation opens the transcript at that sentence.
    const cited = await ui(`const c = $('.citation', $('[data-testid=notes]')); const id = c.dataset.utteranceId; c.click(); await wait(600);
      return { id, tab: $('[data-testid=meeting-tab-transcript]').getAttribute('aria-current'), pointed: $('.sentence-focus')?.dataset.utteranceId ?? null, markers: $$('[data-testid=bookmark-marker]').length };`);
    assert(cited.tab === 'page' && cited.pointed === cited.id && cited.markers >= 1, JSON.stringify(cited));
    // A bookmark gets its label afterwards.
    await ui(`$('[data-testid=meeting-tab-bookmarks]').click(); await wait(100); const input = $('[data-testid=bookmark-item] input'); type(input, 'pricing risk'); input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));`); // leaving the field saves
    await until(`return (await ${api}.meetings.get(${JSON.stringify(afterId)})).bookmarks[0].label === 'pricing risk';`, 'the stored label');
  });

  await check('after the meeting: notes are copied and exported as Markdown, with the transcript, bookmarks and stored translations when asked', async () => {
    assert(afterId, 'the session of the earlier check is missing');
    const target = join(work, 'exported notes.md');
    // The save dialog and the clipboard are replaced: nothing of the person at this Mac is touched.
    await main.page(`globalThis.__copied = null; E.clipboard.writeText = (text) => { globalThis.__copied = text; };
      E.dialog.showSaveDialog = async (...args) => { globalThis.__saveOptions = args.at(-1); return { canceled: false, filePath: ${JSON.stringify(target)} }; }; return true;`);
    await ui(`$('[data-testid=meeting-tab-notes]').click(); await wait(200); button('Copy').click();`);
    await main.until(`return typeof globalThis.__copied === 'string';`, 'the copy');
    const copied = await main.page(`return globalThis.__copied;`);
    assert(copied.startsWith('# e2e after the meeting\n') && copied.includes('## Summary ⟦zh-Hans⟧') && !copied.includes('## Transcript') && !copied.includes('#u-'), copied.slice(0, 300));
    await ui(`$$('.notes-option input')[0].click(); await wait(100); button('Export…').click();`);
    await until(`return [...document.querySelectorAll('.notes-info')].some((p) => p.textContent === 'Saved.');`, 'the export to finish');
    const file = readFileSync(target, 'utf8');
    const suggested = await main.page(`return globalThis.__saveOptions.defaultPath;`);
    assert(suggested === 'e2e after the meeting.md', `suggested name: ${suggested}`);
    assert(file.includes('## Transcript') && /\*\*[^*]+\*\* · \d+:\d\d/.test(file) && file.includes('> ★ Bookmark') && file.includes('pricing risk'), file.slice(0, 600));
    // Regenerating on demand replaces the stored notes (one more request to the fake).
    const before = await page(`return (await ${api}.notes.get(${JSON.stringify(afterId)})).entries[0].updatedAt;`);
    await ui(`button('Write again').click();`);
    await until(`const e = (await ${api}.notes.get(${JSON.stringify(afterId)})).entries[0]; return e.state === 'done' && e.updatedAt > ${before};`, 'the rewritten notes', 20000);
    // This check's own meeting goes again: the checks after it find the meetings they expect.
    await ui(`button('Live').click();`);
    await page(`await ${api}.meetings.delete(${JSON.stringify(afterId)});`);
    assert((await page(`return (await ${api}.meetings.list()).every((m) => m.id !== ${JSON.stringify(afterId)});`)), 'the meeting of these checks was not removed');
  });

  await check('after the meeting: search finds sentences across meetings (also by two Chinese characters), highlights them and opens the transcript there', async () => {
    // Read-only: it searches the sample meetings and opens one; nothing is changed.
    await page(`await ${api}.settings.set({ autoNotes: false });`);
    await ui(`button('Meetings').click(); await wait(300); type($('input[type=search]'), '合同');`);
    await until(`return !!document.querySelector('[data-testid=search-group]');`, 'search results');
    const zh = await ui(`const groups = $$('[data-testid=search-group]'); return { titles: groups.map((g) => $('.meeting-title', g).textContent), marks: $$('mark').map((m) => m.textContent),
      first: $('[data-testid=search-snippet]').textContent, summary: $('.search-summary').textContent, replayBadge: groups.some((g) => /Replay/.test(g.textContent)) };`);
    assert(zh.titles.some((t) => t.startsWith('Sample: mixed')) && zh.marks.length >= 1 && zh.marks.every((m) => m === '合同') && zh.replayBadge, JSON.stringify(zh));
    // One character, and several words: the same box.
    for (const [query, expectMark] of [['销', '销'], ['vendor contract', 'vendor']]) {
      await ui(`type($('input[type=search]'), ${JSON.stringify(query)});`);
      await until(`return [...document.querySelectorAll('mark')].some((m) => m.textContent.toLowerCase() === ${JSON.stringify(expectMark)}) && !/Searching/.test(document.body.textContent);`, `results for "${query}"`);
    }
    await ui(`type($('input[type=search]'), 'zzzz-not-there');`);
    await until(`return !!document.querySelector('[data-testid=search-empty]');`, 'the empty result');
    // Open a result: the saved transcript, at that sentence.
    await ui(`type($('input[type=search]'), '销售团队');`);
    await until(`return [...document.querySelectorAll('mark')].some((m) => m.textContent === '销售团队');`, 'results for a longer Chinese query');
    const opened = await ui(`$('[data-testid=search-snippet]').click(); for (let i = 0; i < 40 && !$('.sentence-focus'); i++) await wait(50);
      return { heading: $('#transcript-title')?.textContent, pointed: $('.sentence-focus')?.textContent ?? null, tab: $('[data-testid=meeting-tab-transcript]')?.getAttribute('aria-current') };`);
    assert(opened.heading?.startsWith('Sample: mixed') && opened.tab === 'page' && opened.pointed?.includes('销售团队'), JSON.stringify(opened));
    await ui(`button('Live').click();`);
  });

  let moved = null;
  await check('overlay: its position and size are saved when it is moved', async () => {
    assert(overlay, 'the overlay did not open');
    await page(`await ${api}.overlay.setVisible(true); await ${api}.settings.set({ overlayOpacity: 0.6, overlayTextScale: 1.3 });`);
    // A changed shortcut too, set here so the check after the restart does not depend on another check.
    await page(`const h = (await ${api}.settings.get()).settings.hotkeys; await ${api}.settings.set({ hotkeys: { ...h, translateLatest: 'Control+Alt+Shift+Y' } });`);
    moved = await main.page(`const w = overlayWin(); const area = E.screen.getDisplayMatching(w.getBounds()).workArea;
      w.setBounds({ x: area.x + 40, y: area.y + 60, width: 520, height: 180 }); return w.getBounds();`);
    await sleep(900); // the position is saved shortly after the last move
    overlay.close();
  });

  // The second launch plays the quiet replay that the caption-list check below needs.
  await relaunch({ NOTE_TAKER_REPLAY: quietReplay, NOTE_TAKER_REPLAY_SPEED: '1' });

  await check('overlay: position, size and settings persist across a restart', async () => {
    assert(moved, 'the overlay was not moved before the restart');
    const saved = JSON.parse(readFileSync(join(userData, 'overlay-window.json'), 'utf8'));
    assert(Object.values(saved.byDisplay).some((r) => r.x === moved.x && r.y === moved.y && r.width === 520 && r.height === 180), JSON.stringify(saved));
    assert((await page(`return (await ${api}.overlay.getState()).visible;`)) === false, 'the overlay opened by itself after a restart');
    await page(`await ${api}.overlay.setVisible(true);`);
    overlay = await overlayWindow();
    await overlay.until(`return !!document.querySelector('[data-testid=overlay]');`, 'the overlay page after the restart');
    const again = await main.page(`const w = overlayWin(); return { bounds: w.getBounds(), windowOpacity: w.getOpacity() };`);
    assert(JSON.stringify(again.bounds) === JSON.stringify(moved), `was ${JSON.stringify(moved)}, now ${JSON.stringify(again.bounds)}`);
    // M2-D-10: opacity fades the strip's background only; the window itself, and so the text, stays solid.
    const look = await overlay.page(`const o = document.querySelector('[data-testid=overlay]');
      return { bg: o.style.getPropertyValue('--overlay-bg-alpha'), backing: o.style.getPropertyValue('--overlay-backing-alpha'), painted: getComputedStyle(o).backgroundColor };`);
    assert(again.windowOpacity === 1 && look.bg === '0.6' && Number(look.backing) >= 0.88 && /0\.6\)$/.test(look.painted), JSON.stringify({ again, look }));
    await overlay.until(`return document.querySelector('[data-testid=overlay]').style.getPropertyValue('--caption-size') === '22.1px';`, 'the saved text size');
    const hotkeys = await page(`return (await ${api}.settings.get()).settings.hotkeys;`);
    assert(hotkeys.translateLatest === 'Control+Alt+Shift+Y', JSON.stringify(hotkeys));
    await page(`await ${api}.overlay.setVisible(false);`);
    overlay.close();
  });

  // M2-D-07 (fixed). Deterministic: the quiet replay is running (the list follows the live edge) and
  // no caption arrives for two minutes, so the translate click is the only thing that changes a height.
  await check('caption list: at the live edge, a turn that gets longer or shorter does not move the turns above it', async () => {
    // All 24 turns have arrived (the burst takes 2.5 s); from here on the log is silent for two minutes.
    await until(`return [...document.querySelectorAll('[data-testid=turn]')].some((t) => t.dataset.turnId.endsWith('q23')) && document.querySelector('[data-testid=session-status]').dataset.status === 'listening';`, 'the quiet replay on screen');
    // The log's turns are written to wrap differently once translated at the full caption width (760 px):
    // a window wide enough for the caption column to have it next to the side region.
    await main.page(`fullWin().setSize(1120, 720); return true;`);
    await until(`return window.innerWidth === 1120;`, 'the window to be 1120 wide');
    await sleep(1000); // every row measured
    const r = await page(`
      const list = document.querySelector('.captions-scroll');
      const turns = () => [...document.querySelectorAll('[data-testid=turn]')];
      const byId = (id) => turns().find((t) => t.dataset.turnId === id);
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const snap = (id) => { const all = turns(); const i = all.findIndex((t) => t.dataset.turnId === id);
        return { h: byId(id).getBoundingClientRect().height, scroll: list.scrollTop, max: list.scrollHeight - list.clientHeight,
          sentences: document.querySelectorAll('.sentence').length, partials: document.querySelectorAll('.partial').length,
          above: Object.fromEntries(all.slice(0, i).map((t) => [t.dataset.turnId, t.getBoundingClientRect().top])) }; };
      const moved = (a, b) => Math.max(0, ...Object.keys(a.above).filter((id) => id in b.above).map((id) => Math.abs(a.above[id] - b.above[id])));
      const toggle = async (id, display) => { byId(id).querySelector('[data-testid=translate-button]').click();
        for (let i = 0; i < 100; i++) { const t = byId(id); if (!t) return false; if (t.dataset.display === display && !t.querySelector('[data-testid=translate-button]').dataset.busy) break; await wait(50); }
        await wait(600); return !!byId(id); };
      const atStart = { scroll: list.scrollTop, max: list.scrollHeight - list.clientHeight, jump: !!document.querySelector('.jump-to-live'), turns: turns().length };
      // Turns on screen with at least two turns above them and one below (not the last: that one is the live edge itself),
      // nearest the bottom first.
      const top = list.getBoundingClientRect().top;
      const candidates = turns().slice(2, -1).filter((t) => t.getBoundingClientRect().top >= top).map((t) => t.dataset.turnId).reverse();
      let found = null;
      for (const id of candidates) {
        if (!byId(id)) continue; // scrolled out of the rendered range meanwhile
        const before = snap(id);
        if (!(await toggle(id, 'preferred'))) continue;
        const longer = snap(id);
        if (longer.h - before.h < 20) { await toggle(id, 'source'); continue; }
        if (!(await toggle(id, 'source'))) continue;
        const shorter = snap(id);
        // Once more from exactly the bottom: grow, press End (jump to live) so the list is pinned with the long
        // text in place, then shrink. Nothing above may move: the list keeps empty room under its last line instead.
        if (!(await toggle(id, 'preferred'))) continue;
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
        await wait(400);
        const pinned = snap(id);
        if (!(await toggle(id, 'source'))) continue;
        const afterPinned = snap(id);
        const slack = parseFloat(document.querySelector('.captions-slack').style.height) || 0;
        const fromBottom = { pinnedAtBottom: Math.abs(pinned.scroll - pinned.max) <= 1, movedOnShrinkFromBottom: moved(pinned, afterPinned), slack, scrollKept: Math.abs(pinned.scroll - afterPinned.scroll) <= 0.5 };
        found = { ...fromBottom, id, grewBy: longer.h - before.h, shrankBy: longer.h - shorter.h, movedOnGrow: moved(before, longer), movedOnShrink: moved(longer, shorter), movedOverall: moved(before, shorter),
          compared: Object.keys(before.above).length, scroll: [before.scroll, longer.scroll, shorter.scroll], sentences: [before.sentences, longer.sentences, shorter.sentences], partials: before.partials + longer.partials + shorter.partials };
        break;
      }
      return { atStart, found, tried: candidates.length, stillFollowing: !document.querySelector('.jump-to-live'), status: document.querySelector('[data-testid=session-status]').dataset.status };`);
    assert(Math.abs(r.atStart.scroll - r.atStart.max) <= 1 && r.atStart.max > 0 && !r.atStart.jump, `the list was not at the live edge: ${JSON.stringify(r.atStart)}`);
    assert(r.found, `no turn changed height among ${r.tried} tried`);
    console.log(`      turn grew by ${r.found.grewBy}px then shrank by ${r.found.shrankBy}px; the ${r.found.compared} turns above moved ${r.found.movedOnGrow}px and ${r.found.movedOnShrink}px`);
    assert(r.found.compared >= 2 && r.found.movedOnGrow <= 0.5 && r.found.movedOnShrink <= 0.5 && r.found.movedOverall <= 0.5, JSON.stringify(r.found));
    console.log(`      shrinking from exactly the bottom: turns above moved ${r.found.movedOnShrinkFromBottom}px; ${r.found.slack}px of room kept under the last line`);
    assert(r.found.pinnedAtBottom && r.found.movedOnShrinkFromBottom <= 0.5 && r.found.scrollKept && r.found.slack >= 20, JSON.stringify(r.found));
    assert(new Set(r.found.sentences).size === 1 && r.found.partials === 0, `captions changed during the measurement: ${JSON.stringify(r.found)}`);
    assert(r.status === 'listening' && r.stillFollowing, `no longer following: ${JSON.stringify(r)}`);
    await main.page(`fullWin().setSize(980, 720); return true;`);
    await stop();
    await until(`return (await ${api}.session.getState()).status === 'idle';`, 'the quiet replay to stop');
  });

  // A hidden window is not rendered: no frames, no resize or scroll events. Captions still reach
  // the page. The list must be at the newest text while hidden (it works from the DOM, not from
  // measurements that only arrive with a frame) and when the window is shown again.
  await check('caption list: follows captions that arrive while the window is hidden, and is in place when it comes back', async () => {
    const state = `const list = document.querySelector('.captions-scroll'); const sizer = document.querySelector('.captions-sizer');
      const rows = [...document.querySelectorAll('.captions-row')];
      return { visibility: document.visibilityState, top: list.scrollTop, max: list.scrollHeight - list.clientHeight,
        text: [...document.querySelectorAll('.sentence, .partial')].map((e) => e.textContent).join('').length,
        newestBelowView: Math.round(rows.at(-1).getBoundingClientRect().bottom - list.getBoundingClientRect().bottom),
        behind: Math.round(rows.at(-1).getBoundingClientRect().bottom + 20 - sizer.getBoundingClientRect().bottom),
        jump: !!document.querySelector('.jump-to-live'), status: document.querySelector('[data-testid=session-status]').dataset.status };`;
    await menuItem('Developer', 'Replay: English, 3 speakers (4x)');
    // The new replay's own turns are on screen (not the previous meeting's, which stay until it starts) ...
    await until(`return document.querySelector('[data-testid=session-status]').dataset.status === 'listening'
      && ![...document.querySelectorAll('[data-testid=turn]')].some((t) => /q\\d+$/.test(t.dataset.turnId)) && document.querySelectorAll('.sentence').length >= 2;`, 'the replay to start');
    // ... and visible until the list has outgrown the window, so that "at the newest text" means something.
    await until(`const list = document.querySelector('.captions-scroll'); return !!list && list.scrollHeight - list.clientHeight > 100;`, 'the replay to fill the window', 30000);
    const shown = await page(state);
    // Hidden until clearly more text has arrived. Something outside the test can bring the window
    // back (macOS re-activating the app when someone clicks its Dock icon); the snapshot only
    // counts if the window was still hidden when it was taken, so the hiding is repeated if not.
    let hidden = null;
    for (let attempt = 0; attempt < 3 && !hidden; attempt++) {
      await main.page(`fullWin().hide(); return true;`);
      await until(`return document.visibilityState === 'hidden';`, 'the page to notice it is hidden');
      const textBefore = (await page(state)).text;
      await until(`return [...document.querySelectorAll('.sentence, .partial')].map((e) => e.textContent).join('').length >= ${textBefore} + 120;`, 'captions to arrive in the hidden window', 30000);
      const snapshot = await page(state);
      if (snapshot.visibility === 'hidden') hidden = snapshot;
    }
    assert(hidden, 'the window did not stay hidden long enough to check (three attempts)');
    await main.page(`fullWin().showInactive(); return true;`);
    await until(`return document.visibilityState === 'visible';`, 'the page to notice it is shown');
    await sleep(700);
    const back = await page(state);
    await stop();
    await until(`return (await ${api}.session.getState()).status === 'idle';`, 'the replay to stop');
    assert(hidden.visibility === 'hidden' && hidden.text > shown.text, `no captions arrived while hidden: ${JSON.stringify({ shown, hidden })}`);
    assert(hidden.status === 'listening' && Math.abs(hidden.top - hidden.max) <= 1 && hidden.newestBelowView <= 0 && !hidden.jump, `while hidden: ${JSON.stringify(hidden)}`);
    // (The replay may have played to its end by now; the position is what matters.)
    assert(Math.abs(back.top - back.max) <= 1 && back.newestBelowView <= 0 && back.behind === 0 && !back.jump, `after showing it again: ${JSON.stringify(back)}`);
  });

  // M2-D-08 (fixed).
  await check('launch replay: a path relative to the app directory is found from any working directory', async () => {
    const before = await page(`return (await ${api}.meetings.list()).filter((m) => m.title.startsWith('Sample: mixed')).length;`);
    await relaunch({ NOTE_TAKER_REPLAY: 'fixtures/replay/mixed-language.jsonl', NOTE_TAKER_REPLAY_SPEED: '20' }, '/');
    await until(`return (await ${api}.meetings.list()).filter((m) => m.title.startsWith('Sample: mixed')).length === ${before} + 1 && (await ${api}.session.getState()).status === 'idle';`, 'the replay to run');
    assert((await page(`return document.querySelectorAll('[data-testid=turn]').length;`)) === 6, 'the replayed turns are not on screen');
  });

  await check('launch replay: a log that cannot be read shows the replay-failed banner, and saves no meeting', async () => {
    const before = await page(`return (await ${api}.meetings.list()).length;`);
    await relaunch({ NOTE_TAKER_REPLAY: 'fixtures/replay/no-such-log.jsonl' }, '/');
    await until(`return document.querySelector('[data-testid=session-error]')?.dataset.errorCode === 'replay-failed';`, 'the replay-failed banner');
    const seen = await page(`return { banner: document.querySelector('[data-testid=session-error]').textContent, status: document.querySelector('[data-testid=session-status]').textContent, meetings: (await ${api}.meetings.list()).length };`);
    assert(/could not be played/.test(seen.banner) && seen.banner.includes(join(root, 'fixtures/replay/no-such-log.jsonl')), seen.banner);
    assert(seen.meetings === before, `meetings ${before} -> ${seen.meetings}`);
    assert(/replay log could not be played/.test(await main.page(`return T.describe().tray.statusLabel;`)), 'the menu-bar item does not name the replay failure');
  });

  /* ------------------------------------------------ M3-H: key points and "Catch me up" */
  // Each check launches the app itself, so any one of them can be run alone with --only.
  const english = join(root, 'fixtures/replay/english-3-speakers.jsonl');
  const insightsLog = () => {
    const file = join(userData, 'insights-latency.jsonl');
    return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
  };
  const sentences = `document.querySelectorAll('.sentence').length`;
  const kpItems = `[...document.querySelectorAll('.kp-item')].map((li) => ({ id: li.dataset.itemId, text: li.textContent, top: Math.round(li.getBoundingClientRect().top) }))`;
  const startInsightsRun = async (speed, extraEnv = {}) => {
    await relaunch({ NOTE_TAKER_REPLAY: english, NOTE_TAKER_REPLAY_SPEED: String(speed), ...extraEnv });
    await page(`await ${api}.settings.set({ preferredLang: 'zh-Hans', keyPointsBackground: false, catchUpMinutes: 2 });`);
    await until(`return document.querySelector('[data-testid=session-status]').dataset.status === 'listening' && ${sentences} >= 6;`, 'the replay to be under way', 40000);
    return page(`return (await ${api}.session.getState()).meetingId;`);
  };

  await check('key points: nothing is summarized while the panel is closed; opening it mid-meeting catches up; a failure offers "Try again"; Stop adds the rest without moving what was there', async () => {
    const before = insightsLog().length;
    // The first key-points request of this run fails once; the second answer is unusable once (and is asked for again).
    const meetingId = await startInsightsRun(5, { NOTE_TAKER_FAKE_INSIGHTS_FAIL_ONCE: 'launch date', NOTE_TAKER_FAKE_INSIGHTS_BAD_ONCE: 'launch date' });
    const closed = await page(`return { open: document.querySelector('[data-testid=key-points-panel]').dataset.open, stored: (await ${api}.meetings.get(${JSON.stringify(meetingId)})).keyPoints };`);
    assert(closed.open === 'false' && closed.stored === null, `collapsed by default, nothing stored: ${JSON.stringify(closed)}`);
    assert(insightsLog().length === before, 'a summary was requested while the panel was closed');

    await page(`document.querySelector('[data-testid=key-points-button]').click(); return true;`);
    await until(`return document.querySelector('[data-testid=key-points-error]')?.dataset.errorCode === 'overloaded';`, 'the error state after the failed first update');
    const failed = await page(`return { text: document.querySelector('[data-testid=key-points-error]').textContent, items: document.querySelectorAll('.kp-item').length, stored: (await ${api}.meetings.get(${JSON.stringify(meetingId)})).keyPoints };`);
    assert(/Try again/.test(failed.text) && failed.items === 0 && failed.stored === null, JSON.stringify(failed));

    await page(`[...document.querySelectorAll('[data-testid=key-points-error] button')].find((b) => b.textContent === 'Try again').click(); return true;`);
    await until(`return document.querySelectorAll('.kp-item').length >= 2 && !document.querySelector('[data-testid=key-points-error]');`, 'key points after "Try again"');
    const first = await page(`return { items: ${kpItems}, heads: [...document.querySelectorAll('.kp-section h3')].map((h) => h.textContent), lang: document.querySelector('[data-testid=key-points-lists]').lang,
      updated: document.querySelector('[data-testid=key-points-updated]').textContent, speakerClass: document.querySelector('.kp-speaker').className };`);
    assert(first.items.every((i) => i.text.startsWith('⟦zh-Hans⟧')) && first.lang === 'zh-Hans', `not in my language: ${JSON.stringify(first.items)}`);
    assert(first.heads.includes('Decisions') && first.heads.includes('Action items') && first.heads.some((h) => /^(Speaker \d|Me)$/.test(h)), `sections: ${first.heads}`);
    assert(/^Updated \d/.test(first.updated) && /speaker-(self|\d)/.test(first.speakerClass), JSON.stringify(first));
    const log = insightsLog().slice(before).filter((e) => e.kind === 'key-points');
    assert(log.length === 2 && log[0].outcome === 'overloaded' && log[1].outcome === 'ok' && log[1].requests === 2, `failed once, then unusable once and repaired: ${JSON.stringify(log.map((e) => [e.reason, e.outcome, e.requests]))}`);
    assert(!JSON.stringify(log).includes('launch'), 'the latency log holds transcript text');

    // A rename shows in the panel without a new summary.
    const speakerKey = await page(`return document.querySelector('.kp-section[data-speaker]').dataset.speaker;`);
    await page(`await ${api}.speakers.rename({ meetingId: ${JSON.stringify(meetingId)}, speakerKey: ${JSON.stringify(speakerKey)}, displayName: 'Priya' }); return true;`);
    await until(`return document.querySelector('.kp-section[data-speaker] h3').textContent === 'Priya';`, 'the renamed speaker in the panel');

    // The replay plays to its end; Stop makes the final update.
    await until(`return (await ${api}.session.getState()).status === 'idle' && (await ${api}.meetings.get(${JSON.stringify(meetingId)})).keyPoints?.behind === 0
      && document.querySelector('[data-testid=key-points-panel]').dataset.updating === 'false';`, 'the final update at Stop', 60000);
    const last = await page(`return { items: ${kpItems}, total: ${sentences} };`);
    assert(last.items.length > first.items.length, `Stop added nothing: ${first.items.length} -> ${last.items.length}`);
    const ids = last.items.map((i) => i.id);
    assert(new Set(ids).size === ids.length, `an id is used twice: ${ids}`);
    // Every item that was there is still there with the same text, and in the same order.
    const kept = last.items.filter((i) => first.items.some((f) => f.id === i.id));
    assert(JSON.stringify(kept.map((i) => [i.id, i.text])) === JSON.stringify(first.items.map((i) => [i.id, i.text])), `existing items changed: ${JSON.stringify(first.items)} -> ${JSON.stringify(kept)}`);
    // Stored, and what is stored is what the panel shows.
    const stored = await page(`const k = (await ${api}.meetings.get(${JSON.stringify(meetingId)})).keyPoints; const s = k.state;
      return { lang: k.lang, ids: [...Object.values(s.speakers).flatMap((v) => v.points), ...s.decisions, ...s.actionItems].map((i) => i.id), sources: [...Object.values(s.speakers).flatMap((v) => v.points), ...s.decisions, ...s.actionItems].every((i) => i.sourceUtteranceIds.length > 0) };`);
    assert(stored.lang === 'zh-Hans' && stored.sources && JSON.stringify(stored.ids) === JSON.stringify(ids), `stored ${JSON.stringify(stored)} vs shown ${ids}`);
  });

  await check('key points: a click on an item shows its sentence in the transcript; the region is a column beside the captions on a wide window and a sheet under them on a narrow one, and is gone when closed; a saved meeting shows the stored points', async () => {
    const meetingId = await startInsightsRun(20);
    await page(`document.querySelector('[data-testid=key-points-button]').click(); return true;`);
    await until(`return (await ${api}.session.getState()).status === 'idle' && document.querySelectorAll('.kp-item .kp-link').length >= 3
      && document.querySelector('[data-testid=key-points-panel]').dataset.updating === 'false';`, 'the key points of the finished replay', 40000);

    // The first item is about an early sentence; the list is at its end.
    await page(`const list = document.querySelector('.captions-scroll'); list.scrollTop = list.scrollHeight; return true;`);
    const source = await page(`const k = (await ${api}.meetings.get(${JSON.stringify(meetingId)})).keyPoints.state; const first = Object.values(k.speakers)[0].points[0];
      document.querySelector('.kp-item[data-item-id="' + first.id + '"] .kp-link').click(); return first.sourceUtteranceIds[0];`);
    await until(`return !!document.querySelector('.sentence-focus');`, 'the source sentence to be highlighted');
    const shown = await page(`const el = document.querySelector('.sentence-focus'); const r = el.getBoundingClientRect(); const view = document.querySelector('.captions-scroll').getBoundingClientRect();
      return { id: el.dataset.utteranceId, inView: r.top >= view.top && r.bottom <= view.bottom, count: document.querySelectorAll('.sentence-focus').length };`);
    assert(shown.id === source && shown.inView && shown.count === 1, JSON.stringify({ shown, source }));
    await until(`return !document.querySelector('.sentence-focus');`, 'the highlight to fade');

    // Open (the replay has ended; the region stays as it was): a column beside the captions on a wide window, a sheet
    // under them on a narrow one. Closed: not there at all, and the captions have the whole width (M4-D-07).
    const liveItems = await page(`return ${kpItems}.map((i) => i.text);`);
    const widths = async () => page(`const el = document.querySelector('[data-testid=side-region]'); const region = el.getBoundingClientRect(); const captions = document.querySelector('.live-captions').getBoundingClientRect();
      return { captions: Math.round(captions.width), region: Math.round(region.width), regionHeight: Math.round(region.height), beside: region.left >= captions.right - 0.5, under: region.top >= captions.bottom - 0.5,
        captionsHeight: Math.round(captions.height), open: el.dataset.open, hidden: el.hidden, window: window.innerWidth, pageWidth: document.documentElement.scrollWidth };`);
    await main.page(`fullWin().setSize(1000, 700); return true;`);
    await until(`return window.innerWidth === 1000;`, 'the window to be 1000 wide');
    const wideOpen = await widths();
    assert(wideOpen.open === 'true' && wideOpen.beside && wideOpen.region >= 240 && wideOpen.captions >= 520 && wideOpen.captions + wideOpen.region === wideOpen.window, `wide: ${JSON.stringify(wideOpen)}`);
    await main.page(`fullWin().setSize(600, 700); return true;`);
    await until(`return window.innerWidth === 600;`, 'the window to be 600 wide');
    const narrowOpen = await widths();
    assert(narrowOpen.under && narrowOpen.regionHeight >= 120 && narrowOpen.regionHeight <= 300 && narrowOpen.captions === 600 && narrowOpen.pageWidth === 600 && narrowOpen.captionsHeight >= 200, `narrow, open: ${JSON.stringify(narrowOpen)}`);
    await page(`document.querySelector('[data-testid=side-region] .side-close').click(); return true;`);
    const narrowClosed = await widths();
    assert(narrowClosed.hidden && narrowClosed.region === 0 && narrowClosed.regionHeight === 0 && narrowClosed.captions === 600 && narrowClosed.captionsHeight > narrowOpen.captionsHeight, `narrow, closed: ${JSON.stringify(narrowClosed)}`);
    await main.page(`fullWin().setSize(1000, 700); return true;`);
    await until(`return window.innerWidth === 1000;`, 'the window to be 1000 wide again');
    const wideClosed = await widths();
    assert(wideClosed.hidden && wideClosed.region === 0 && wideClosed.captions === 1000, `wide, closed: ${JSON.stringify(wideClosed)}`);
    await main.page(`fullWin().setSize(980, 720); return true;`);

    // The saved meeting: the same points, from the store, with no new request.
    const before = insightsLog().length;
    const live = liveItems;
    await page(`[...document.querySelectorAll('.tab')].find((b) => b.textContent === 'Meetings').click(); return true;`);
    await until(`return document.querySelectorAll('[data-testid=meeting-item] .meeting-open').length > 0;`, 'the meetings list');
    await page(`document.querySelector('[data-testid=meeting-item] .meeting-open').click(); return true;`);
    await until(`return !!document.querySelector('.transcript-page [data-testid=key-points-panel]') && ${sentences} > 0;`, 'the saved transcript');
    assert((await page(`return document.querySelector('.transcript-page [data-testid=key-points-panel]').dataset.open;`)) === 'false', 'the panel of a saved meeting is not collapsed by default');
    await page(`document.querySelector('.transcript-page [data-testid=key-points-button]').click(); return true;`);
    await until(`return document.querySelectorAll('.kp-item').length > 0;`, 'the stored key points');
    const saved = await page(`return { items: ${kpItems}.map((i) => i.text), offer: [...document.querySelectorAll('.kp-offer button')].map((b) => b.textContent), updated: document.querySelector('[data-testid=key-points-updated]').textContent };`);
    assert(JSON.stringify(saved.items) === JSON.stringify(live) && saved.offer.length === 0 && /^Updated \d/.test(saved.updated), JSON.stringify({ saved, live }));
    await sleep(300);
    assert(insightsLog().length === before, 'opening a saved meeting asked the model for something');
  });

  await check('catch me up: one press gives a streamed summary of the last minutes beside the captions (which do not move), linked to its sentences, with the panel closed; first text under 1.5 s, complete under 4 s; the hotkey does the same', async () => {
    const before = insightsLog().length;
    const meetingId = await startInsightsRun(1);
    await until(`return ${sentences} >= 8;`, 'a few more sentences', 60000);
    assert((await page(`return document.querySelector('[data-testid=key-points-panel]').dataset.open;`)) === 'false', 'the panel is open');
    assert(!(await page(`return document.querySelector('[data-testid=catch-up-button]').disabled;`)), 'the button is disabled during a meeting with captions');

    const listBox = `(() => { const r = document.querySelector('.captions-scroll').getBoundingClientRect(); return [r.left, r.top, r.width, r.height].map(Math.round).join(','); })()`;
    const listBefore = await page(`return ${listBox};`);
    // Time from the click to the first summary text and to the finished card, sampled every frame in the page.
    const timing = await page(`const t0 = performance.now(); let first = null;
      document.querySelector('[data-testid=catch-up-button]').click();
      for (;;) {
        await new Promise(requestAnimationFrame);
        const card = document.querySelector('[data-testid=catch-up-card]');
        if (first === null && card?.querySelector('.catch-up-list li')?.textContent) first = performance.now() - t0;
        if (card?.dataset.status === 'done' || card?.dataset.status === 'failed') return { first, done: performance.now() - t0, status: card.dataset.status };
        if (performance.now() - t0 > 8000) return { first, done: null, status: card?.dataset.status ?? 'none' };
      }`);
    assert(timing.status === 'done' && timing.first !== null && timing.first < 1500 && timing.done < 4000, `timing: ${JSON.stringify(timing)}`);

    const card = await page(`const c = document.querySelector('[data-testid=catch-up-card]').getBoundingClientRect(); const list = document.querySelector('.captions-scroll'); const l = list.getBoundingClientRect();
      const lines = [...document.querySelectorAll('.turn-text')]; const lastLine = lines.at(-1).getBoundingClientRect();
      return { bullets: [...document.querySelectorAll('.catch-up-list li')].map((li) => li.textContent), links: document.querySelectorAll('.catch-up-list .kp-link').length, lang: document.querySelector('.catch-up-list').lang,
        apart: c.left >= l.right - 0.5 || c.top >= l.bottom - 0.5, inRegion: !!document.querySelector('[data-testid=side-region] [data-testid=catch-up-card]'), listBox: ${listBox},
        lastLineVisible: lastLine.bottom <= l.bottom + 1 && lastLine.top >= l.top, atLiveEdge: list.scrollHeight - list.scrollTop - list.clientHeight < 2,
        head: document.querySelector('.catch-up-head').textContent };`);
    assert(card.bullets.length >= 3 && card.bullets.length <= 5 && card.bullets.every((b) => b.startsWith('⟦zh-Hans⟧') && !/\[\d/.test(b)) && card.lang === 'zh-Hans', `bullets: ${JSON.stringify(card)}`);
    assert(card.links === card.bullets.length && /last 2 minutes/.test(card.head), JSON.stringify(card));
    assert(card.apart && card.inRegion && card.lastLineVisible && card.atLiveEdge, `the card covers captions or moved the live edge: ${JSON.stringify(card)}`);
    // The region opens for the card: the captions get narrower (one re-wrap), and the list keeps its place and height.
    const edges = (box) => box.split(',').filter((_, i) => i !== 2).join(',');
    assert(edges(card.listBox) === edges(listBefore), `M3-D-04: the caption list changed place or height when the card opened: ${listBefore} -> ${card.listBox}`);

    // No key points were made for it, and the log has the request without any text.
    const log = insightsLog().slice(before);
    assert(log.length === 1 && log[0].kind === 'catch-up' && log[0].reason === 'button' && log[0].outcome === 'ok' && log[0].firstTextMs < 1500 && log[0].completeMs < 4000, JSON.stringify(log));
    assert((await page(`return (await ${api}.meetings.get(${JSON.stringify(meetingId)})).keyPoints;`)) === null, 'key points were made although the panel is closed');

    // A bullet leads to its sentence.
    await page(`document.querySelector('.catch-up-list .kp-link').click(); return true;`);
    await until(`return !!document.querySelector('.sentence-focus');`, 'the bullet\'s sentence to be highlighted');
    await page(`document.querySelector('.catch-up-close').click(); return true;`);
    await until(`return !document.querySelector('[data-testid=catch-up-card]');`, 'the card to close');

    // The global hotkey.
    const hotkey = await main.page(`const h = T.describe().hotkeys.find((x) => x.action === 'catchUp'); T.simulate({ hotkey: 'catchUp' }); return h;`);
    assert(hotkey.state === 'registered' && hotkey.accelerator === 'Control+Alt+C', JSON.stringify(hotkey));
    await until(`return document.querySelector('[data-testid=catch-up-card]')?.dataset.status === 'done';`, 'the summary from the hotkey');
    assert(insightsLog().slice(before).at(-1).reason === 'hotkey', 'the hotkey request was not logged as one');
    await stop();
  });

  await check('catch me up in the overlay: the strip grows upward for the card and shrinks back; the caption lines do not move on screen', async () => {
    await startInsightsRun(1);
    await page(`await ${api}.overlay.setVisible(true); return true;`);
    const strip = await overlayWindow();
    try {
      await strip.until(`return !!document.querySelector('[data-testid=overlay]') && document.querySelectorAll('.sentence').length > 0;`, 'captions in the overlay');
      // Somewhere with room above, at a known size.
      await main.page(`const w = overlayWin(); const area = E.screen.getDisplayMatching(w.getBounds()).workArea; w.setBounds({ x: area.x + 40, y: area.y + area.height - 260, width: 700, height: 150 }); return true;`);
      await sleep(600);
      const measure = () => main.page(`const b = overlayWin().getBounds(); return { ...b, bottom: b.y + b.height, extra: T.describe().overlay.cardExtra };`);
      const lastLineFromBottom = () => strip.page(`const t = [...document.querySelectorAll('.overlay-turn')].at(-1).getBoundingClientRect(); return Math.round(window.innerHeight - t.bottom);`);
      const before = { bounds: await measure(), line: await lastLineFromBottom() };

      await strip.page(`document.querySelector('[data-slot=catch-up] button').click(); return true;`);
      await strip.until(`return document.querySelector('[data-testid=catch-up-card]')?.dataset.status === 'done';`, 'the summary in the overlay');
      const during = { bounds: await measure(), line: await lastLineFromBottom(), card: await strip.page(`const c = document.querySelector('.overlay-card').getBoundingClientRect(); const caps = document.querySelector('.overlay-captions').getBoundingClientRect();
        return { height: Math.round(c.height), aboveCaptions: c.bottom <= caps.top + 0.5, bullets: document.querySelectorAll('.catch-up-list li').length, links: document.querySelectorAll('.catch-up-list button').length, captionsHeight: Math.round(caps.height) };`) };
      assert(during.bounds.height === before.bounds.height + 150 && during.bounds.bottom === before.bounds.bottom && during.bounds.extra === 150, `the window did not grow upward by the card: ${JSON.stringify({ before: before.bounds, during: during.bounds })}`);
      assert(during.card.height === 150 && during.card.aboveCaptions && during.card.bullets >= 3 && during.card.links === 0, JSON.stringify(during.card));
      assert(Math.abs(during.line - before.line) <= 1, `the newest caption line moved: ${before.line} -> ${during.line} px from the bottom`);

      await strip.page(`document.querySelector('.catch-up-close').click(); return true;`);
      await strip.until(`return !document.querySelector('[data-testid=catch-up-card]');`, 'the card to close');
      await sleep(300);
      const after = await measure();
      assert(after.height === before.bounds.height && after.y === before.bounds.y && after.extra === 0, `the window did not go back to its size: ${JSON.stringify({ before: before.bounds, after })}`);
      // The grown size was never remembered as the overlay's own.
      await sleep(600);
      const saved = JSON.parse(readFileSync(join(userData, 'overlay-window.json'), 'utf8'));
      assert(Object.values(saved.byDisplay).every((r) => r.height === before.bounds.height), `saved overlay size: ${JSON.stringify(saved.byDisplay)}`);
    } finally {
      strip.close();
      await page(`await ${api}.overlay.setVisible(false); return true;`);
      await stop();
    }
  });

  /* ---- M3 layout (M3-D-02 to D-10): nothing is inserted into the caption flow, nothing sits on the line being spoken.
     Self-sufficient: run alone with --only "layout". ---- */

  // Watches every finished sentence, every 25 ms, from the page. Reports: a sentence that moved inside the
  // list (something was inserted above it, or it was re-wrapped), the list itself changing place or size,
  // and a sentence that moved on screen in a moment when no caption text arrived.
  const POSITION_MONITOR = `window.__positions = (() => {
    const seen = new Map(); const issues = []; let box = null; let captionKey = null; let grace = 0; let samples = 0;
    const tick = () => {
      const sc = document.querySelector('.captions-scroll'); const sizer = document.querySelector('.captions-sizer');
      if (!sc || !sizer) return;
      samples++;
      const b = sc.getBoundingClientRect();
      const now = [b.left, b.top, b.width, b.height].map(Math.round).join(',');
      if (box && box !== now) issues.push('the caption list changed place or size: ' + box + ' -> ' + now);
      box = now;
      const top = sizer.getBoundingClientRect().top;
      const sentences = [...sc.querySelectorAll('[data-utterance-id]')];
      const key = (sentences.at(-1)?.dataset.utteranceId ?? '') + ':' + (sc.querySelector('.partial')?.textContent ?? '') + ':' + sc.querySelectorAll('article.turn').length;
      if (key !== captionKey) grace = 4; // new caption text: the list may scroll for it, for a few samples
      captionKey = key;
      for (const el of sentences) {
        const id = el.dataset.utteranceId; const r = el.getBoundingClientRect(); const y = r.top - top; const prev = seen.get(id);
        if (prev) {
          if (Math.abs(prev.y - y) > 1 || Math.abs(prev.x - r.left) > 1 || Math.abs(prev.w - r.width) > 1) issues.push('a sentence moved inside the list: y ' + Math.round(prev.y) + ' -> ' + Math.round(y) + ', x ' + Math.round(prev.x) + ' -> ' + Math.round(r.left) + ', width ' + Math.round(prev.w) + ' -> ' + Math.round(r.width));
          else if (Math.abs(prev.screen - r.top) > 1 && grace <= 0) issues.push('a sentence moved on screen with no new caption: ' + Math.round(prev.screen) + ' -> ' + Math.round(r.top));
        }
        seen.set(id, { y, x: r.left, w: r.width, screen: r.top });
      }
      if (grace > 0) grace--;
    };
    const timer = setInterval(tick, 25);
    return { count: () => issues.length, stop: () => { clearInterval(timer); tick(); return { issues: [...new Set(issues)].slice(0, 8), sentences: seen.size, samples }; } };
  })(); return true;`;

  await check('layout: the side region is not there until asked for; opening and closing it keeps the reading position (paused and following); with it open, Catch me up, a bookmark, Ask, Key points and the end of the meeting move no finished sentence', async () => {
    await startInsightsRun(2);
    await main.page(`fullWin().setSize(980, 720); return true;`);
    await until(`const sc = document.querySelector('.captions-scroll'); return window.innerWidth === 980 && !!sc && sc.scrollHeight > sc.clientHeight + 320;`, 'a caption list that is full', 60000);
    const region = () => page(`const el = document.querySelector('[data-testid=side-region]'); const sc = document.querySelector('.captions-scroll'); const l = sc.getBoundingClientRect();
      const last = [...document.querySelectorAll('.turn-text')].at(-1).getBoundingClientRect();
      return { hidden: el.hidden, width: Math.round(el.getBoundingClientRect().width), tab: el.dataset.tab, tabsOnScreen: [...el.querySelectorAll('[role=tab]')].filter((t) => t.getBoundingClientRect().width > 0).length,
        list: [l.left, l.top, l.width, l.height].map(Math.round), below: Math.round(sc.scrollHeight - sc.clientHeight - sc.scrollTop), newestVisible: last.bottom <= l.bottom + 1 && last.top >= l.top - 1,
        jump: !!document.querySelector('.jump-to-live') };`);
    const closed = await region();
    assert(closed.hidden && closed.width === 0 && closed.tabsOnScreen === 0 && closed.list[2] === 980, `before anything is asked for: ${JSON.stringify(closed)}`);

    // 1. Paused in the middle (the reader scrolled up): the sentence at the top of the view stays where it is
    //    through the re-wrap, on opening and on closing.
    await page(`const sc = document.querySelector('.captions-scroll'); sc.scrollTop = sc.scrollTop - 260; return true;`);
    await until(`return !!document.querySelector('.jump-to-live');`, 'the list to be paused');
    await sleep(300);
    const topSentence = `(() => { const sc = document.querySelector('.captions-scroll'); const top = sc.getBoundingClientRect().top;
      for (const el of sc.querySelectorAll('[data-utterance-id]')) { const b = el.getBoundingClientRect(); if (b.bottom > top + 1) return { id: el.dataset.utteranceId, y: Math.round((b.top - top) * 10) / 10 }; } return null; })()`;
    const whereIs = (id) => page(`const sc = document.querySelector('.captions-scroll'); const el = [...sc.querySelectorAll('[data-utterance-id]')].find((x) => x.dataset.utteranceId === ${JSON.stringify(id)});
      return el ? Math.round((el.getBoundingClientRect().top - sc.getBoundingClientRect().top) * 10) / 10 : null;`);
    const reading = await page(`return ${topSentence};`);
    await page(`document.querySelector('[data-testid=key-points-button]').click();`);
    await until(`return !document.querySelector('[data-testid=side-region]').hidden;`, 'the region to open');
    await sleep(600);
    const pausedOpen = { region: await region(), y: await whereIs(reading.id) };
    await page(`document.querySelector('[data-testid=key-points-button]').click();`);
    await until(`return document.querySelector('[data-testid=side-region]').hidden;`, 'the region to close');
    await sleep(600);
    const pausedClosed = { region: await region(), y: await whereIs(reading.id) };
    console.log(`      paused: the sentence at the top of the view was at ${reading.y} px; with the region open ${pausedOpen.y} px (captions ${pausedOpen.region.list[2]} px wide); closed again ${pausedClosed.y} px`);
    assert(pausedOpen.region.width >= 240 && pausedOpen.region.list[2] === 980 - pausedOpen.region.width && pausedClosed.region.list[2] === 980, `the region did not open beside the captions and close to nothing: ${JSON.stringify({ pausedOpen, pausedClosed })}`);
    assert(pausedOpen.y !== null && Math.abs(pausedOpen.y - reading.y) <= 2 && pausedClosed.y !== null && Math.abs(pausedClosed.y - reading.y) <= 2, `the reading position moved: ${JSON.stringify({ reading, open: pausedOpen.y, closed: pausedClosed.y })}`);
    assert(pausedOpen.region.jump && pausedClosed.region.jump, 'the list started following again by itself');

    // 2. Following: the list stays at the newest text through opening and closing.
    await pressKey('End', 'End', 35);
    await until(`return !document.querySelector('.jump-to-live');`, 'the list to follow again');
    await sleep(300);
    await page(`document.querySelector('[data-testid=key-points-button]').click();`);
    await sleep(600);
    const followOpen = await region();
    await page(`document.querySelector('[data-testid=key-points-button]').click();`);
    await sleep(600);
    const followClosed = await region();
    for (const [what, at] of [['opening', followOpen], ['closing', followClosed]]) {
      assert(!at.jump && at.below <= 2 && at.newestVisible && at.list[1] === closed.list[1] && at.list[3] === closed.list[3], `following, after ${what} the region: ${JSON.stringify(at)}`);
    }

    // 3. With the region open: nothing that happens in it or in the bar moves a finished sentence.
    await page(`document.querySelector('[data-testid=key-points-button]').click();`);
    await until(`return document.querySelectorAll('.kp-item').length >= 1;`, 'the key points', 20000);
    await sleep(600);
    await page(POSITION_MONITOR);
    await sleep(500);
    const step = async (label, act, done) => {
      await act();
      await until(done, label, 20000);
      await sleep(400);
      const n = await page(`return window.__positions.count();`);
      console.log(`      ${label}: ${n === 0 ? 'nothing moved' : n + ' movement(s) so far'}`);
    };
    await step('Catch me up', () => page(`document.querySelector('[data-testid=catch-up-button]').click();`), `return document.querySelector('[data-testid=catch-up-card]')?.dataset.status === 'done';`);
    await step('a bookmark', () => page(`document.querySelector('[data-testid=bookmark-button]').click();`), `return document.querySelectorAll('[data-testid=bookmark-marker]').length >= 1;`);
    await step('Ask', async () => {
      await page(`document.querySelector('[data-testid=ask-button]').click();`);
      await until(`return document.activeElement === document.querySelector('[data-testid=ask] input');`, 'the question box to have the focus');
      await send('Input.insertText', { text: 'What was decided?' });
      await pressKey('Enter', 'Enter', 13);
    }, `return document.querySelectorAll('[data-testid=ask-entry]').length >= 1 && !document.querySelector('[data-testid=ask-pending]');`);
    // Inside the open region its tabs switch between the views.
    await step('Key points (the tab inside the region)', () => page(`document.querySelector('[data-testid=side-tab-keyPoints]').click();`), `return document.querySelector('[data-testid=side-region]').dataset.tab === 'keyPoints' && document.querySelectorAll('.kp-item').length >= 1;`);
    assert(await page(`return (await ${api}.session.getState()).status !== 'idle';`), 'the replay ended before the actions were done: nothing was tested against a running meeting');
    // The end of the meeting: the bar changes, the notes line appears in the top bar, and the last thing said stays where it is.
    await until(`return (await ${api}.session.getState()).status === 'idle' && !!document.querySelector('[data-testid=notes-bar]');`, 'the end of the meeting', 90000);
    await sleep(1200);
    const end = await page(`const sc = document.querySelector('.captions-scroll'); const last = [...document.querySelectorAll('.turn-text')].at(-1).getBoundingClientRect(); const l = sc.getBoundingClientRect();
      const notes = document.querySelector('[data-testid=notes-bar]').getBoundingClientRect();
      return { below: Math.round(sc.scrollHeight - sc.clientHeight - sc.scrollTop), lastVisible: last.bottom <= l.bottom + 1 && last.top >= l.top, notesInTopBar: !!document.querySelector('.top-bar [data-testid=notes-bar]'),
        notesOverList: !(notes.left >= l.right - 0.5 || notes.top >= l.bottom - 0.5 || notes.bottom <= l.top + 0.5), bar: Math.round(document.querySelector('.session-bar').getBoundingClientRect().height) };`);
    const seen = await page(`return window.__positions.stop();`);
    assert(seen.sentences >= 20 && seen.samples > 150, `the monitor saw too little: ${JSON.stringify(seen)}`);
    assert(seen.issues.length === 0, `finished text moved: ${JSON.stringify(seen.issues)}`);
    assert(end.below <= 2 && end.lastVisible && end.notesInTopBar && !end.notesOverList, `after the meeting ended: ${JSON.stringify(end)}`);
    console.log(`      ${seen.sentences} sentences watched over ${seen.samples} samples; after the end ${end.below} px below the view`);
    // 4. Closing the region after the end: the list is still at its end.
    await page(`document.querySelector('[data-testid=side-region] .side-close').click();`);
    await sleep(600);
    const endClosed = await region();
    assert(endClosed.hidden && endClosed.list[2] === 980 && endClosed.below <= 2 && endClosed.newestVisible, `after closing the region on the ended meeting: ${JSON.stringify(endClosed)}`);
  });

  await check('layout: the bottom bar is one row at 980 and at 480 px; each of Key points, Catch me up and Ask has one way in (a button, or an item of the "More" menu at 480 px); Terms is with the title before Start and in the menu during a meeting; at 480 px the region opens under the captions and the newest line stays visible', async () => {
    // A live session, so the meeting has its own terms (a replay has none).
    await relaunch({});
    await page(`await ${api}.settings.set({ sttProvider: 'mock', keepRawAudio: false, preferredLang: 'zh-Hans', keyPointsBackground: false });`);
    const bar = () => page(`const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.left >= 0 && r.right <= innerWidth + 0.5; };
      const b = document.querySelector('.session-bar'); const items = [...b.querySelectorAll('button, input[type=text], fieldset, [data-testid=session-status]')].filter((el) => el.getBoundingClientRect().width > 0);
      const tops = items.map((el) => Math.round(el.getBoundingClientRect().top + el.getBoundingClientRect().height / 2)); const region = document.querySelector('[data-testid=side-region]');
      return { height: Math.round(b.getBoundingClientRect().height), names: items.map((el) => el.dataset.testid ?? el.getAttribute('aria-label') ?? el.textContent.trim()), allInside: items.every(vis),
        oneRow: Math.max(...tops) - Math.min(...tops) <= 6, regionWidth: region ? Math.round(region.getBoundingClientRect().width) : null, regionHeight: region ? Math.round(region.getBoundingClientRect().height) : null,
        termsWithTitle: !!b.querySelector('.title-group [data-testid=terms-button]'), page: document.documentElement.scrollWidth, win: innerWidth };`);
    const size = async (width, height) => {
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 0, mobile: false });
      await until(`return innerWidth === ${width};`, `a ${width} px window`);
      await sleep(300);
    };
    const menu = async () => {
      await page(`document.querySelector('.session-bar [data-testid=bar-menu-button]').click();`);
      await until(`return !document.querySelector('.session-bar [data-testid=bar-menu]').hidden;`, 'the More menu');
      return page(`return [...document.querySelectorAll('.session-bar [data-testid=bar-menu] [role=menuitem]')].map((i) => i.dataset.testid.replace('bar-menu-', ''));`);
    };
    const closeMenu = async () => {
      await pressKey('Escape', 'Escape', 27);
      await until(`return document.querySelector('.session-bar [data-testid=bar-menu]').hidden;`, 'the menu to close');
    };
    try {
      // Before Start: only what starts a meeting; Terms belongs to the title's field group.
      await size(980, 688);
      await page(`[...document.querySelectorAll('.top-bar .tab')].find((b) => b.textContent.trim() === 'Live').click();`);
      const idleWide = await bar();
      assert(idleWide.height <= 50 && idleWide.oneRow && idleWide.allInside && idleWide.termsWithTitle, `idle at 980 px: ${JSON.stringify(idleWide)}`);
      assert(idleWide.names.includes('Start') && idleWide.names.includes('Meeting type') && !idleWide.names.some((n) => /catch-up|ask-button|key-points|bookmark|Stop|bar-menu/.test(n)), `idle at 980 px the bar holds ${JSON.stringify(idleWide.names)}`);
      await size(480, 360);
      const idleNarrow = await bar();
      assert(idleNarrow.height <= 50 && idleNarrow.oneRow && idleNarrow.allInside && idleNarrow.page === 480, `idle at 480 px: ${JSON.stringify(idleNarrow)}`);
      assert(idleNarrow.names.includes('Start') && idleNarrow.names.includes('Meeting type') && !idleNarrow.names.includes('terms-button') && idleNarrow.names.includes('bar-menu-button'), `idle at 480 px the bar holds ${JSON.stringify(idleNarrow.names)}`);
      assert(JSON.stringify(await menu()) === JSON.stringify(['terms']), 'idle at 480 px the More menu is not just Terms');
      await closeMenu();

      // In session at 980 px: buttons for the three views, Terms in the menu and nowhere else.
      await size(980, 688);
      await startLive({ scenario: 'room', title: 'e2e layout bar' });
      await until(`return document.querySelector('[data-testid=session-status]').dataset.status === 'listening' && document.querySelectorAll('.sentence').length >= 1;`, 'a finished sentence', 30000);
      const wide = await bar();
      assert(wide.height <= 50 && wide.oneRow && wide.allInside && wide.page === 980 && wide.regionWidth === 0, `in session at 980 px: ${JSON.stringify(wide)}`);
      assert(JSON.stringify(wide.names.filter((n) => !/Privacy/.test(n))) === JSON.stringify(['Stop', 'bookmark-button', 'key-points-button', 'catch-up-button', 'ask-button', 'bar-menu-button', 'session-status']), `in session at 980 px the bar holds ${JSON.stringify(wide.names)}`);
      assert(JSON.stringify(await menu()) === JSON.stringify(['terms']), 'in session at 980 px the More menu is not just Terms');
      await closeMenu();
      assert(await page(`return [...document.querySelectorAll('[data-testid=side-region] [role=tab]')].every((t) => t.getBoundingClientRect().width === 0);`), 'the tabs of the closed region are on screen: a second way in');

      // In session at 480 px: the three views are items of the menu.
      await size(480, 360);
      const narrow = await bar();
      assert(narrow.height <= 50 && narrow.oneRow && narrow.allInside && narrow.page === 480 && narrow.regionHeight === 0, `in session at 480 px: ${JSON.stringify(narrow)}`);
      assert(JSON.stringify(narrow.names.filter((n) => !/Privacy/.test(n))) === JSON.stringify(['Stop', 'bookmark-button', 'bar-menu-button', 'session-status']), `in session at 480 px the bar holds ${JSON.stringify(narrow.names)}`);
      const items = await menu();
      assert(JSON.stringify(items) === JSON.stringify(['keyPoints', 'catchUp', 'ask', 'terms']), `the More menu at 480 px: ${JSON.stringify(items)}`);
      // From the keyboard: the first item has the focus, the arrows move, Enter chooses.
      const focused = await page(`return document.activeElement?.dataset.testid;`);
      await pressKey('ArrowDown', 'ArrowDown', 40);
      await pressKey('ArrowDown', 'ArrowDown', 40);
      const moved = await page(`return document.activeElement?.dataset.testid;`);
      assert(focused === 'bar-menu-keyPoints' && moved === 'bar-menu-ask', `menu focus: ${focused} then ${moved}`);
      // The sheet: under the captions, the newest line in view, the same height from view to view.
      const sheet = async (pick) => {
        await pick();
        await sleep(500);
        return page(`const l = document.querySelector('.captions-scroll').getBoundingClientRect(); const region = document.querySelector('[data-testid=side-region]').getBoundingClientRect();
          const last = [...document.querySelectorAll('.turn-text')].at(-1).getBoundingClientRect();
          return { tab: document.querySelector('[data-testid=side-region]').dataset.tab, list: Math.round(l.height), sheet: Math.round(region.height), under: region.top >= l.bottom - 1,
            newestVisible: last.bottom <= l.bottom + 1 && last.bottom - 28 >= l.top - 1, menuClosed: document.querySelector('.session-bar [data-testid=bar-menu]').hidden, page: document.documentElement.scrollWidth };`);
      };
      const ask = await sheet(() => page(`document.activeElement.click();`));
      assert(ask.tab === 'ask' && ask.menuClosed && ask.under && ask.newestVisible && ask.list >= 84 && ask.sheet >= 120 && ask.page === 480, `Ask at 480 px: ${JSON.stringify(ask)}`);
      const kp = await sheet(() => page(`document.querySelector('[data-testid=side-tab-keyPoints]').click();`));
      assert(kp.tab === 'keyPoints' && kp.under && kp.newestVisible && kp.list === ask.list, `Key points at 480 px (the sheet keeps its height from view to view): ${JSON.stringify({ kp, ask })}`);
      await page(`document.querySelector('[data-testid=side-region] .side-close').click();`);
      await until(`return document.querySelector('[data-testid=side-region]').hidden;`, 'the sheet to close');
      assert((await bar()).regionHeight === 0, 'the closed sheet still takes room');

      await stop();
      await until(`return (await ${api}.session.getState()).status === 'idle' && !document.querySelector('.button-stop');`, 'the session to stop');
      assert((await bar()).height === narrow.height && wide.height === idleWide.height, 'the bar changes height when the session ends');
    } finally {
      await send('Emulation.clearDeviceMetricsOverride');
      if (await page(`return (await ${api}.session.getState()).status !== 'idle';`)) await stop();
    }
  });

  await check('layout: the overlay fills its strip with whole lines of the newest turns (no cut header), the bookmark count is clear of the pause button, and a card closed in the full window closes in the overlay', async () => {
    await startInsightsRun(2);
    await page(`await ${api}.overlay.setVisible(true); return true;`);
    const strip = await overlayWindow();
    try {
      await strip.until(`return !!document.querySelector('[data-testid=overlay]') && document.querySelectorAll('.overlay-turn').length >= 2;`, 'captions in the overlay');
      await main.page(`const w = overlayWin(); const area = E.screen.getDisplayMatching(w.getBounds()).workArea; w.setBounds({ x: area.x + 40, y: area.y + area.height - 260, width: 700, height: 148 }); return true;`);
      await sleep(600);
      // M3-D-09, sampled while captions arrive.
      const fill = `const area = document.querySelector('.overlay-captions'); const ab = area.getBoundingClientRect(); const inset = parseFloat((area.style.clipPath.match(/inset\\(([0-9.]+)px/) ?? [0, 0])[1]); const top = ab.top + inset;
        const rows = [...document.querySelectorAll('.overlay-turn')].filter((row) => row.style.visibility !== 'hidden');
        let lines = 0; let cutHeader = false; let cutLine = false; let lineHeight = 0;
        for (const row of rows) {
          const text = [...row.querySelectorAll('.turn-text')].at(-1); const tb = text.getBoundingClientRect(); lineHeight = parseFloat(getComputedStyle(text).lineHeight);
          const head = row.querySelector('.turn-head').getBoundingClientRect();
          if (head.top < top - 0.5 && head.bottom > top + 0.5) cutHeader = true;
          const shown = (tb.bottom - Math.max(tb.top, top)) / lineHeight;
          if (Math.abs(shown - Math.round(shown)) > 0.1) cutLine = true;
          lines += Math.max(0, Math.round(shown));
        }
        const room = rows.length ? Math.max(0, rows[0].getBoundingClientRect().top - top) : 0;
        const olderText = document.querySelectorAll('.overlay-turn').length > rows.length || inset > 0;
        return { lines, cutHeader, cutLine, room: Math.round(room), lineHeight, olderText };`;
      const samples = [];
      for (let i = 0; i < 10; i++) {
        samples.push(await strip.page(fill));
        await sleep(900);
      }
      assert(samples.every((f) => !f.cutHeader && !f.cutLine), `a header or a line is cut: ${JSON.stringify(samples.filter((f) => f.cutHeader || f.cutLine))}`);
      assert(samples.every((f) => f.lines >= 2), `fewer than two lines in a 148 px strip: ${JSON.stringify(samples.map((f) => f.lines))}`);
      assert(samples.some((f) => f.lines >= 3), `never three lines: ${JSON.stringify(samples.map((f) => f.lines))}`);
      console.log(`      lines shown over 10 samples at 148 px: ${samples.map((f) => f.lines).join(' ')}`);

      // M3-D-08.
      await strip.page(`document.querySelector('[data-testid=bookmark-button]').click(); return true;`);
      await strip.until(`return !!document.querySelector('.bookmark-count');`, 'the bookmark count');
      const spacing = await strip.page(`const b = document.querySelector('[data-testid=bookmark-button]'); const c = b.querySelector('.bookmark-count').getBoundingClientRect(); const next = b.nextElementSibling.getBoundingClientRect();
        return { inside: c.right <= b.getBoundingClientRect().right + 0.5, gap: Math.round(next.left - c.right) };`);
      assert(spacing.inside && spacing.gap >= 6, `the bookmark count and the pause button: ${JSON.stringify(spacing)}`);

      // M3-D-07: asked for in the overlay, closed in the full window.
      const height = () => main.page(`return overlayWin().getBounds().height;`);
      const before = await height();
      await strip.page(`document.querySelector('[data-slot=catch-up] button').click(); return true;`);
      await strip.until(`return document.querySelector('[data-testid=catch-up-card]')?.dataset.status === 'done';`, 'the summary in the overlay');
      await until(`return document.querySelector('[data-testid=catch-up-card]')?.dataset.status === 'done';`, 'the same summary in the full window');
      const grown = await height();
      await page(`document.querySelector('[data-testid=catch-up-card] .catch-up-close').click(); return true;`);
      await strip.until(`return !document.querySelector('[data-testid=catch-up-card]');`, 'the card to close in the overlay too');
      await sleep(600);
      const after = await height();
      assert(grown > before && after === before, `the overlay's height with the card ${grown}, before ${before}, after it was closed in the full window ${after}`);
    } finally {
      strip.close();
      await page(`await ${api}.overlay.setVisible(false); return true;`);
      if (await page(`return (await ${api}.session.getState()).status !== 'idle';`)) await stop();
    }
  });

  /* ---- M3 test pass (docs/m3/test-report.md). Each launches the app itself: run alone with --only "m3 pass". ---- */

  // M3-D-01. Speech providers tag Chinese as "zh"; "My language" is "zh-Hans". The pipeline-mock
  // log carries exactly such a turn, recorded from the mock provider.
  await check('m3 pass: a turn the provider tags "zh" gets no translate button when my language is zh-Hans', async () => {
    await relaunch({ NOTE_TAKER_REPLAY: join(root, 'fixtures/replay/pipeline-mock.jsonl'), NOTE_TAKER_REPLAY_SPEED: '20' });
    await page(`await ${api}.settings.set({ preferredLang: 'zh-Hans' });`);
    await until(`return (await ${api}.session.getState()).status === 'idle' && document.querySelectorAll('.turn-text[lang^=zh]').length > 0;`, 'the replay to finish', 30000);
    const zh = await page(`return [...document.querySelectorAll('article.turn')].filter((a) => a.querySelector('.turn-text').lang.startsWith('zh'))
      .map((a) => ({ lang: a.querySelector('.turn-text').lang, button: a.querySelector('[data-testid=translate-button]')?.getAttribute('aria-label') ?? null }));`);
    assert(zh.length > 0 && zh.every((t) => t.button === null), `Chinese turns: ${JSON.stringify(zh)}`);
  });

  // M3-D-02. When a session ends, the "meeting has ended" line is added above the captions; the
  // list must still show the last thing that was said.
  await check('m3 pass: after Stop the last caption line is still on screen', async () => {
    await relaunch({ NOTE_TAKER_REPLAY: join(root, 'fixtures/replay/english-3-speakers.jsonl'), NOTE_TAKER_REPLAY_SPEED: '20' });
    await until(`return (await ${api}.session.getState()).status === 'idle' && document.querySelectorAll('article.turn').length > 5;`, 'the replay to finish', 30000);
    await sleep(800);
    const end = await page(`const sc = document.querySelector('.captions-scroll'); const box = sc.getBoundingClientRect();
      return { listBottom: Math.round(box.bottom), contentBelow: Math.round(sc.scrollHeight - sc.clientHeight - sc.scrollTop), jump: !!document.querySelector('.jump-to-live') };`);
    assert(end.contentBelow <= 2, `${end.contentBelow} px of captions are below the visible list after the meeting ended (jump button: ${end.jump})`);
  });

  /* ------------------------------------------------ M4: glossary and "this is me" */
  // Each check launches the app itself, so either can be run alone with --only "m4".
  /** Types into a React-controlled field (the value is set the way a keystroke would set it). */
  const TYPE = `const type = (el, value) => { const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })); };`;
  const openSettings = async () => {
    await page(`[...document.querySelectorAll('.top-bar .tab')].find((b) => b.textContent.trim() === 'Settings').click();`);
    await until(`return [...document.querySelectorAll('.settings h2')].some((h) => h.textContent === 'Glossary');`, 'the Glossary section of Settings');
  };

  await check('m4 glossary: a term is added in Settings, a list is imported, the provider\'s limit is stated, and it all survives a restart', async () => {
    await relaunch({});
    await page(`await ${api}.glossary.import({ text: '', mode: 'replace' }); await ${api}.settings.set({ sttProvider: 'assemblyai' });`);
    await openSettings();
    await page(`${TYPE} const form = document.querySelector('form[aria-label="Add a glossary term"]'); const [term, note] = form.querySelectorAll('input');
      type(term, 'ARR'); type(note, 'annual recurring revenue; keep as ARR');`);
    await page(`document.querySelector('form[aria-label="Add a glossary term"] button[type=submit]').click();`);
    await until(`return [...document.querySelectorAll('[data-testid=glossary-list] .glossary-term')].some((el) => el.textContent === 'ARR');`, 'the new term in the list');
    assert(await page(`return document.querySelector('[data-testid=glossary-limit]') === null;`), 'a limit note is shown although one term fits every provider');

    // Import through the text box: 104 more terms than there were.
    await page(`const d = document.querySelector('details.glossary-text'); d.open = true;`);
    await until(`return !!document.querySelector('.glossary-textarea');`, 'the import box');
    const lines = Array.from({ length: 104 }, (_, i) => `term ${i + 1}`).join('\\n');
    await page(`${TYPE} type(document.querySelector('.glossary-textarea'), "ARR = this note is replaced\\n${lines}");
      [...document.querySelectorAll('.glossary-text-actions button')].find((b) => b.textContent.trim() === 'Add these lines').click();`);
    await until(`return document.querySelector('[data-testid=glossary-imported]')?.textContent.startsWith('104 added, 1 updated');`, 'the import result');
    const shown = await page(`return { count: document.querySelector('[data-testid=glossary-count]').textContent, limit: document.querySelector('[data-testid=glossary-limit]')?.textContent ?? '',
      overflow: document.documentElement.scrollWidth > innerWidth };`);
    assert(shown.count === '105 of 500 terms.', shown.count);
    assert(shown.limit.startsWith('AssemblyAI takes 100 terms of at most 50 characters each: the last 5 terms in this list are not sent to it.'), `limit note: ${shown.limit}`);
    assert(!shown.overflow, 'the Glossary section widens the page');

    await relaunch({});
    const stored = await page(`const v = await ${api}.glossary.get(); return { n: v.entries.length, first: v.entries[0] };`);
    assert(stored.n === 105 && stored.first.term === 'ARR' && stored.first.note === 'this note is replaced', JSON.stringify(stored));
    await page(`await ${api}.glossary.import({ text: '', mode: 'replace' }); await ${api}.settings.set({ sttProvider: 'mock' });`);
  });

  await check('m4 this is me: in an In room meeting, terms typed before Start are saved with it and sent to speech recognition; "This is me" labels one speaker "Me" everywhere, moves, persists, and is not offered Online', async () => {
    await relaunch({});
    await page(`await ${api}.settings.set({ sttProvider: 'mock', keepRawAudio: false }); await ${api}.glossary.import({ text: 'ARR = annual recurring revenue', mode: 'replace' });`);
    const logFrom = appLog.length;
    // Through the window: choose In room, type a term for this meeting, press Start.
    await page(`document.querySelector('input[name=scenario][value=room]').click(); document.querySelector('.session-controls [data-testid=terms-button]').click();`);
    await page(`${TYPE} const box = document.querySelector('.session-controls [data-testid=terms-popover]'); type(box.querySelector('input'), 'Kestrel = the Q3 project');`);
    await page(`[...document.querySelectorAll('.session-controls [data-testid=terms-popover] button')].find((b) => b.textContent.trim() === 'Add').click();`);
    await until(`return document.querySelector('.session-controls [data-testid=terms-button]').textContent === 'Terms (1)';`, 'the term in the draft');
    await page(`document.querySelector('.session-controls button[type=submit]').click();`);
    await until(`return document.querySelector('[data-testid=session-status]').dataset.status === 'listening';`, 'the listening indicator');
    const meetingId = await page(`return (await ${api}.session.getState()).meetingId;`);
    const terms = await page(`return (await ${api}.glossary.get({ meetingId: ${JSON.stringify(meetingId)} })).meetingEntries.map((e) => [e.term, e.note]);`);
    assert(JSON.stringify(terms) === JSON.stringify([['Kestrel', 'the Q3 project']]), `meeting terms: ${JSON.stringify(terms)}`);
    assert(/key terms: 2 of 2 sent to mock/.test(appLog.slice(logFrom)), 'the app log does not say that both key terms went to speech recognition');
    // During the meeting the terms are in the bar's "More" menu, not a button of the bar (M4-D-07).
    await until(`return !!document.querySelector('.session-bar [data-testid=bar-menu-button]');`, 'the More menu of the running meeting');
    assert(await page(`return !document.querySelector('.session-bar [data-testid=terms-button]');`), 'a Terms button is in the session bar during a meeting');
    await page(`document.querySelector('.session-bar [data-testid=bar-menu-button]').click();`);
    await until(`return !document.querySelector('[data-testid=bar-menu]').hidden;`, 'the menu');
    await page(`document.querySelector('[data-testid=bar-menu-terms]').click();`);
    await until(`const box = document.querySelector('.session-bar [data-testid=terms-popover]'); return !!box && !box.hidden && box.querySelectorAll('.terms-list li').length === 1 && document.querySelector('[data-testid=bar-menu]').hidden;`, 'the terms of the running meeting');
    await pressKey('Escape', 'Escape', 27);
    await until(`return document.querySelector('.session-bar [data-testid=terms-popover]').hidden;`, 'the terms panel to close');

    // Two different speakers with finished sentences (the mock's script, about 20 s of audio).
    const labels = `[...document.querySelectorAll('article.turn')].filter((t) => t.querySelector('.sentence')).map((t) => ({ label: t.querySelector('.speaker-label').textContent, me: t.querySelector('[data-testid=speaker-me]')?.textContent ?? null }))`;
    await until(`return new Set(${labels}.map((t) => t.label)).size >= 2;`, 'two speakers with captions', 45000);
    const before = await page(`return ${labels};`);
    assert(before.every((t) => /^Speaker \d$/.test(t.label) && t.me === 'This is me'), `nobody is "Me" at first, and every label offers the action: ${JSON.stringify(before)}`);
    const firstLabel = before[0].label;
    const otherLabel = before.find((t) => t.label !== firstLabel).label;
    const clickMe = (label) => page(`[...document.querySelectorAll('article.turn')].find((t) => t.querySelector('.speaker-label').textContent === ${JSON.stringify(label)}).querySelector('[data-testid=speaker-me]').click();`);
    const tops = `[...document.querySelectorAll('.sentence')].map((el) => Math.round(el.getBoundingClientRect().top))`;
    const topsBefore = await page(`return ${tops};`);
    await clickMe(firstLabel);
    await until(`return ${labels}.some((t) => t.label === 'Me');`, 'the label "Me"');
    const marked = await page(`return { turns: ${labels}, tops: ${tops}, selves: (await ${api}.meetings.get(${JSON.stringify(meetingId)})).speakers.filter((s) => s.isSelf).length };`);
    assert(!marked.turns.some((t) => t.label === firstLabel), `every turn of that speaker says "Me": ${JSON.stringify(marked.turns)}`);
    assert(marked.turns.filter((t) => t.label === 'Me').every((t) => t.me === 'Not me'), 'the marked speaker does not offer "Not me"');
    assert(marked.selves === 1, `${marked.selves} speakers are stored as me`);
    assert(JSON.stringify(marked.tops.slice(0, topsBefore.length)) === JSON.stringify(topsBefore), 'marking a speaker moved caption text');

    // Choosing another speaker moves the mark.
    await clickMe(otherLabel);
    await until(`const t = ${labels}; return t.some((x) => x.label === 'Me') && t.some((x) => x.label === ${JSON.stringify(firstLabel)});`, 'the mark to move');
    const moved = await page(`return (await ${api}.meetings.get(${JSON.stringify(meetingId)})).speakers.filter((s) => s.isSelf).map((s) => s.ordinal);`);
    assert(moved.length === 1 && `Speaker ${moved[0]}` === otherLabel, `stored as me: ${JSON.stringify(moved)}, expected ${otherLabel}`);

    await stop();
    const saved = await page(`return (await ${api}.meetings.get(${JSON.stringify(meetingId)})).speakers.filter((s) => s.isSelf).length;`);
    assert(saved === 1, 'the mark was not kept when the meeting ended');

    // Online: the microphone is "Me" by itself, and nothing offers to change that.
    const online = await startLive({ scenario: 'online', title: 'm4 online' });
    await until(`return document.querySelectorAll('article.turn .sentence').length > 0;`, 'a caption in the online meeting', 30000);
    const offered = await page(`return document.querySelectorAll('[data-testid=speaker-me]').length;`);
    const refused = await page(`const d = await ${api}.meetings.get(${JSON.stringify(online.meetingId)});
      try { await ${api}.speakers.setSelf({ meetingId: d.meeting.id, speakerKey: d.speakers[0].speakerKey, isSelf: true }); return 'accepted'; } catch (err) { return String(err.message); }`);
    await stop();
    assert(offered === 0, '"This is me" is offered in an online meeting');
    assert(/always "Me"/.test(refused), `speaker.setSelf in an online meeting: ${refused}`);
    await page(`await ${api}.glossary.import({ text: '', mode: 'replace' });`);
  });

  /* ------------------------------------------------ M4 workstream C */
  const mixed = join(root, 'fixtures/replay/mixed-language.jsonl');
  const renderingLog = () => insightsLog().filter((e) => e.reason === 'meeting-language');
  const kpTexts = `[...document.querySelectorAll('.kp-item')].map((li) => ({ id: li.dataset.itemId, text: (li.querySelector('.kp-link, .kp-text') ?? li).textContent }))`;
  /** A key press on the caption list, as a DOM event (the window may be covered, and the list reads `key` only). */
  const key = (k, init = '') => page(`const list = document.querySelector('.captions-scroll'); list.focus({ preventScroll: true });
    return list.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(k)}, bubbles: true, cancelable: true ${init} }));`);

  await check('M4 key points in the meeting\'s language: the switch translates the same items once, on demand, caches them, and a saved meeting has it too', async () => {
    const meetingId = await startInsightsRun(20);
    await page(`document.querySelector('[data-testid=key-points-button]').click(); return true;`);
    await until(`return (await ${api}.session.getState()).status === 'idle' && document.querySelectorAll('.kp-item').length >= 3
      && document.querySelector('[data-testid=key-points-panel]').dataset.updating === 'false';`, 'the key points of the finished replay', 40000);
    const before = renderingLog().length;
    const mine = await page(`return { items: ${kpTexts}, lang: document.querySelector('[data-testid=key-points-panel]').dataset.lang,
      options: [...document.querySelectorAll('[data-testid=key-points-language] button')].map((b) => [b.textContent, b.getAttribute('aria-pressed'), b.getAttribute('aria-label')]),
      stored: (await ${api}.meetings.get(${JSON.stringify(meetingId)})).keyPoints };`);
    assert(JSON.stringify(mine.options) === JSON.stringify([['中', 'true', 'Simplified Chinese (my language)'], ['EN', 'false', "English (the meeting's language)"]]), `the switch: ${JSON.stringify(mine.options)}`);
    assert(mine.lang === 'zh-Hans' && mine.stored.meetingLang === 'en' && mine.items.every((i) => i.text.startsWith('⟦zh-Hans⟧')), JSON.stringify(mine));

    // Switch: one translation request for all items; same ids in the same order; sources kept.
    await page(`document.querySelector('[data-testid=key-points-language] [data-view=meeting]').click(); return true;`);
    await until(`return document.querySelector('[data-testid=key-points-panel]').dataset.lang === 'en' && document.querySelector('[data-testid=key-points-panel]').dataset.updating === 'false';`, 'the key points in English');
    const theirs = await page(`return { items: ${kpTexts}, listLang: document.querySelector('[data-testid=key-points-lists]').lang, fresh: document.querySelectorAll('.kp-item[data-fresh=true]').length,
      links: document.querySelectorAll('.kp-item .kp-link').length, pressed: document.querySelector('[data-testid=key-points-language] [data-view=meeting]').getAttribute('aria-pressed') };`);
    assert(JSON.stringify(theirs.items.map((i) => i.id)) === JSON.stringify(mine.items.map((i) => i.id)), `ids changed: ${JSON.stringify(theirs.items.map((i) => i.id))}`);
    assert(theirs.items.every((i, n) => i.text === '⟦en⟧ ' + mine.items[n].text) && theirs.listLang === 'en' && theirs.fresh === 0 && theirs.links === theirs.items.length && theirs.pressed === 'true', JSON.stringify(theirs));
    const log = renderingLog().slice(before);
    assert(log.length === 1 && log[0].outcome === 'ok' && log[0].requests === 1 && log[0].lang === 'en' && log[0].sentences >= mine.items.length, `one translation request: ${JSON.stringify(log)}`);
    // An item still opens its source sentence.
    await page(`document.querySelector('.kp-item .kp-link').click(); return true;`);
    await until(`return !!document.querySelector('.sentence-focus');`, 'the source sentence of a translated item');

    // Back and forth: both are stored, nothing is asked again; my own key points were not touched.
    await page(`document.querySelector('[data-testid=key-points-language] [data-view=preferred]').click(); return true;`);
    await until(`return document.querySelector('[data-testid=key-points-panel]').dataset.lang === 'zh-Hans';`, 'my language again');
    assert(JSON.stringify(await page(`return ${kpTexts};`)) === JSON.stringify(mine.items), 'my key points changed');
    await page(`document.querySelector('[data-testid=key-points-language] [data-view=meeting]').click(); return true;`);
    await until(`return document.querySelector('[data-testid=key-points-panel]').dataset.lang === 'en';`, 'English again');
    await sleep(400);
    assert(renderingLog().length === before + 1, `the stored rendering was translated again: ${JSON.stringify(renderingLog().slice(before))}`);
    assert(insightsLog().filter((e) => e.kind === 'key-points' && e.reason !== 'meeting-language' && e.lang !== 'zh-Hans').length === 0, 'the summarizer ran in the second language');

    // The saved meeting: the switch is there and shows the stored rendering without a request.
    await page(`[...document.querySelectorAll('.tab')].find((b) => b.textContent === 'Meetings').click(); return true;`);
    await until(`return document.querySelectorAll('[data-testid=meeting-item] .meeting-open').length > 0;`, 'the meetings list');
    await page(`document.querySelector('[data-testid=meeting-item] .meeting-open').click(); return true;`);
    await until(`return !!document.querySelector('.transcript-page [data-testid=key-points-button]') && ${sentences} > 0;`, 'the saved transcript');
    await page(`document.querySelector('.transcript-page [data-testid=key-points-button]').click(); return true;`);
    await until(`return !!document.querySelector('[data-testid=key-points-language]');`, 'the switch in the saved meeting');
    await page(`document.querySelector('[data-testid=key-points-language] [data-view=meeting]').click(); return true;`);
    await until(`return document.querySelector('[data-testid=key-points-panel]').dataset.lang === 'en' && document.querySelectorAll('.kp-item').length > 0;`, 'the stored English key points');
    await sleep(300);
    assert(renderingLog().length === before + 1, 'opening the saved meeting in English asked the model again');
  });

  await check('M4 keyboard: arrows move a cursor between sentences, Enter explains, T translates the turn, Escape leaves; the hotkey explains the latest sentence; a click still works', async () => {
    await startInsightsRun(20);
    await until(`return (await ${api}.session.getState()).status === 'idle';`, 'the replay to end', 40000);
    const state = `(() => { const c = document.querySelector('.sentence-cursor'); const list = document.querySelector('.captions-scroll');
      return { cursor: c?.dataset.utteranceId ?? null, count: document.querySelectorAll('.sentence-cursor').length, top: Math.round(list.scrollTop), popover: !!document.querySelector('[data-testid=explain-popover]'),
        spoken: document.querySelector('[data-testid=cursor-sentence]').textContent, view: document.querySelector('.tab[aria-current=page]')?.textContent, focused: document.activeElement === list }; })()`;
    const all = await page(`return (await ${api}.meetings.get((await ${api}.meetings.list())[0].id)).turns.flatMap((t) => t.utterances.map((u) => ({ id: u.id, text: u.text, turn: t.id })));`);
    await page(`const list = document.querySelector('.captions-scroll'); list.scrollTop = list.scrollHeight; return true;`);
    const start = await page(`return ${state};`);
    assert(start.cursor === null && /Up and Down arrows/.test(await page(`return document.getElementById(document.querySelector('.captions-scroll').getAttribute('aria-describedby')).textContent;`)), JSON.stringify(start));

    // The first press marks the newest sentence without scrolling.
    assert((await key('ArrowUp')) === false, 'the list did not take the arrow key');
    const first = await page(`return ${state};`);
    assert(first.cursor === all.at(-1).id && first.count === 1 && first.top === start.top && first.spoken.endsWith(all.at(-1).text) && first.focused, JSON.stringify({ first, last: all.at(-1) }));
    for (let i = 0; i < 3; i++) await key('ArrowUp');
    const moved = await page(`return ${state};`);
    assert(moved.cursor === all.at(-4).id && moved.count === 1, JSON.stringify(moved));
    const visible = await page(`const r = document.querySelector('.sentence-cursor').getBoundingClientRect(); const v = document.querySelector('.captions-scroll').getBoundingClientRect(); return r.top >= v.top - 1 && r.bottom <= v.bottom + 1;`);
    assert(visible, 'the sentence under the cursor is not in view');

    // Enter explains it, at once, in the popover, named for a screen reader.
    await key('Enter');
    await until(`return document.querySelector('[data-testid=explain-popover]')?.dataset.status === 'done';`, 'the explanation');
    const explained = await page(`const p = document.querySelector('[data-testid=explain-popover]'); return { text: p.querySelector('.explain-text').textContent, label: p.getAttribute('aria-label'), by: document.getElementById(p.getAttribute('aria-describedby'))?.textContent };`);
    assert(explained.text === '⟦explain sentence⟧ ' + all.at(-4).text && explained.label.startsWith('Explanation of: ' + all.at(-4).text.slice(0, 30)) && explained.by === explained.text, JSON.stringify(explained));
    // Escape closes the explanation and keeps the cursor; the next Escape leaves the cursor; the page never went back.
    await page(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); return true;`);
    await until(`return !document.querySelector('[data-testid=explain-popover]');`, 'the explanation to close');
    assert((await page(`return ${state};`)).cursor === all.at(-4).id, 'closing the explanation lost the cursor');

    // T shows the sentence's turn in my language through its own button, and again brings the original back.
    const turnId = all.at(-4).turn;
    await key('t');
    await until(`return document.querySelector('[data-turn-id="${turnId}"]')?.dataset.display === 'preferred' && document.querySelector('[data-turn-id="${turnId}"] .sentence').textContent.includes('⟦zh-Hans⟧');`, 'the turn in my language');
    await key('t');
    await until(`return document.querySelector('[data-turn-id="${turnId}"]')?.dataset.display === 'source';`, 'the original again');

    assert((await key('Escape')) === false, 'Escape was not taken by the list');
    const left = await page(`return ${state};`);
    assert(left.cursor === null && left.spoken === '' && left.view === 'Live', JSON.stringify(left));

    // The mouse is as before: a click explains after its short wait and sets no cursor.
    await page(`const s = [...document.querySelectorAll('.sentence[data-utterance-id]')].at(-1); s.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 })); return true;`);
    await until(`return document.querySelector('[data-testid=explain-popover]')?.dataset.status === 'done';`, 'the explanation after a click');
    assert((await page(`return ${state};`)).cursor === null, 'a click set the keyboard cursor');
    await page(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); return true;`);
    await until(`return !document.querySelector('[data-testid=explain-popover]');`, 'the explanation to close');

    // The optional global hotkey: unset by default, and what it does when pressed.
    const hotkey = await main.page(`const h = T.describe().hotkeys.find((x) => x.action === 'explainLatest'); return h;`);
    assert(hotkey.state === 'disabled' && hotkey.accelerator === null, JSON.stringify(hotkey));
    await page(`[...document.querySelectorAll('.tab')].find((b) => b.textContent === 'Meetings').click(); return true;`);
    await main.page(`T.simulate({ hotkey: 'explainLatest' }); return true;`);
    await until(`return document.querySelector('[data-testid=explain-popover]')?.dataset.status === 'done';`, 'the explanation from the hotkey');
    const fromHotkey = await page(`return { ...${state}, text: document.querySelector('[data-testid=explain-popover] .explain-text').textContent };`);
    assert(fromHotkey.view === 'Live' && fromHotkey.cursor === all.at(-1).id && fromHotkey.text === '⟦explain sentence⟧ ' + all.at(-1).text, JSON.stringify(fromHotkey));
    await page(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); return true;`);
  });

  await check('M4 search: notes and key points are found too (also by two Chinese characters), grouped by kind; a notes hit opens the notes, a key-point hit opens its source sentence', async () => {
    await relaunch({ NOTE_TAKER_REPLAY: mixed, NOTE_TAKER_REPLAY_SPEED: '3' });
    await page(`await ${api}.settings.set({ preferredLang: 'zh-Hans', keyPointsBackground: false });`);
    await until(`return document.querySelector('[data-testid=session-status]').dataset.status === 'listening' && ${sentences} >= 1;`, 'the replay to be under way', 40000);
    const meetingId = await page(`return (await ${api}.session.getState()).meetingId;`);
    // Key points are made at Stop because the panel is open; notes are asked for (a replay writes none by itself).
    await page(`document.querySelector('[data-testid=key-points-button]').click(); return true;`);
    await until(`return (await ${api}.session.getState()).status === 'idle' && (await ${api}.meetings.get(${JSON.stringify(meetingId)})).keyPoints?.behind === 0;`, 'the key points at Stop', 40000);
    await page(`await ${api}.notes.generate({ meetingId: ${JSON.stringify(meetingId)}, lang: 'zh-Hans' }); return true;`);
    await until(`return (await ${api}.notes.get(${JSON.stringify(meetingId)})).entries.some((e) => e.state === 'done');`, 'the notes');
    const stored = await page(`const k = (await ${api}.meetings.get(${JSON.stringify(meetingId)})).keyPoints.state; return [...Object.values(k.speakers).flatMap((v) => v.points), ...k.decisions, ...k.actionItems].map((i) => ({ text: i.text, source: i.sourceUtteranceIds[0] }));`);
    const chinese = stored.find((i) => /客户/.test(i.text));
    assert(chinese, `no key point from a Chinese sentence: ${JSON.stringify(stored)}`);

    const search = async (query) => {
      await page(`[...document.querySelectorAll('.tab')].find((b) => b.textContent === 'Meetings').click(); return true;`);
      await until(`return !!document.querySelector('input[type=search]');`, 'the search box');
      await page(`const input = document.querySelector('input[type=search]'); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        set.call(input, ${JSON.stringify(query)}); input.dispatchEvent(new Event('input', { bubbles: true })); return true;`);
      await until(`const s = document.querySelector('.search-summary'); return (!!s || !!document.querySelector('[data-testid=search-empty]')) && !/Searching/.test(document.body.textContent) && document.querySelector('input[type=search]').value === ${JSON.stringify(query)};`, `results for ${query}`);
      await sleep(350);
      return page(`const g = [...document.querySelectorAll('[data-testid=search-group]')].find((el) => el.querySelector('[data-testid=search-keypoint], [data-testid=search-notes]')) ?? document.querySelector('[data-testid=search-group]');
        return { summary: document.querySelector('.search-summary')?.textContent ?? '', kinds: g ? [...g.querySelectorAll('.search-kind')].map((h) => h.textContent) : [],
          sentences: g ? g.querySelectorAll('[data-testid=search-snippet]').length : 0,
          keyPoints: g ? [...g.querySelectorAll('[data-testid=search-keypoint]')].map((b) => ({ meta: b.querySelector('.search-snippet-meta').textContent, text: b.querySelector('.search-snippet-text').textContent, marks: [...b.querySelectorAll('mark')].map((m) => m.textContent) })) : [],
          notes: g ? [...g.querySelectorAll('[data-testid=search-notes]')].map((b) => ({ text: b.textContent, marks: [...b.querySelectorAll('mark')].map((m) => m.textContent) })) : [] };`);
    };

    // Two Chinese characters: in what was said and in the key point made from it.
    const two = await search('客户');
    assert(two.sentences >= 1 && two.keyPoints.length >= 1 && two.keyPoints[0].marks.includes('客户') && /key point/.test(two.summary), `客户: ${JSON.stringify(two)}`);
    assert(JSON.stringify(two.kinds) === JSON.stringify(['In the transcript', 'In the key points']), `kinds: ${JSON.stringify(two.kinds)}`);
    // Only in the notes (the fake notes' own wording): the meeting is found through them alone.
    const notes = await search('decision was recorded');
    assert(notes.notes.length === 1 && notes.notes[0].marks.join(' ').toLowerCase() === 'decision was recorded' && notes.sentences === 0 && /1 line of notes/.test(notes.summary), `notes: ${JSON.stringify(notes)}`);
    assert(!/\(#u-|\]\(/.test(notes.notes[0].text), `a citation link leaked into the result: ${notes.notes[0].text}`);
    const one = await search('客');
    assert(one.sentences + one.keyPoints.length >= 1, `one character: ${JSON.stringify(one)}`);

    // A notes hit opens the notes of that meeting.
    await search('decision was recorded');
    await page(`document.querySelector('[data-testid=search-notes]').click(); return true;`);
    await until(`return document.querySelector('[data-testid=notes]')?.dataset.state === 'done' && /decision was recorded/i.test(document.querySelector('[data-testid=notes]').textContent);`, 'the notes view');
    // A key-point hit opens the transcript at the sentence it came from.
    await search('客户');
    await page(`document.querySelector('[data-testid=search-keypoint]').click(); return true;`);
    await until(`return !!document.querySelector('.sentence-focus');`, 'the source sentence of the key point');
    const opened = await page(`return document.querySelector('.sentence-focus').dataset.utteranceId;`);
    assert(opened === chinese.source, `opened ${opened}, expected ${chinese.source}`);

    // Deleting the meeting removes it from the results.
    await page(`await ${api}.meetings.delete(${JSON.stringify(meetingId)}); return true;`);
    const gone = await page(`return (await ${api}.search.meetings({ query: 'decision was recorded' })).groups.some((g) => g.meeting.id === ${JSON.stringify(meetingId)});`);
    assert(!gone, 'a deleted meeting is still found through its notes');
  });

  /* ---- M4-A: guided setup, setup status, input levels. Each launches the app itself: run alone with
     --only "onboarding" and --only "input levels". No microphone, no permission, no account: audio is
     the recording, speech is the mock ("Try without an account"), Claude is the fake backend. ---- */
  const setupData = join(work, 'first-run-data');
  const firstRun = { NOTE_TAKER_USER_DATA: setupData, NOTE_TAKER_ONBOARDING: '' };
  const ob = `const $ = (s, r = document) => r.querySelector(s); const $$ = (s, r = document) => [...r.querySelectorAll(s)];
    const tid = (id) => $('[data-testid="' + id + '"]'); const stepNow = () => tid('onboarding')?.dataset.step ?? null;
    const wait = async (fn, what, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 50)); } throw new Error('timed out waiting for ' + what); };
    const next = async (expected) => { tid('onboarding-next').click(); await wait(() => stepNow() === expected, 'step ' + expected); };
    // Words a reader sees: the rendered text, with each drop-down counted as its chosen option only.
    const count = (text) => text.trim().split(/\\s+/).filter(Boolean).length;
    const shownWords = (el) => count(el.innerText) - $$('select', el).reduce((n, sel) => n + $$('option', sel).reduce((m, o) => m + count(o.textContent), 0) - count(sel.selectedOptions[0]?.textContent ?? ''), 0);`;
  const setupState = () => JSON.parse(readFileSync(join(setupData, 'setup-state.json'), 'utf8'));

  await check('onboarding: a first launch opens guided setup; four screens and six presses on the no-account path end in a first live caption; the demo captions the sentence it plays; nothing of the test is kept', async () => {
    const launchedAt = Date.now();
    await relaunch(firstRun);
    await until(`return document.querySelector('[data-testid=onboarding]')?.dataset.step === 'welcome';`, 'guided setup on a first launch');
    const walk = await page(`${ob}
      const out = { words: {}, presses: 0 };
      const press = (el) => { out.presses++; el.click(); };
      const words = () => { out.words[stepNow()] = shownWords(tid('onboarding-' + stepNow())); };
      const forward = async (expected) => { out.presses++; await next(expected); };
      // Never blocking: the tabs and Start are there. Screen 1: welcome, both languages, the privacy statement.
      out.startThere = $$('button').some((b) => b.textContent.trim() === 'Start');
      out.pathSteps = $$('.onboarding-step:not(.onboarding-step-extra) .onboarding-step-title').map((e) => e.textContent);
      out.privacy = tid('privacy-statement').textContent;
      out.myLanguage = $$('select')[0].value;
      words();
      await forward('speech');
      // Screen 2: one recommended service with the way to a key; nothing is an error yet.
      words();
      out.speechBefore = tid('setup-item-speech').dataset.state + ' | ' + tid('setup-item-speech').textContent;
      out.alertsOnSpeech = $$('[role=alert]').length;
      out.recommended = tid('speech-choice-deepgram').textContent;
      out.signUp = tid('speech-sign-up').href;
      out.cost = tid('speech-cost').textContent;
      out.apiKeyExplained = /API key.: a long code, like a password/.test(tid('speech-recommended').textContent);
      out.othersOpen = tid('speech-other-services').open;
      out.speechScreen = tid('onboarding-speech').textContent;
      press($('[data-testid=speech-choice-mock] input'));
      await wait(() => tid('setup-item-speech').dataset.state === 'demo', 'the demo to be selected');
      out.speechAfter = tid('setup-item-speech').textContent;
      await forward('permissions');
      // Screen 3: one press tests the microphone and plays the sentence.
      words();
      out.soundLines = $$('[data-testid^=setup-item-]').map((e) => e.dataset.testid.replace('setup-item-', '') + ':' + e.dataset.state);
      out.demoLabel = tid('sound-check-mock')?.textContent ?? '';
      press(tid('test-sound'));
      await wait(() => Number(tid('sound-check-captions')?.dataset.count) > 0, 'a caption of the played sentence', 30000);
      out.meterDuringCheck = !!$('.setup-meter [data-testid=level-meter]');
      out.titleDuringCheck = (await window.noteTaker.meetings.list()).map((m) => m.title);
      await wait(() => tid('sound-check-result'), 'the sound test to finish', 30000);
      out.played = $('[data-testid=onboarding-permissions] q').textContent;
      out.captioned = $$('[data-testid=sound-check-captions] .sentence').map((e) => e.textContent.trim()).join(' ');
      out.checkResult = tid('sound-check-result').textContent;
      out.micResult = tid('capture-result-microphone').textContent;
      out.soundScreen = tid('onboarding-permissions').textContent;
      await forward('done');
      // Screen 4: ready. Translation is offered, not required.
      words();
      out.doneTitle = tid('done-title').textContent;
      out.demoGroup = tid('done-stand-ins')?.textContent ?? '';
      out.doneScreen = tid('onboarding-done').textContent;
      out.meetingsAfterCheck = await wait(async () => { const l = await window.noteTaker.meetings.list(); return l.length === 0 ? 'none' : null; }, 'the sound-test meeting to be deleted');
      press(tid('onboarding-start'));
      await wait(() => $$('.sentence, .partial').length > 0 && !tid('onboarding'), 'a first live caption', 20000);
      out.firstCaptionAt = Date.now();
      out.liveText = await wait(() => { const t = $$('.sentence, .partial').map((e) => e.textContent).join(' '); return /Good morning/.test(t) ? t : null; }, 'the demo conversation in the meeting', 20000);
      out.meterInBar = !!$('.session-bar [data-testid=level-meter]');
      out.status = tid('session-status').dataset.status;
      return out;`);
    const seconds = ((walk.firstCaptionAt - launchedAt) / 1000).toFixed(1);
    const total = Object.values(walk.words).reduce((a, b) => a + b, 0);
    console.log(`      no-account path: ${Object.keys(walk.words).length} screens, ${walk.presses} presses, ${total} words (${Object.entries(walk.words).map(([k, v]) => `${k} ${v}`).join(', ')}); launch to first live caption by script: ${seconds} s`);
    assert(walk.startThere, 'Start is not available while setup shows');
    assert(walk.pathSteps.join() === 'Welcome,Speech service,Sound,Ready', `path: ${walk.pathSteps}`);
    assert(Object.keys(walk.words).length === 4 && walk.presses === 6, `screens ${Object.keys(walk.words).length}, presses ${walk.presses}`);
    assert(/speech service you choose/.test(walk.privacy) && /goes to Claude/.test(walk.privacy) && /stay on this Mac/.test(walk.privacy) && /not kept/.test(walk.privacy) && /tell the other people/.test(walk.privacy), `privacy statement: ${walk.privacy}`);
    assert(walk.myLanguage === 'zh-Hans', `"My language" starts as ${walk.myLanguage}`);
    // M4-D-02: one recommended service, a link to its sign-up page, "API key" explained, cost without a number, the rest folded away.
    assert(/^not-set-up \| To do No Deepgram key is saved yet/.test(walk.speechBefore) && walk.alertsOnSpeech === 0, `a service without a key: ${walk.speechBefore} (alerts: ${walk.alertsOnSpeech})`);
    assert(/Deepgram \(recommended\)/.test(walk.recommended) && /^https:\/\/console\.deepgram\.com\//.test(walk.signUp) && walk.apiKeyExplained && walk.othersOpen === false, `recommendation: ${walk.recommended} / ${walk.signUp} / explained ${walk.apiKeyExplained} / others open ${walk.othersOpen}`);
    assert(/free starting credit/.test(walk.cost) && !/[$€¥£]|\d/.test(walk.cost), `cost line: ${walk.cost}`);
    assert(!/Nova|stt-rt|Realtime|Enhanced|Stand-in|Mock/i.test(walk.speechScreen + walk.soundScreen + walk.doneScreen), 'a model name, "stand-in" or "mock" is on a setup screen');
    assert(/^Demo /.test(walk.speechAfter) && /not what is really said/.test(walk.speechAfter), `demo label: ${walk.speechAfter}`);
    // Audio is a recording in this run: no permission is claimed, and the internal "audio capture" line is not shown.
    assert(walk.soundLines.join() === 'microphone:demo,system-audio:demo', `sound lines: ${walk.soundLines}`);
    assert(/prepared in advance/.test(walk.demoLabel) && walk.meterDuringCheck, `sound test: demo label "${walk.demoLabel}", meter ${walk.meterDuringCheck}`);
    assert(walk.titleDuringCheck.join() === 'Sound check', `meetings during the test: ${walk.titleDuringCheck}`);
    // M4-D-03: the text on screen is the sentence that was played, and nothing claims live captioning is working.
    assert(walk.captioned === walk.played && /^Welcome to Note Taker\./.test(walk.captioned), `played "${walk.played}" but showed "${walk.captioned}"`);
    assert(/a speech service writes the text from the sound/.test(walk.checkResult) && !/captions are working/i.test(walk.checkResult), `closing line in demo mode: ${walk.checkResult}`);
    assert(/Working/.test(walk.micResult), `microphone line (a recording stands in for the voice here): ${walk.micResult}`);
    assert(walk.doneTitle === 'Ready to start' && /Speech service/.test(walk.demoGroup) && !/Audio capture/.test(walk.doneScreen), `last screen: ${walk.doneTitle} / ${walk.demoGroup}`);
    assert(walk.meterInBar && walk.status === 'listening', `after Start: meter ${walk.meterInBar}, status ${walk.status}`);
    assert(Number(seconds) < 120, `${seconds} s is over the 2-minute target`);
    await stop();
    const state = setupState();
    assert(state.onboarding.finishedAt > 0 && state.soundCheckMeetings.length === 0, `setup-state.json: ${JSON.stringify(state)}`);
    const titles = await page(`return (await ${api}.meetings.list()).map((m) => m.title);`);
    assert(titles.length === 1 && !titles.includes('Sound check'), `meetings after the walk: ${titles}`);
    // An ordinary meeting in demo mode still gets the long sample conversation, not the test sentence.
    assert(/Good morning/.test(walk.liveText) && !/Welcome to Note Taker/.test(walk.liveText), `the demo meeting after setup shows: ${walk.liveText.slice(0, 80)}`);
  });

  await check('onboarding: translation and summaries is offered after the path, explained without assuming Claude Code, and leads back to Ready', async () => {
    await relaunch(firstRun);
    await main.page(`E.Menu.getApplicationMenu().getMenuItemById('onboarding').click();`);
    await until(`return !!document.querySelector('[data-testid=onboarding]');`, 'guided setup from the application menu');
    const seen = await page(`${ob}
      $$('.onboarding-step').find((b) => /Ready/.test(b.textContent)).click();
      await wait(() => stepNow() === 'done', 'the Ready screen');
      const offered = tid('done-translation').textContent;
      $$('.onboarding-step-extra')[0].click();
      await wait(() => stepNow() === 'claude', 'the translation screen');
      const text = tid('onboarding-claude').textContent;
      const words = shownWords(tid('onboarding-claude'));
      const choices = $$('[data-testid^=claude-choice-] strong').map((e) => e.textContent);
      tid('onboarding-back').click();
      await wait(() => stepNow() === 'done', 'Ready again');
      $$('button').find((b) => b.textContent.trim() === 'Close setup').click();
      return { offered, text, words, choices };`);
    assert(/Translation and summaries/.test(seen.offered), `Ready offers: ${seen.offered}`);
    assert(/Claude, an AI assistant, to translate captions/.test(seen.text) && /work without it/.test(seen.text) && !/Claude Code/.test(seen.text), `translation screen: ${seen.text.slice(0, 200)}`);
    assert(seen.choices.join(' | ') === 'Use my Claude subscription | Use an API key', `choices: ${seen.choices}`);
    console.log(`      translation and summaries screen: ${seen.words} words`);
  });

  await check('onboarding: a returning user does not see it; Settings shows the Setup summary, "Set up again" and the app menu reopen it', async () => {
    await relaunch(firstRun);
    await sleep(1200);
    const back = await page(`return { onboarding: !!document.querySelector('[data-testid=onboarding]'), lead: document.querySelector('.empty-lead')?.textContent ?? '', view: await ${api}.setup.getStatus() };`);
    assert(!back.onboarding && /Press Start/.test(back.lead), `second launch: onboarding ${back.onboarding}, start screen "${back.lead}"`);
    assert(back.view.autoShow === false && back.view.onboarding.finishedAt > 0, `progress: ${JSON.stringify(back.view.onboarding)}`);
    await page(`[...document.querySelectorAll('button.tab')].find((b) => b.textContent.trim() === 'Settings').click();`);
    await until(`return !!document.querySelector('[data-testid=setup-summary]');`, 'the Setup summary');
    const summary = await page(`const s = document.querySelector('[data-testid=setup-summary]');
      return { first: document.querySelector('.settings').firstElementChild === s, rows: [...s.querySelectorAll('li')].map((li) => li.querySelector('strong').textContent + ':' + li.dataset.state) };`);
    assert(summary.first, 'the Setup summary is not at the top of Settings');
    assert(summary.rows.join() === 'Microphone:demo,Sound from this Mac:demo,Speech service:demo,Translation and summaries:demo', `summary rows: ${summary.rows}`);
    await page(`document.querySelector('[data-testid=setup-again]').click();`);
    await until(`return document.querySelector('[data-testid=onboarding]')?.dataset.step === 'welcome';`, '"Set up again" to open setup at the first step');
    await page(`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Close setup').click();`);
    await until(`return !document.querySelector('[data-testid=onboarding]');`, 'setup to close');
    assert(await main.page(`return !!E.Menu.getApplicationMenu().getMenuItemById('onboarding');`), 'the application menu has no "Set Up Note Taker…" item');
    await main.page(`E.Menu.getApplicationMenu().getMenuItemById('onboarding').click();`);
    await until(`return !!document.querySelector('[data-testid=onboarding]');`, 'the menu item to open setup');
    await page(`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Close setup').click();`);
  });

  // M4-D-06.
  await check('onboarding: a Start with no key says a key is needed (never that one was refused) and links to the speech screen of setup', async () => {
    await relaunch(firstRun);
    await page(`await ${api}.settings.set({ sttProvider: 'deepgram' });`);
    await startLive({ scenario: 'room', title: 'e2e setup link' });
    await until(`return !!document.querySelector('[data-testid=error-open-setup]');`, 'the setup button of the error banner');
    const banner = await page(`const b = document.querySelector('[data-testid=session-error]'); return { title: b.querySelector('h2').textContent, text: b.textContent, button: b.querySelector('[data-testid=error-open-setup]').textContent };`);
    assert(banner.title === 'Captions need a speech service' && /no key for one is saved yet/.test(banner.text), `banner: ${banner.title} / ${banner.text}`);
    assert(!/did not accept|not accepted|Nova/.test(banner.text) && banner.button === 'Set up a speech service', `banner wording: ${banner.text} / button "${banner.button}"`);
    await page(`document.querySelector('[data-testid=error-open-setup]').click();`);
    await until(`return document.querySelector('[data-testid=onboarding]')?.dataset.step === 'speech';`, 'setup at the speech screen');
    const item = await page(`const e = document.querySelector('[data-testid=setup-item-speech]'); return e.dataset.state + ' ' + e.textContent;`);
    assert(/^not-set-up .*No Deepgram key is saved yet/.test(item), `speech screen: ${item}`);
    await page(`await ${api}.settings.set({ sttProvider: 'mock' });`);
  });

  await check('input levels: a silent input shows a hint beside the captions and in the overlay, and moves no caption; with sound there is a moving meter and no hint', async () => {
    const silence = join(work, 'silence.wav');
    const quiet = Buffer.from(readFileSync(tone));
    quiet.fill(0, 44);
    writeFileSync(silence, quiet);
    await relaunch({ NOTE_TAKER_AUDIO_FILE: silence, NOTE_TAKER_SILENCE_HINT_MS: '7000' });
    await page(`await ${api}.settings.set({ sttProvider: 'mock' });`);
    await startLive({ scenario: 'room', title: 'e2e silent input' });
    // The mock captions are paced by the audio that arrives, silent or not: a caption is on screen before the hint.
    await until(`return document.querySelectorAll('.sentence, .partial').length > 0;`, 'a caption', 20000);
    const where = `(() => { const t = document.querySelector('article.turn').getBoundingClientRect(); const c = document.querySelector('.live-captions').getBoundingClientRect(); return { turnTop: Math.round(t.top), turnLeft: Math.round(t.left), turnWidth: Math.round(t.width), capWidth: Math.round(c.width), capHeight: Math.round(c.height) }; })()`;
    const before = await page(`return { hint: !!document.querySelector('[data-testid=audio-hint]'), at: ${where} };`);
    await until(`return document.querySelector('[data-testid=audio-hint]')?.dataset.hint === 'mic-zeros';`, 'the silent-input hint');
    const after = await page(`const h = document.querySelector('[data-testid=audio-hint]'); const m = document.querySelector('.session-bar [data-testid=level-meter]');
      return { at: ${where}, text: h.textContent, inSide: !!h.closest('.top-bar .top-notice'), inCaptions: !!h.closest('.live-captions'), overlap: (() => { const a = h.getBoundingClientRect(); const c = document.querySelector('.live-captions').getBoundingClientRect(); return a.left < c.right && a.right > c.left && a.top < c.bottom && a.bottom > c.top; })(),
        flat: m?.querySelector('.level-row')?.dataset.flat, blocking: !!document.querySelector('dialog[open], [role=dialog], [role=alertdialog]') };`);
    assert(!before.hint, 'the hint showed before the silence time had passed');
    assert(/microphone is delivering only silence/i.test(after.text) && /Sound > Input/.test(after.text), `hint text: ${after.text}`);
    assert(after.inSide && !after.inCaptions && !after.overlap, `hint placement: in the top bar's notice slot ${after.inSide}, in captions ${after.inCaptions}, overlapping captions ${after.overlap}`);
    assert(JSON.stringify(after.at) === JSON.stringify(before.at), `captions moved when the hint appeared: ${JSON.stringify(before.at)} -> ${JSON.stringify(after.at)}`);
    assert(after.flat === 'true' && !after.blocking, `meter flat ${after.flat}, blocking dialog ${after.blocking}`);
    // The overlay says it in its bar.
    await page(`await ${api}.overlay.setVisible(true);`);
    const overlay = await overlayWindow();
    await overlay.until(`return !!document.querySelector('[data-testid=overlay-audio-hint]');`, 'the hint in the overlay');
    const strip = await overlay.page(`const h = document.querySelector('[data-testid=overlay-audio-hint]'); return { text: h.textContent, inBar: !!h.closest('.overlay-bar'), meter: !!document.querySelector('.overlay-bar [data-testid=level-meter]'), barHeight: Math.round(document.querySelector('.overlay-bar').getBoundingClientRect().height) };`);
    overlay.close();
    assert(strip.inBar && strip.meter && strip.barHeight === 26 && /No signal from the microphone/.test(strip.text), `overlay: ${JSON.stringify(strip)}`);
    await page(`await ${api}.overlay.setVisible(false);`);
    await stop();
    await until(`return !document.querySelector('[data-testid=audio-hint]') && !document.querySelector('.session-bar [data-testid=level-meter]');`, 'the hint and the meter to go with the session');

    // The same with sound in the recording: a meter that shows a level, and no hint.
    await relaunch({ NOTE_TAKER_SILENCE_HINT_MS: '1500' });
    await page(`await ${api}.settings.set({ sttProvider: 'mock' });`);
    await startLive({ scenario: 'room', title: 'e2e input with sound' });
    await until(`return !!document.querySelector('.session-bar [data-testid=level-meter]');`, 'the level meter');
    await sleep(3000);
    const loud = await page(`const row = document.querySelector('.session-bar [data-testid=level-meter] .level-row'); return { hint: !!document.querySelector('[data-testid=audio-hint]'), flat: row.dataset.flat, fill: row.querySelector('.level-fill').style.transform, state: await ${api}.audio.getState() };`);
    assert(!loud.hint && loud.flat === 'false' && /scaleX\(0\.[5-9]/.test(loud.fill), `with sound: ${JSON.stringify(loud)}`);
    assert(loud.state.hint === null && loud.state.levels?.[0]?.peak > 0.1, `audio.getState: ${JSON.stringify(loud.state)}`);
    await stop();
  });

  /* ---- M4 test pass (docs/m4/test-report.md): run alone with --only "m4 pass". ---- */

  // M4-D-01. The stylesheet has an unclosed rule in front of the "This is me" styles, so they never
  // apply: the button is meant to be invisible until its row is hovered or it has the keyboard focus,
  // and the selected key-points language is meant to look selected.
  await check('m4 pass: "This is me" stays out of sight until the row is hovered or focused; the stylesheet rules for it and for the key-points language switch are in effect', async () => {
    await relaunch();
    await page(`await ${api}.settings.set({ sttProvider: 'mock' });`);
    await startLive({ scenario: 'room', title: 'e2e this is me' });
    try {
      await until(`return !!document.querySelector('.speaker-me-button');`, 'a speaker label with its "This is me" button', 30000);
      const seen = await page(`const b = document.querySelector('.speaker-me-button');
        const rules = [...document.styleSheets].flatMap((s) => { try { return [...s.cssRules]; } catch { return []; } });
        return { opacity: getComputedStyle(b).opacity, ownRule: rules.some((r) => r.selectorText === '.speaker-me-button'),
          nested: rules.some((r) => (r.selectorText ?? '').includes('kp-lang-option[aria-pressed') && r.cssText.includes('speaker-me-button')) };`);
      const nested = seen.nested;
      assert(seen.opacity === '0' && seen.ownRule && !nested, `button opacity ${seen.opacity} without hover; own rule present: ${seen.ownRule}; swallowed by the rule before it: ${nested}`);
    } finally {
      await stop();
    }
  });

  /* ------------------------------------------------ fixes from the M4 test pass */
  await check('M4-D-04 key points: a panel opened before any key points exist offers the language switch as soon as the first update arrives, during the session, without reopening the tab', async () => {
    await startInsightsRun(4);
    await page(`document.querySelector('[data-testid=key-points-button]').click(); return true;`);
    const empty = await page(`return { items: document.querySelectorAll('.kp-item').length, hasSwitch: !!document.querySelector('[data-testid=key-points-language]') };`);
    assert(empty.items === 0 && !empty.hasSwitch, `the panel was not empty when opened: ${JSON.stringify(empty)}`);
    await until(`return document.querySelectorAll('.kp-item').length > 0;`, 'the first key points', 60000);
    const first = await page(`return { status: (await ${api}.session.getState()).status, options: [...document.querySelectorAll('[data-testid=key-points-language] button')].map((b) => b.textContent),
      open: document.querySelector('[data-testid=key-points-panel]').dataset.open };`);
    assert(first.status === 'listening', `the session had ended before the first update (${first.status}); the check needs it to be running`);
    assert(JSON.stringify(first.options) === JSON.stringify(['中', 'EN']) && first.open === 'true', `no switch after the first update: ${JSON.stringify(first)}`);
    await stop();
  });

  await check('M4-D-05 glossary: adding a term that differs only in capitals updates the saved one and says so; its spelling changes only when the user chooses', async () => {
    await relaunch({});
    await page(`await ${api}.glossary.import({ text: 'Zanzibar = our billing platform', mode: 'replace' });`);
    await openSettings();
    const fill = (term, note) => page(`${TYPE} const form = document.querySelector('form.glossary-add'); const inputs = form.querySelectorAll('input');
      type(inputs[0], ${JSON.stringify(term)}); type(inputs[1], ${JSON.stringify(note)}); await new Promise((r) => setTimeout(r, 50)); form.querySelector('button[type=submit]').click(); return true;`);
    await fill('zanzibar', 'the new billing platform');
    await until(`return !!document.querySelector('[data-testid=glossary-add-notice]');`, 'the notice');
    const kept = await page(`return { notice: document.querySelector('[data-testid=glossary-add-notice]').textContent, stored: (await ${api}.glossary.get({})).entries.map((e) => [e.term, e.note]),
      shown: document.querySelector('[data-testid=glossary-list]').textContent };`);
    assert(/Updated the existing term “Zanzibar”\./.test(kept.notice) && /Its spelling was kept/.test(kept.notice), kept.notice);
    assert(JSON.stringify(kept.stored) === JSON.stringify([['Zanzibar', 'the new billing platform']]) && kept.shown.includes('Zanzibar') && !kept.shown.includes('zanzibar'), JSON.stringify(kept));
    await page(`[...document.querySelectorAll('[data-testid=glossary-add-notice] button')].find((b) => b.textContent.includes('zanzibar')).click(); return true;`);
    await until(`return (await ${api}.glossary.get({})).entries[0].term === 'zanzibar';`, 'the chosen spelling to be saved');
    const chosen = await page(`return { notice: document.querySelector('[data-testid=glossary-add-notice]').textContent, stored: (await ${api}.glossary.get({})).entries.map((e) => [e.term, e.note]) };`);
    assert(chosen.notice === 'Updated the existing term “zanzibar”.' && JSON.stringify(chosen.stored) === JSON.stringify([['zanzibar', 'the new billing platform']]), JSON.stringify(chosen));
    await page(`await ${api}.glossary.import({ text: '', mode: 'replace' });`);
  });
} finally {
  full.close();
  main.close();
  app.kill('SIGTERM');
  await new Promise((r) => { app.once('exit', r); setTimeout(r, 5000); });
  rmSync(work, { recursive: true, force: true });
}

const failed = results.filter((r) => r.status === 'FAIL');
const count = (s) => results.filter((r) => r.status === s).length;
console.log(`\n${count('PASS')} passed, ${failed.length} failed, ${count('KNOWN')} known defects still present, ${count('FIXED')} known defects now passing${only.length ? `, ${count('SKIP')} not selected (--only ${only.map((t) => JSON.stringify(t)).join(' ')})` : ''}`);
if (only.length > 0 && count('SKIP') === results.length) {
  console.log('No check name contains the --only text. Check names:\n' + results.map((r) => '  ' + r.name).join('\n'));
  process.exit(1);
}
if (failed.length > 0) {
  console.log('\n--- app log (last lines) ---\n' + appLog.split('\n').slice(-25).join('\n'));
  process.exit(1);
}
