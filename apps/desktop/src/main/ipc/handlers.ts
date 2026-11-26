import type { SessionController } from '../session/sessionController';
import type { SettingsStore } from '../settings/settingsStore';
import type { Store } from '../store';
import type { CommandHandlers } from './register';

/** Binds each contract command to the service that implements it. */
export function createCommandHandlers(deps: {
  controller: SessionController;
  store: Store;
  settings: SettingsStore;
}): CommandHandlers {
  const { controller, store, settings } = deps;
  return {
    'session.start': (req) => controller.startLive(req),
    'session.stop': () => controller.stop(),
    'session.getState': () => controller.getState(),
    'speaker.rename': (req) => controller.renameSpeaker(req),
    'meetings.list': () => store.listMeetings(),
    'meetings.get': (id) => store.getMeetingDetail(id),
    'meetings.delete': (id) => controller.deleteMeeting(id),
    'settings.get': () => settings.view(),
    'settings.set': (patch) => settings.apply(patch),
  };
}
