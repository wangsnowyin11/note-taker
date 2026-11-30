import { join } from 'node:path';
import { app, dialog, Menu, type BrowserWindow, type MenuItemConstructorOptions } from 'electron';
import { IPC_MENU_CHANNEL, type MenuAction } from '@shared/commands';
import { createLogger } from './log';
import { startReplay } from './replay';
import type { SessionController } from './session/sessionController';

const log = createLogger('dev-menu');

export function sampleReplayPath(name: string): string {
  return join(app.getAppPath(), 'fixtures', 'replay', name);
}

/** What the menu needs from the shell: the full window (never the overlay) and the overlay switch. */
export type MenuShell = {
  showMainWindow(): BrowserWindow;
  overlay: { getState(): { visible: boolean }; toggle(): unknown };
};
let menuShell: MenuShell | null = null;

/**
 * Sends a menu choice to the full window, opening one if there is none
 * ("Settings…" must work with no window on macOS). Never to the overlay.
 */
function sendMenuAction(action: MenuAction): void {
  if (!menuShell) return;
  const target = menuShell.showMainWindow();
  if (target.webContents.isLoading()) target.webContents.once('did-finish-load', () => target.webContents.send(IPC_MENU_CHANNEL, action));
  else target.webContents.send(IPC_MENU_CHANNEL, action);
}

const menuAction = (action: MenuAction) => (): void => sendMenuAction(action);

/** Application menu. The Developer submenu exists only in unpackaged (dev) runs. */
export function installMenu(controller: SessionController, shell: MenuShell): void {
  menuShell = shell;
  const replay = (file: string, speed: number) => (): void => {
    void (async () => {
      await controller.stop();
      await startReplay(controller, { file, speed });
    })().catch((err: unknown) => {
      log.error('replay failed', err);
      dialog.showErrorBox('Replay failed', err instanceof Error ? err.message : String(err));
    });
  };

  const english = sampleReplayPath('english-3-speakers.jsonl');
  const mixed = sampleReplayPath('mixed-language.jsonl');
  const developer: MenuItemConstructorOptions = {
    label: 'Developer',
    submenu: [
      { label: 'Replay: English, 3 speakers (1x)', accelerator: 'CmdOrCtrl+Shift+1', click: replay(english, 1) },
      { label: 'Replay: English, 3 speakers (4x)', accelerator: 'CmdOrCtrl+Shift+2', click: replay(english, 4) },
      { label: 'Replay: Mixed languages (1x)', accelerator: 'CmdOrCtrl+Shift+3', click: replay(mixed, 1) },
      { label: 'Replay: Mixed languages (4x)', accelerator: 'CmdOrCtrl+Shift+4', click: replay(mixed, 4) },
      {
        label: 'Replay Log File…',
        click: () => {
          void dialog
            .showOpenDialog({ properties: ['openFile'], filters: [{ name: 'Replay log', extensions: ['jsonl'] }] })
            .then((result) => {
              const file = result.filePaths[0];
              if (!result.canceled && file) replay(file, 1)();
            });
        },
      },
      { type: 'separator' },
      { label: 'Stop Session', accelerator: 'CmdOrCtrl+.', click: () => void controller.stop() },
      { type: 'separator' },
      { role: 'reload' },
      { role: 'toggleDevTools' },
    ],
  };

  const settingsItem: MenuItemConstructorOptions = {
    id: 'settings',
    label: 'Settings…',
    accelerator: 'CmdOrCtrl+,',
    click: menuAction('open-settings'),
  };
  /* M4-A: reopens the guided setup at any time. */
  const setupItem: MenuItemConstructorOptions = { id: 'onboarding', label: 'Set Up Note Taker…', click: menuAction('open-onboarding') };
  // The macOS app menu, spelled out (instead of `role: 'appMenu'`) so it can carry "Settings…".
  const appMenu: MenuItemConstructorOptions = {
    label: app.name,
    submenu: [
      { role: 'about' },
      { type: 'separator' },
      settingsItem,
      setupItem, // M4-A
      { type: 'separator' },
      { role: 'services' },
      { type: 'separator' },
      { role: 'hide' },
      { role: 'hideOthers' },
      { role: 'unhide' },
      { type: 'separator' },
      { role: 'quit' },
    ],
  };
  // Zoom changes the caption text size only; the rest of the window keeps its size.
  const view: MenuItemConstructorOptions = {
    label: 'View',
    submenu: [
      { id: 'caption-zoom-in', label: 'Zoom In', accelerator: 'CmdOrCtrl+Plus', click: menuAction('caption-zoom-in') },
      // Cmd+= is the same key without Shift; both work, as in other Mac apps.
      { label: 'Zoom In', accelerator: 'CmdOrCtrl+=', visible: false, acceleratorWorksWhenHidden: true, click: menuAction('caption-zoom-in') },
      { id: 'caption-zoom-out', label: 'Zoom Out', accelerator: 'CmdOrCtrl+-', click: menuAction('caption-zoom-out') },
      { id: 'caption-zoom-reset', label: 'Actual Size', accelerator: 'CmdOrCtrl+0', click: menuAction('caption-zoom-reset') },
      { type: 'separator' },
      // No accelerator here: the overlay's shortcut is a global hotkey, set in Settings.
      { id: 'toggle-overlay', label: 'Show or Hide Overlay', click: () => void shell.overlay.toggle() },
      { type: 'separator' },
      { role: 'togglefullscreen' },
    ],
  };

  const isMac = process.platform === 'darwin';
  const template: MenuItemConstructorOptions[] = [
    ...(isMac ? [appMenu] : []),
    isMac ? { role: 'fileMenu' } : { label: 'File', submenu: [settingsItem, setupItem, { type: 'separator' }, { role: 'quit' }] },
    { role: 'editMenu' },
    view,
    { role: 'windowMenu' },
    ...(app.isPackaged ? [] : [developer]),
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}
