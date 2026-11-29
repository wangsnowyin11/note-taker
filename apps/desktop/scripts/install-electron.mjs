#!/usr/bin/env node
/**
 * Downloads the Electron binary if it is not there yet (npm run install:electron).
 * Electron 45 has no install script of its own any more, so a fresh
 * `npm install` leaves `node_modules/electron/dist` empty.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const electron = resolve(dirname(fileURLToPath(import.meta.url)), '../node_modules/electron');
if (existsSync(join(electron, 'dist')) && existsSync(join(electron, 'path.txt'))) {
  console.log('The Electron binary is already installed.');
} else {
  const done = spawnSync(process.execPath, [join(electron, 'install.js')], { stdio: 'inherit' });
  process.exit(done.status ?? 1);
}
