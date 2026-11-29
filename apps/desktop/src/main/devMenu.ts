import { join } from 'node:path';
import { app, BrowserWindow, dialog, Menu, type BaseWindow, type MenuItemConstructorOptions } from 'electron';
import { IPC_MENU_CHANNEL, type MenuAction } from '@shared/commands';
import { createLogger } from './log';
import { startReplay } from './replay';
import type { SessionController } from './session/sessionController';
import { createMainWindow, getWindows } from './windows';

const log = createLogger('dev-menu');

export function sampleReplayPath(name: string): string {
  return join(app.getAppPath(), 'fixtures', 'replay', name);
}

/**
 * Sends a menu choice to the window it was made in (or the app's window; a
 * new one if none is open, as "Settings…" must work with no window on macOS).
 */
function sendMenuAction(action: MenuAction, from?: BaseWindow): void {
  const windows = getWindows();
  const target = windows.find((win) => win === from) ?? BrowserWindow.getFocusedWindow() ?? windows[0];
  if (target && windows.includes(target)) {
    if (target.isMinimized()) target.restore();
    target.webContents.send(IPC_MENU_CHANNEL, action);
    return;
  }
  const created = createMainWindow();
  created.webContents.once('did-finish-load', () => created.webContents.send(IPC_MENU_CHANNEL, action));
}

const menuAction =
  (action: MenuAction) =>
  (_item: unknown, window: BaseWindow | undefined): void =>
    sendMenuAction(action, window);

/** Application menu. The Developer submenu exists only in unpackaged (dev) runs. */
export function installMenu(controller: SessionController): void {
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
  // The macOS app menu, spelled out (instead of `role: 'appMenu'`) so it can carry "Settings…".
  const appMenu: MenuItemConstructorOptions = {
    label: app.name,
    submenu: [
      { role: 'about' },
      { type: 'separator' },
      settingsItem,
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
      { role: 'togglefullscreen' },
    ],
  };

  const isMac = process.platform === 'darwin';
  const template: MenuItemConstructorOptions[] = [
    ...(isMac ? [appMenu] : []),
    isMac ? { role: 'fileMenu' } : { label: 'File', submenu: [settingsItem, { type: 'separator' }, { role: 'quit' }] },
    { role: 'editMenu' },
    view,
    { role: 'windowMenu' },
    ...(app.isPackaged ? [] : [developer]),
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}
