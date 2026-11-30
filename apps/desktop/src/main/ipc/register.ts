import type { IpcMain, IpcMainInvokeEvent } from 'electron';
import { COMMAND_NAMES, commandChannel, type CommandName, type CommandReq, type CommandRes } from '@shared/commands';
import { validators } from './validate';

/** One implementation per command. The mapped type makes a missing or extra handler a compile error. */
export type CommandHandlers = {
  [K in CommandName]: (req: CommandReq<K>, context: CommandContext) => CommandRes<K> | Promise<CommandRes<K>>;
};

/** Who sent a command. Most handlers do not care. */
export type CommandContext = {
  /** `webContents.id` of the calling window's page. */
  senderId: number;
};

/**
 * Registers exactly the commands of the contract on `ipcMain`, each on its own
 * channel. A call is served only if it comes from a trusted sender and its
 * argument passes validation.
 */
export function registerCommandHandlers(
  ipcMain: Pick<IpcMain, 'handle'>,
  handlers: CommandHandlers,
  isTrustedSender: (event: IpcMainInvokeEvent) => boolean,
): void {
  const register = <K extends CommandName>(name: K): void => {
    ipcMain.handle(commandChannel(name), async (event, raw: unknown) => {
      if (!isTrustedSender(event)) throw new Error('Forbidden.');
      const req = validators[name](raw);
      return handlers[name](req, { senderId: event.sender.id });
    });
  };
  for (const name of COMMAND_NAMES) register(name);
}
