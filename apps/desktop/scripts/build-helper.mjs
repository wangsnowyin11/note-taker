#!/usr/bin/env node
/**
 * Builds the native audio helper so the dev app can capture audio.
 *
 *   npm run build:helper
 *
 * Runs `swift build -c release` in native/audio-helper. The dev app looks for
 * the binary exactly where that build puts it
 * (native/audio-helper/.build/release/audio-helper, see src/main/platform),
 * so nothing is copied. Needs the Swift toolchain (Command Line Tools are enough).
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'darwin') {
  console.error('The audio helper in native/audio-helper is macOS-only.');
  process.exit(1);
}
const helperDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../../native/audio-helper');
const result = spawnSync('swift', ['build', '-c', 'release'], { cwd: helperDir, stdio: 'inherit' });
if (result.error) {
  console.error(`Could not run swift: ${result.error.message}`);
  process.exit(1);
}
if (result.status !== 0) process.exit(result.status ?? 1);
const binary = join(helperDir, '.build/release/audio-helper');
if (!existsSync(binary)) {
  console.error(`The build succeeded but ${binary} is missing.`);
  process.exit(1);
}
console.log(`audio helper ready: ${binary}`);
