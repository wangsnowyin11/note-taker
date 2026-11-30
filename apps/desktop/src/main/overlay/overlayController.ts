import { screen, type BrowserWindow, type Display } from 'electron';
import type { Settings } from '@shared/settings';
import type { Platform } from '../platform';
import { createOverlayWindow } from '../windows';
import {
  OVERLAY_MIN_SIZE,
  rememberOverlayBounds,
  resolveOverlayBounds,
  type DisplayInfo,
  type OverlayWindowState,
} from './overlayBounds';
import type { OverlayStateFile } from './windowStateFile';

type OverlaySettings = Pick<Settings, 'overlayClickThrough' | 'overlayHideFromCapture'>;

export type OverlayControllerDeps = {
  platform: Pick<Platform, 'overlay'>;
  stateFile: OverlayStateFile;
  getSettings: () => OverlaySettings;
  isQuitting: () => boolean;
  /** The user asked to close the overlay window itself (Cmd+W): treated as "hide", by the shell's rules. */
  onCloseRequest: () => void;
  onVisibilityChanged: (visible: boolean) => void;
};

const toInfo = (d: Display): DisplayInfo => ({ id: d.id, workArea: d.workArea });

/**
 * Owns the compact overlay window: creates it on first use, shows and hides
 * it (it is hidden, not destroyed, so it is instant to bring back), keeps its
 * place per display, and applies the overlay settings to the window.
 */
export class OverlayController {
  private win: BrowserWindow | null = null;
  private state: OverlayWindowState;
  private saveTimer: NodeJS.Timeout | null = null;
  /** The pointer is over one of the overlay's controls (reported by its page). */
  private interactive = false;

  constructor(private readonly deps: OverlayControllerDeps) {
    this.state = deps.stateFile.read();
  }

  isVisible(): boolean {
    return this.win !== null && !this.win.isDestroyed() && this.win.isVisible();
  }

  getWindow(): BrowserWindow | null {
    return this.win && !this.win.isDestroyed() ? this.win : null;
  }

  show(): void {
    const win = this.getWindow() ?? this.create();
    if (win.isVisible()) return;
    this.place(win);
    this.reapplyCardHeight(); // M3-H: `place` put the window back to its own size
    this.applySettings();
    // Without taking the focus: the user is typing or talking in another app.
    win.showInactive();
    this.deps.platform.overlay.raise(win);
    this.deps.onVisibilityChanged(true);
  }

  hide(): void {
    const win = this.getWindow();
    if (!win || !win.isVisible()) return;
    this.saveNow();
    win.hide();
    this.deps.onVisibilityChanged(false);
  }

  /** Applies click-through and capture exclusion. (Opacity and text size are applied by the page.) Called on show and when settings change. */
  applySettings(): void {
    const win = this.getWindow();
    if (!win) return;
    const settings = this.deps.getSettings();
    if (this.captureExcluded && !settings.overlayHideFromCapture) {
      // Electron 45 on macOS 26 does not clear content protection once it was set on a
      // window (isContentProtected() stays true after setContentProtection(false)), so
      // "show it in screen sharing again" needs a fresh window.
      this.recreate();
      return;
    }
    if (settings.overlayHideFromCapture && !this.captureExcluded) {
      this.deps.platform.overlay.setCaptureExcluded(win, true);
      this.captureExcluded = true;
    }
    this.applyMouse();
  }

  /** See the `overlay.setInteractive` command. */
  setInteractive(interactive: boolean): void {
    this.interactive = interactive;
    this.applyMouse();
  }

  /** For automated checks: where the window is and how it is configured. */
  describe(): { visible: boolean; bounds: { x: number; y: number; width: number; height: number } | null; ignoringMouse: boolean; captureExcluded: boolean; cardExtra: number } {
    const win = this.getWindow();
    return {
      visible: this.isVisible(),
      bounds: win ? win.getBounds() : null,
      ignoringMouse: this.ignoringMouse,
      captureExcluded: this.captureExcluded,
      cardExtra: this.cardExtra.up + this.cardExtra.down, // M3-H
    };
  }

  dispose(): void {
    this.saveNow();
    const win = this.getWindow();
    this.win = null;
    if (win) win.destroy();
  }

  /* ---- M3-H: room for a card (the catch-up summary) above the captions ---- */
  /** What the page asked for, and how much the window is currently taller than its own size, above and below. */
  private cardWanted = 0;
  private cardExtra = { up: 0, down: 0 };

  /**
   * Grows the window by `height` pixels for a card, or back with 0. It grows
   * upward as far as the screen allows, so the caption lines (anchored to the
   * bottom of the window) stay exactly where they are on screen, and downward
   * only for the rest. The extra height is never remembered as the overlay's size.
   */
  setCardHeight(height: number): void {
    this.cardWanted = Math.max(0, Math.round(height));
    const win = this.getWindow();
    if (!win) return;
    const base = this.ownBounds(win);
    const area = screen.getDisplayMatching(base).workArea;
    const up = Math.min(this.cardWanted, Math.max(0, base.y - area.y));
    const down = Math.min(this.cardWanted - up, Math.max(0, area.y + area.height - (base.y + base.height)));
    if (up === this.cardExtra.up && down === this.cardExtra.down) return;
    this.cardExtra = { up, down };
    win.setBounds({ x: base.x, y: base.y - up, width: base.width, height: base.height + up + down });
  }

  private reapplyCardHeight(): void {
    this.cardExtra = { up: 0, down: 0 };
    if (this.cardWanted > 0) this.setCardHeight(this.cardWanted);
  }

  /** The window's bounds without the room it currently gives to a card. */
  private ownBounds(win: BrowserWindow): { x: number; y: number; width: number; height: number } {
    const b = win.getBounds();
    const extra = this.cardExtra.up + this.cardExtra.down;
    // A window the user made smaller than the card room meanwhile: treat what is left as its own size.
    if (b.height - extra < OVERLAY_MIN_SIZE.height) return b;
    return { x: b.x, y: b.y + this.cardExtra.up, width: b.width, height: b.height - extra };
  }
  /* ---- end M3-H ---- */

  /** Content protection has been switched on for the current window. */
  private captureExcluded = false;

  /** Replaces the window by a new one in the same place and the same visibility. */
  private recreate(): void {
    const old = this.getWindow();
    if (!old) return;
    const wasVisible = old.isVisible();
    this.saveNow();
    this.win = null;
    old.destroy();
    if (!wasVisible) return;
    const win = this.create();
    this.place(win);
    this.applySettings();
    win.showInactive();
    this.deps.platform.overlay.raise(win);
  }

  private ignoringMouse = false;
  private applyMouse(): void {
    const win = this.getWindow();
    if (!win) return;
    const ignore = this.deps.getSettings().overlayClickThrough && !this.interactive;
    if (ignore === this.ignoringMouse) return;
    this.ignoringMouse = ignore;
    // `forward` keeps mouse-move events coming, so the page can tell when the pointer reaches a control.
    win.setIgnoreMouseEvents(ignore, { forward: true });
  }

  private create(): BrowserWindow {
    const win = createOverlayWindow({
      width: OVERLAY_MIN_SIZE.width,
      height: OVERLAY_MIN_SIZE.height,
      minWidth: OVERLAY_MIN_SIZE.width,
      minHeight: OVERLAY_MIN_SIZE.height,
      frame: false,
      resizable: true,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      // Transparent: the page paints the strip. "Opacity" fades its background only, never the text (M2-D-10).
      transparent: true,
      hasShadow: false,
      ...this.deps.platform.overlay.windowOptions(),
    });
    this.win = win;
    this.ignoringMouse = false;
    this.interactive = false;
    this.captureExcluded = false;
    // M3-H: a new window loads a new page, which asks for card room again if it needs it.
    this.cardWanted = 0;
    this.cardExtra = { up: 0, down: 0 };
    win.on('close', (event) => {
      if (this.deps.isQuitting()) return;
      event.preventDefault();
      this.deps.onCloseRequest();
    });
    win.on('closed', () => {
      if (this.win === win) this.win = null;
    });
    const changed = (): void => this.scheduleSave();
    win.on('move', changed);
    win.on('resize', changed);
    return win;
  }

  private place(win: BrowserWindow): void {
    const resolved = resolveOverlayBounds(this.state, screen.getAllDisplays().map(toInfo), screen.getPrimaryDisplay().id);
    if (resolved) win.setBounds(resolved.bounds);
  }

  private scheduleSave(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.saveNow(), 400);
  }

  private saveNow(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    const win = this.getWindow();
    // A hidden window has not been moved by the user; a window never shown has nothing to remember.
    if (!win || !win.isVisible()) return;
    const bounds = this.ownBounds(win); // M3-H: without the room a card takes
    const next = rememberOverlayBounds(this.state, toInfo(screen.getDisplayMatching(bounds)), bounds);
    if (JSON.stringify(next) === JSON.stringify(this.state)) return;
    this.state = next;
    try {
      this.deps.stateFile.write(next);
    } catch {
      // Not remembered this time; the overlay still works.
    }
  }
}
