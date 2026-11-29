#!/usr/bin/env node
/**
 * Runs the dev app as its own macOS application, so that microphone and
 * system-audio permissions belong to it.
 *
 *   npm run dev:app [-- <electron args>]
 *
 * Why: macOS attributes a permission request to the "responsible" app, which
 * for anything started from a shell is the terminal (or IDE) the shell runs
 * in. Terminals do not declare NSAudioCaptureUsageDescription, so with
 * `npm run dev` the audio helper cannot get System Audio Recording and online
 * / hybrid sessions end in `system-audio-permission` without any prompt.
 * Started through LaunchServices (`open`), the dev Electron app is its own
 * responsible app, declares both usage strings, and macOS shows the prompts.
 *
 * This builds the bundles once and runs them (no hot reload). NOTE_TAKER_*
 * environment variables are passed on. Output goes to the terminal's log file
 * printed below, and the command returns when the app quits.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'darwin') {
  console.error('dev:app is only needed on macOS. Use "npm run dev".');
  process.exit(1);
}
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const electronApp = join(root, 'node_modules/electron/dist/Electron.app');
if (!existsSync(electronApp)) {
  console.error('Electron is not installed. Run "npm install" (and "node node_modules/electron/install.js" if its binary is missing).');
  process.exit(1);
}

// An instance that is still running holds the single-instance lock, so a new
// launch would only hand over to it: the OLD main process would then serve the
// NEW renderer bundle, and commands added since ("No handler registered for
// ...") fail. Quit it first so the fresh build is what actually runs. It stops
// a running session cleanly on SIGTERM (the meeting is saved). Runs with their
// own data directory have their own lock and are left alone.
if (!process.env.NOTE_TAKER_USER_DATA) {
  const mainBinary = join(electronApp, 'Contents/MacOS/Electron');
  const running = () =>
    spawnSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' })
      .stdout.split('\n')
      .map((line) => line.trim().match(/^(\d+)\s+(.*)$/))
      .filter((m) => m && m[2] === `${mainBinary} ${root}`)
      .map((m) => Number(m[1]));
  const old = running();
  if (old.length > 0) {
    console.log('Note Taker (dev) is already running. Quitting it so the new build is used...');
    for (const pid of old) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // already gone
      }
    }
    const deadline = Date.now() + 10_000;
    while (running().length > 0 && Date.now() < deadline) spawnSync('sleep', ['0.2']);
    if (running().length > 0) {
      console.error('The running Note Taker (dev) did not quit. Quit it (Cmd+Q) and run this again.');
      process.exit(1);
    }
  }
}

const build = spawnSync(join(root, 'node_modules/.bin/electron-vite'), ['build'], { cwd: root, stdio: 'inherit' });
if (build.status !== 0) process.exit(build.status ?? 1);

const logDir = join(tmpdir(), 'note-taker-dev');
mkdirSync(logDir, { recursive: true });
const logFile = process.env.NOTE_TAKER_LOG_FILE || join(logDir, 'app.log');
const env = Object.entries(process.env)
  .filter(([key]) => key.startsWith('NOTE_TAKER_') && key !== 'NOTE_TAKER_LOG_FILE')
  .flatMap(([key, value]) => ['--env', `${key}=${value}`]);

console.log(`Starting Note Taker (dev). Log: ${logFile}`);
const child = spawn(
  'open',
  ['-n', '-W', ...env, '--stdout', logFile, '--stderr', logFile, electronApp, '--args', root, ...process.argv.slice(2)],
  { stdio: 'inherit' },
);
child.on('exit', (code) => process.exit(code ?? 0));
