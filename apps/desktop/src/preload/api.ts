import type { IpcRenderer, IpcRendererEvent } from 'electron';
import {
  commandChannel,
  IPC_EVENT_CHANNEL,
  IPC_MENU_CHANNEL,
  IPC_UI_CHANNEL,
  UI_EVENT_TYPES,
  isMenuAction,
  type CommandName,
  type CommandReq,
  type CommandRes,
  type MenuAction,
  type NoteTakerApi,
  type UiEvent,
} from '@shared/commands';
import type { AppEvent } from '@shared/events';

/**
 * Electron wraps a rejected handler as "Error invoking remote method
 * '<channel>': Error: <message>". The channel is internal, so only the
 * handler's own message is passed on to the page.
 */
export function plainCommandError(err: unknown): Error {
  const raw = err instanceof Error ? err.message : String(err);
  const message = raw.replace(/^Error invoking remote method '[^']*':\s*/, '').replace(/^(?:(?:[A-Za-z]*Error|InvalidRequest):\s*)+/, '');
  return new Error(message || 'The command failed.');
}

/**
 * Builds the object exposed to the renderer. Each method is bound to one fixed
 * channel; the channel name never comes from the renderer, so there is no way
 * to reach an IPC channel that is not part of the contract.
 */
export function createApi(ipc: Pick<IpcRenderer, 'invoke' | 'on' | 'removeListener'>): NoteTakerApi {
  const call = <K extends CommandName>(name: K, req?: CommandReq<K>): Promise<CommandRes<K>> =>
    (ipc.invoke(commandChannel(name), req) as Promise<CommandRes<K>>).catch((err: unknown) => {
      throw plainCommandError(err);
    });

  return {
    session: {
      start: (req) => call('session.start', req ?? {}),
      stop: () => call('session.stop'),
      getState: () => call('session.getState'),
    },
    speakers: {
      rename: (req) => call('speaker.rename', req),
      setSelf: (req) => call('speaker.setSelf', req), // M4 "this is me"
    },
    /* ---- M4 glossary ---- */
    glossary: {
      get: (req) => call('glossary.get', req),
      add: (req) => call('glossary.add', req),
      update: (req) => call('glossary.update', req),
      remove: (id) => call('glossary.remove', id),
      import: (req) => call('glossary.import', req),
    },
    /* ---- end M4 glossary ---- */
    meetings: {
      list: () => call('meetings.list'),
      get: (id) => call('meetings.get', id),
      delete: (id) => call('meetings.delete', id),
      rename: (req) => call('meetings.rename', req),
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
    system: {
      openPrivacySettings: (pane) => call('system.openPrivacySettings', pane),
    },
    translation: {
      request: (req) => call('translation.request', req),
      setDisplayLang: (req) => call('turn.setDisplayLang', req),
      translateAll: (req) => call('translation.translateAll', req),
      cancelAll: (meetingId) => call('translation.cancelAll', meetingId),
    },
    llm: {
      getStatus: () => call('llm.getStatus'),
      test: () => call('llm.test'),
    },
    /* ---- M3 assistant ---- */
    assistant: {
      explain: (req) => call('assistant.explain', req),
      ask: (req) => call('assistant.ask', req),
      cancel: (requestId) => call('assistant.cancel', requestId),
      askHistory: (meetingId) => call('assistant.askHistory', meetingId),
    },
    /* ---- end M3 assistant ---- */
    menu: {
      subscribe: (listener) => {
        const wrapped = (_event: IpcRendererEvent, action: MenuAction): void => {
          if (isMenuAction(action)) listener(action);
        };
        ipc.on(IPC_MENU_CHANNEL, wrapped);
        return () => {
          ipc.removeListener(IPC_MENU_CHANNEL, wrapped);
        };
      },
    },
    /* ---- M2 workstream G ---- */
    overlay: {
      getState: () => call('overlay.getState'),
      setVisible: (visible) => call('overlay.setVisible', visible),
      expand: () => call('overlay.expand'),
      setInteractive: (interactive) => call('overlay.setInteractive', interactive),
      showMainWindow: (view) => call('window.showMain', view),
    },
    hotkeys: {
      getStatus: () => call('hotkeys.getStatus'),
      setSuspended: (suspended) => call('hotkeys.setSuspended', suspended),
    },
    ui: {
      subscribe: (listener) => {
        const wrapped = (_event: IpcRendererEvent, payload: UiEvent): void => {
          if ((UI_EVENT_TYPES as readonly unknown[]).includes(payload?.type)) listener(payload);
        };
        ipc.on(IPC_UI_CHANNEL, wrapped);
        return () => {
          ipc.removeListener(IPC_UI_CHANNEL, wrapped);
        };
      },
    },
    /* ---- end workstream G ---- */
    /* ---- M3-H ---- */
    insights: {
      openKeyPoints: (meetingId) => call('keypoints.open', meetingId),
      closeKeyPoints: (meetingId) => call('keypoints.close', meetingId),
      refreshKeyPoints: (meetingId) => call('keypoints.refresh', meetingId),
      setKeyPointsView: (req) => call('keypoints.setView', req),
      catchUp: (req) => call('catchup.request', req),
      cancelCatchUp: (meetingId) => call('catchup.cancel', meetingId),
      setOverlayCardHeight: (height) => call('overlay.setCardHeight', height),
    },
    /* ---- end M3-H ---- */
    /* ---- M3 "After the meeting" ---- */
    bookmarks: {
      add: (req) => call('bookmarks.add', req ?? {}),
      update: (req) => call('bookmarks.update', req),
      remove: (req) => call('bookmarks.remove', req),
    },
    notes: {
      get: (meetingId) => call('notes.get', meetingId),
      generate: (req) => call('notes.generate', req),
      cancel: (req) => call('notes.cancel', req),
      copy: (req) => call('notes.copy', req),
      export: (req) => call('notes.export', req),
    },
    search: {
      meetings: (req) => call('meetings.search', req),
    },
    /* ---- end "After the meeting" ---- */
    /* ---- M4-A ---- */
    setup: {
      getStatus: () => call('setup.getStatus'),
      setProgress: (patch) => call('setup.setProgress', patch),
      testCapture: (req) => call('setup.testCapture', req),
      verifySpeech: () => call('setup.verifySpeech'),
      soundCheck: (action) => call('setup.soundCheck', action),
      copySignInCommand: () => call('setup.copySignInCommand'),
    },
    audio: {
      getState: () => call('audio.getState'),
    },
    /* ---- end M4-A ---- */
  };
}
