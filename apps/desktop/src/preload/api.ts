import type { IpcRenderer, IpcRendererEvent } from 'electron';
import {
  commandChannel,
  IPC_EVENT_CHANNEL,
  type CommandName,
  type CommandReq,
  type CommandRes,
  type NoteTakerApi,
} from '@shared/commands';
import type { AppEvent } from '@shared/events';

/**
 * Builds the object exposed to the renderer. Each method is bound to one fixed
 * channel; the channel name never comes from the renderer, so there is no way
 * to reach an IPC channel that is not part of the contract.
 */
export function createApi(ipc: Pick<IpcRenderer, 'invoke' | 'on' | 'removeListener'>): NoteTakerApi {
  const call = <K extends CommandName>(name: K, req?: CommandReq<K>): Promise<CommandRes<K>> =>
    ipc.invoke(commandChannel(name), req) as Promise<CommandRes<K>>;

  return {
    session: {
      start: (req) => call('session.start', req ?? {}),
      stop: () => call('session.stop'),
      getState: () => call('session.getState'),
    },
    speakers: {
      rename: (req) => call('speaker.rename', req),
    },
    meetings: {
      list: () => call('meetings.list'),
      get: (id) => call('meetings.get', id),
      delete: (id) => call('meetings.delete', id),
    },
    settings: {
      get: () => call('settings.get'),
      set: (patch) => call('settings.set', patch),
    },
    events: {
      subscribe: (listener) => {
        // Never hand the IpcRendererEvent (which carries `sender`) to page code.
        const wrapped = (_event: IpcRendererEvent, payload: AppEvent): void => listener(payload);
        ipc.on(IPC_EVENT_CHANNEL, wrapped);
        return () => {
          ipc.removeListener(IPC_EVENT_CHANNEL, wrapped);
        };
      },
    },
  };
}
