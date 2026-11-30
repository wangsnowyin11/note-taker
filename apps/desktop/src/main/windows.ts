import { join } from 'node:path';
import { BrowserWindow, dialog, shell, type BrowserWindowConstructorOptions, type IpcMainInvokeEvent } from 'electron';
import { IPC_EVENT_CHANNEL, IPC_UI_CHANNEL, type UiEvent } from '@shared/commands';
import type { AppEvent } from '@shared/events';

/** Every window that shows session data: the full window and the compact overlay. */
const windows = new Set<BrowserWindow>();
/** The full window, when one is open. The overlay is never "the main window". */
let mainWindow: BrowserWindow | null = null;

const WEB_PREFERENCES: Electron.WebPreferences = {
  preload: join(__dirname, '../preload/index.js'),
  contextIsolation: true,
  sandbox: true,
  nodeIntegration: false,
  webSecurity: true,
};

const pageGoneListeners = new Set<(pageId: number) => void>();
function notifyPageGone(pageId: number): void {
  for (const listener of pageGoneListeners) listener(pageId);
}
/**
 * Calls `listener` with the id of a window's page (`webContents.id`, the id a
 * command's sender has) when that page closes, reloads or crashes.
 */
export function onPageGone(listener: (pageId: number) => void): void {
  pageGoneListeners.add(listener);
}

/** Hash of the renderer page that shows the compact overlay instead of the full window. */
export const OVERLAY_ROUTE = 'overlay';

/** Locks a window to the app's own page and joins it to the event broadcast. */
export function registerWindow(win: BrowserWindow): void {
  windows.add(win);
  win.on('closed', () => windows.delete(win));
  // Whatever a page had switched on in the main process ends with that page.
  const pageId = win.webContents.id;
  win.on('closed', () => notifyPageGone(pageId));
  win.webContents.on('render-process-gone', () => notifyPageGone(pageId));
  win.webContents.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) notifyPageGone(pageId); // a reload
  });
  // The renderer never navigates and never opens windows; links go to the system browser.
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) void shell.openExternal(url);
    return { action: 'deny' };
  });
}

/** Loads the app's one page into a window; `route` selects the view (see renderer/src/main.tsx). */
function loadRenderer(win: BrowserWindow, route?: string): void {
  // electron-vite sets ELECTRON_RENDERER_URL to the dev server in `npm run dev`.
  const devUrl = process.env.ELECTRON_RENDERER_URL;
  if (devUrl) void win.loadURL(route ? `${devUrl}#${route}` : devUrl);
  else void win.loadFile(join(__dirname, '../renderer/index.html'), route ? { hash: route } : undefined);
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
  mainWindow = win;
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
  });
  win.once('ready-to-show', () => win.show());
  loadRenderer(win);
  return win;
}

/**
 * The compact overlay: the same page on its overlay route, in a frameless
 * window. Everything that makes it float, and everything OS-specific, is
 * passed in by the overlay controller (from the platform module).
 */
export function createOverlayWindow(options: BrowserWindowConstructorOptions): BrowserWindow {
  const win = new BrowserWindow({
    ...options,
    show: false,
    title: 'Note Taker captions',
    webPreferences: WEB_PREFERENCES,
  });
  registerWindow(win);
  loadRenderer(win, OVERLAY_ROUTE);
  return win;
}

/** The full window if one is open (it may be minimized or hidden behind others). */
export function getMainWindow(): BrowserWindow | null {
  return mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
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
    // Enter must not end a meeting: Cancel is the default (as for every confirmation in the app).
    defaultId: 1,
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

/** Sends an app-level change (settings, overlay shown or hidden) to every registered window. */
export function broadcastUi(event: UiEvent): void {
  for (const win of windows) {
    if (!win.isDestroyed()) win.webContents.send(IPC_UI_CHANNEL, event);
  }
}

/** A command is honoured only from the top frame of one of our own windows. */
export function isTrustedSender(event: IpcMainInvokeEvent): boolean {
  const win = BrowserWindow.fromWebContents(event.sender);
  return win !== null && windows.has(win) && event.senderFrame === event.sender.mainFrame;
}
