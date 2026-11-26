import { join } from 'node:path';
import { app, dialog, Menu, type MenuItemConstructorOptions } from 'electron';
import { createLogger } from './log';
import { startReplay } from './replay';
import type { SessionController } from './session/sessionController';

const log = createLogger('dev-menu');

export function sampleReplayPath(name: string): string {
  return join(app.getAppPath(), 'fixtures', 'replay', name);
}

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

  const template: MenuItemConstructorOptions[] = [
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' } as MenuItemConstructorOptions] : []),
    { role: 'fileMenu' },
    { role: 'editMenu' },
    { role: 'windowMenu' },
    ...(app.isPackaged ? [] : [developer]),
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}
