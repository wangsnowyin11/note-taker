import { join } from 'node:path';
import { BrowserWindow, dialog, shell, type IpcMainInvokeEvent } from 'electron';
import { IPC_EVENT_CHANNEL } from '@shared/commands';
import type { AppEvent } from '@shared/events';

/** Every window that shows session data. The compact overlay (M2) registers here too. */
const windows = new Set<BrowserWindow>();

const WEB_PREFERENCES: Electron.WebPreferences = {
  preload: join(__dirname, '../preload/index.js'),
  contextIsolation: true,
  sandbox: true,
  nodeIntegration: false,
  webSecurity: true,
};

/** Locks a window to the app's own page and joins it to the event broadcast. */
export function registerWindow(win: BrowserWindow): void {
  windows.add(win);
  win.on('closed', () => windows.delete(win));
  // The renderer never navigates and never opens windows; links go to the system browser.
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) void shell.openExternal(url);
    return { action: 'deny' };
  });
}

export function createMainWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 980,
    height: 720,
    minWidth: 480,
    minHeight: 360,
    show: false,
    title: 'Note Taker',
    webPreferences: WEB_PREFERENCES,
  });
  registerWindow(win);
  win.once('ready-to-show', () => win.show());

  // electron-vite sets ELECTRON_RENDERER_URL to the dev server in `npm run dev`.
  const devUrl = process.env.ELECTRON_RENDERER_URL;
  if (devUrl) void win.loadURL(devUrl);
  else void win.loadFile(join(__dirname, '../renderer/index.html'));
  return win;
}

/** The question asked before the last window closes during a session. True = stop and close. */
export async function confirmStopAndClose(win: BrowserWindow): Promise<boolean> {
  if (win.isMinimized()) win.restore();
  win.show();
  const { response } = await dialog.showMessageBox(win, {
    type: 'question',
    message: 'Stop listening and close?',
    detail: 'A session is running. Closing the window stops it and saves the meeting.',
    buttons: ['Stop and Close', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
  });
  return response === 0;
}

export function getWindows(): BrowserWindow[] {
  return [...windows];
}

/** Sends a contract event to every registered window. */
export function broadcast(event: AppEvent): void {
  for (const win of windows) {
    if (!win.isDestroyed()) win.webContents.send(IPC_EVENT_CHANNEL, event);
  }
}

/** A command is honoured only from the top frame of one of our own windows. */
export function isTrustedSender(event: IpcMainInvokeEvent): boolean {
  const win = BrowserWindow.fromWebContents(event.sender);
  return win !== null && windows.has(win) && event.senderFrame === event.sender.mainFrame;
}
