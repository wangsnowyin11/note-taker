/**
 * The app's windows and its presence outside them (M2, workstream G): the full
 * window with its close guard, the compact overlay, the menu-bar item and the
 * global hotkeys, and the rules that keep them consistent.
 */
import { join } from 'node:path';
import { app, globalShortcut, type BrowserWindow } from 'electron';
import { IPC_MENU_CHANNEL, type MainWindowView, type OverlayState } from '@shared/commands';
import { IDLE_SESSION, type SessionSnapshot } from '@shared/domain';
import { HOTKEY_INFO, type HotkeyAction, type HotkeyStatus } from '@shared/hotkeys';
import type { SettingsView } from '@shared/settings';
import { guardClose } from './closeGuard';
import { HotkeyService } from './hotkeys/hotkeyService';
import { createLogger } from './log';
import { OverlayController } from './overlay/overlayController';
import { isLastSessionWindow, planOverlayHide, planSessionStart, type WindowsOnScreen } from './overlay/visibility';
import { OverlayStateFile } from './overlay/windowStateFile';
import type { Platform } from './platform';
import type { SessionController } from './session/sessionController';
import type { SettingsStore } from './settings/settingsStore';
import { TrayItemView } from './tray/tray';
import { trayModel, type TrayItemId, type TrayModel } from './tray/trayModel';
import { broadcastUi, confirmStopAndClose, createMainWindow, getMainWindow, onPageGone } from './windows';

const log = createLogger('shell');

export type ShellDeps = {
  controller: Pick<SessionController, 'getState' | 'startLive' | 'stop'>;
  settings: Pick<SettingsStore, 'get'>;
  platform: Pick<Platform, 'overlay' | 'paths'>;
  isQuitting: () => boolean;
  quit: () => void;
};

export type Shell = {
  /** Opens a new full window (with the close guard). */
  openMainWindow(): BrowserWindow;
  /** Brings the full window to the front, opening one if there is none. */
  showMainWindow(): BrowserWindow;
  overlay: {
    getState(): OverlayState;
    setVisible(visible: boolean): OverlayState;
    toggle(): OverlayState;
    expand(): OverlayState;
    setInteractive(interactive: boolean): void;
    /** M3-H: room for a card above the captions (0: none). */
    setCardHeight(height: number): void;
  };
  hotkeys: {
    getStatus(): HotkeyStatus[];
    /** `owner` is the id of the page that asked; its suspension ends when that page goes away. */
    setSuspended(suspended: boolean, owner: number): HotkeyStatus[];
    /**
     * Hook for a hotkey whose action is implemented elsewhere. Workstream F
     * (translation) calls `setHandler('translateLatest', …)`; until then the
     * hotkey is registered and does nothing but log.
     */
    setHandler(action: HotkeyAction, handler: () => void): void;
  };
  /** Brings the full window to the front on a view (used by the overlay's error message). */
  showMainWindowAt(view: MainWindowView): void;
  /** M4: brings the full window to the front on the live captions and has it explain the sentence that was just said. */
  explainLatestSentence(): void;
  /** Call with every session snapshot the controller broadcasts. */
  sessionChanged(session: SessionSnapshot): void;
  /** Call after settings were changed: applies them and tells every window. */
  settingsChanged(view: SettingsView): void;
  /**
   * For automated checks (see NOTE_TAKER_TEST_HOOKS in index.ts): what choosing a
   * menu-bar item or pressing a hotkey does, without the OS delivering the click or key.
   */
  simulate(input: { tray: TrayItemId } | { hotkey: HotkeyAction }): void;
  /** For automated checks: the current tray, hotkey and window state. */
  describe(): { tray: TrayModel; hotkeys: HotkeyStatus[]; overlay: ReturnType<OverlayController['describe']>; mainOpen: boolean };
  dispose(): void;
};

export function createShell(deps: ShellDeps): Shell {
  const { controller, settings } = deps;
  let session: SessionSnapshot = IDLE_SESSION;
  try {
    session = controller.getState();
  } catch {
    // not ready yet; the first broadcast brings it
  }

  const onScreen = (): WindowsOnScreen => ({ mainOpen: getMainWindow() !== null, overlayVisible: overlay.isVisible() });
  const overlayState = (): OverlayState => ({ visible: overlay.isVisible() });

  const openMainWindow = (): BrowserWindow => {
    const opened = createMainWindow();
    guardClose(opened, {
      sessionStatus: () => controller.getState().status,
      isQuitting: deps.isQuitting,
      // With the overlay on screen the session stays visible, so the full window just closes.
      isLastWindow: () => isLastSessionWindow('main', onScreen()),
      confirm: confirmStopAndClose,
      stop: () => controller.stop(),
      onError: (err) => log.error('closing the window during a session failed', err),
    });
    return opened;
  };

  const showMainWindow = (): BrowserWindow => {
    const existing = getMainWindow();
    // The request may come from the overlay (a panel that never activates the app), the
    // menu-bar item or a hotkey while another app is in front: bring the app forward too.
    app.focus({ steal: true });
    if (!existing) return openMainWindow();
    if (existing.isMinimized()) existing.restore();
    existing.show();
    existing.focus();
    return existing;
  };

  const tray = new TrayItemView((id) => onTrayAction(id));
  const refreshTray = (): void => tray.update(trayModel(session, overlay.isVisible()));

  const overlay = new OverlayController({
    platform: deps.platform,
    stateFile: new OverlayStateFile(join(deps.platform.paths.userData(), 'overlay-window.json')),
    getSettings: () => settings.get(),
    isQuitting: deps.isQuitting,
    onCloseRequest: () => void setOverlayVisible(false),
    onVisibilityChanged: (visible) => {
      broadcastUi({ type: 'overlay.state', state: { visible } });
      refreshTray();
    },
  });

  function setOverlayVisible(visible: boolean): OverlayState {
    if (visible) overlay.show();
    else {
      // Never leave a running session with nothing on screen.
      if (planOverlayHide(controller.getState().status, onScreen()) === 'open-main-then-hide') showMainWindow();
      overlay.hide();
    }
    return overlayState();
  }

  const startSession = (): void => {
    const main = getMainWindow();
    const windows = { ...onScreen(), mainVisible: main !== null && main.isVisible() && !main.isMinimized() };
    if (planSessionStart(windows) === 'show-overlay') overlay.show();
    // A failed start ends in the `error` state, which every window and the tray show.
    controller.startLive({}).catch((err: unknown) => log.warn('start from the tray or a hotkey was rejected', err));
  };
  const stopSession = (): void => {
    controller.stop().catch((err: unknown) => log.error('stop from the tray or a hotkey failed', err));
  };
  const sessionRunning = (): boolean => !['idle', 'error'].includes(controller.getState().status);

  const hotkeyHandlers = new Map<HotkeyAction, () => void>([
    ['toggleSession', () => (sessionRunning() ? stopSession() : startSession())],
    ['toggleOverlay', () => void setOverlayVisible(!overlay.isVisible())],
  ]);
  const runHotkey = (action: HotkeyAction): void => {
    const handler = hotkeyHandlers.get(action);
    if (!handler) {
      log.info(`hotkey "${HOTKEY_INFO[action].label}" pressed; nothing is connected to it yet`);
      return;
    }
    try {
      handler();
    } catch (err) {
      log.error(`hotkey ${action} failed`, err);
    }
  };
  const hotkeys = new HotkeyService(globalShortcut, runHotkey);

  function onTrayAction(id: TrayItemId): void {
    if (id === 'start') startSession();
    else if (id === 'stop') stopSession();
    else if (id === 'show-window') showMainWindow();
    else if (id === 'toggle-overlay') setOverlayVisible(!overlay.isVisible());
    else if (id === 'quit') deps.quit();
  }

  const reportUnavailable = (status: HotkeyStatus[]): void => {
    for (const s of status) {
      if (s.state === 'unavailable') log.warn(`hotkey ${s.accelerator} (${s.action}) is taken by another app or the system`);
    }
  };
  // M2-D-01: a window that closes, reloads or crashes while it records a shortcut gives the hotkeys back.
  onPageGone((pageId) => void hotkeys.release(pageId));
  reportUnavailable(hotkeys.apply(settings.get().hotkeys));
  refreshTray();

  return {
    openMainWindow,
    showMainWindow,
    overlay: {
      getState: overlayState,
      setVisible: setOverlayVisible,
      toggle: () => setOverlayVisible(!overlay.isVisible()),
      expand: () => {
        showMainWindow();
        overlay.hide();
        return overlayState();
      },
      setInteractive: (interactive) => overlay.setInteractive(interactive),
      setCardHeight: (height) => overlay.setCardHeight(height), // M3-H
    },
    hotkeys: {
      getStatus: () => hotkeys.status(),
      setSuspended: (suspended, owner) => hotkeys.setSuspended(suspended, owner),
      setHandler: (action, handler) => void hotkeyHandlers.set(action, handler),
    },
    showMainWindowAt: (view) => {
      const win = showMainWindow();
      const action = view === 'settings' ? 'open-settings' : 'open-live';
      if (win.webContents.isLoading()) win.webContents.once('did-finish-load', () => win.webContents.send(IPC_MENU_CHANNEL, action));
      else win.webContents.send(IPC_MENU_CHANNEL, action);
    },
    explainLatestSentence: () => {
      const win = showMainWindow();
      const send = (): void => win.webContents.send(IPC_MENU_CHANNEL, 'explain-latest');
      if (win.webContents.isLoading()) win.webContents.once('did-finish-load', send);
      else send();
    },
    sessionChanged: (next) => {
      session = next;
      refreshTray();
    },
    settingsChanged: (view) => {
      overlay.applySettings();
      reportUnavailable(hotkeys.apply(view.settings.hotkeys));
      broadcastUi({ type: 'settings.changed', view });
    },
    simulate: (input) => ('tray' in input ? onTrayAction(input.tray) : runHotkey(input.hotkey)),
    describe: () => ({
      tray: trayModel(session, overlay.isVisible()),
      hotkeys: hotkeys.status(),
      overlay: overlay.describe(),
      mainOpen: getMainWindow() !== null,
    }),
    dispose: () => {
      hotkeys.dispose();
      tray.dispose();
      overlay.dispose();
    },
  };
}
