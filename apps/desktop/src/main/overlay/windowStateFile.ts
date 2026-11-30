import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { EMPTY_OVERLAY_STATE, parseOverlayState, type OverlayWindowState } from './overlayBounds';

/**
 * `overlay-window.json` in the user-data directory. Window geometry is kept
 * apart from `settings.json`: it is not a setting, the renderer never sees it,
 * and it is rewritten every time the overlay is dragged.
 */
export class OverlayStateFile {
  constructor(private readonly file: string) {}

  read(): OverlayWindowState {
    try {
      return parseOverlayState(JSON.parse(readFileSync(this.file, 'utf8')));
    } catch {
      return EMPTY_OVERLAY_STATE;
    }
  }

  write(state: OverlayWindowState): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(state, null, 2));
    renameSync(tmp, this.file);
  }
}
