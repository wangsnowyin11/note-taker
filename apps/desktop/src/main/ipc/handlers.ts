import type { OverlayState, PrivacyPaneId, MainWindowView } from '@shared/commands';
import type { HotkeyStatus } from '@shared/hotkeys';
import type { SettingsView } from '@shared/settings';
import type { AppEvent } from '@shared/events';
import type { AudioState } from '@shared/setup'; // M4-A
import { canonicalLang } from '@shared/lang';
import type { AssistantService } from '../assistant'; // M3 assistant
import type { GlossaryService } from '../glossary'; // M4
import type { InsightsService } from '../insights';
import type { LlmService } from '../llm';
import { getPlatform, type Platform, type PrivacyPane } from '../platform';
import type { SessionController } from '../session/sessionController';
import type { SettingsStore } from '../settings/settingsStore';
import type { SetupService } from '../setup'; // M4-A
import type { Store } from '../store';
import type { TranslationService } from '../translation';
import { broadcast as broadcastToWindows } from '../windows';
import type { CommandHandlers } from './register';
import { renameMeeting } from './renameMeeting';

const PRIVACY_PANES: Record<PrivacyPaneId, PrivacyPane> = { microphone: 'microphone', 'system-audio': 'systemAudio' };

/* ---- M2 workstream G ---- */
/** What the overlay and hotkey commands need from the shell (`src/main/shell.ts`). */
export type ShellCommands = {
  overlay: {
    getState(): OverlayState;
    setVisible(visible: boolean): OverlayState;
    expand(): OverlayState;
    setInteractive(interactive: boolean): void;
    setCardHeight(height: number): void; // M3-H
  };
  /** `owner`: the calling page, so the suspension ends with it. */
  hotkeys: { getStatus(): HotkeyStatus[]; setSuspended(suspended: boolean, owner: number): HotkeyStatus[] };
  showMainWindowAt(view: MainWindowView): void;
  settingsChanged(view: SettingsView): void;
};
/* ---- end workstream G ---- */

/* ---- M3 "After the meeting" ---- */
/** Built in `src/main/index.ts` from the notes service and Electron's clipboard and save dialog. */
export type AfterMeetingCommands = Pick<
  CommandHandlers,
  'bookmarks.add' | 'bookmarks.update' | 'bookmarks.remove' | 'notes.get' | 'notes.generate' | 'notes.cancel' | 'notes.copy' | 'notes.export' | 'meetings.search'
> & {
  /** A meeting is about to be deleted. */
  cancelMeeting(meetingId: string): void;
};
/* ---- end "After the meeting" ---- */

/* ---- M4-A ---- */
/** Onboarding and setup status (`src/main/setup`) and the input levels (`src/main/audio/levels.ts`). */
export type SetupCommands = Pick<SetupService, 'view' | 'setProgress' | 'testCapture' | 'verifySpeech' | 'soundCheck' | 'copySignInCommand' | 'settingsChanged'> & {
  audioState(): AudioState;
};
/* ---- end M4-A ---- */

/** Binds each contract command to the service that implements it. */
export function createCommandHandlers(deps: {
  controller: SessionController;
  store: Store;
  settings: SettingsStore;
  translation: Pick<TranslationService, 'request' | 'setDisplayLang' | 'translateAll' | 'cancelAll' | 'cancelMeeting' | 'preferredLangChanged'>;
  llm: Pick<LlmService, 'status' | 'test'>;
  /** M3 assistant (Explain and Ask). */
  assistant: Pick<AssistantService, 'explain' | 'ask' | 'cancel'>;
  /** M3-H: key points and "Catch me up". */
  insights: Pick<
    InsightsService,
    'openKeyPoints' | 'closeKeyPoints' | 'setKeyPointsView' | 'refresh' | 'snapshot' | 'requestCatchUp' | 'cancelCatchUp' | 'cancelMeeting' | 'settingsChanged'
  >;
  /** Defaults to the running platform; injectable for tests. */
  platform?: Pick<Platform, 'openPrivacySettings'>;
  /** Defaults to every registered window; injectable for tests. */
  broadcast?: (event: AppEvent) => void;
  /** Workstream G: overlay, hotkeys, and telling every window about a settings change. */
  shell: ShellCommands;
  /** M3 "After the meeting": notes, bookmarks, search, export. */
  afterMeeting: AfterMeetingCommands;
  /** M4-A: onboarding, setup status, input levels. Optional so that a test of other commands need not build it. */
  setup?: SetupCommands;
  /** M4 glossary. */
  glossary: Pick<GlossaryService, 'view' | 'add' | 'update' | 'remove' | 'import'>;
}): CommandHandlers {
  const { controller, store, settings, translation, llm, shell, insights } = deps;
  /* ---- M4-A ---- */
  const setup = (): SetupCommands => {
    if (!deps.setup) throw new Error('Setup is not available.');
    return deps.setup;
  };
  /* ---- end M4-A ---- */
  return {
    'session.start': (req) => controller.startLive(req),
    'session.stop': () => controller.stop(),
    'session.getState': () => controller.getState(),
    'speaker.rename': (req) => controller.renameSpeaker(req),
    'meetings.list': () => store.listMeetings(),
    'meetings.get': (id) => {
      const detail = store.getMeetingDetail(id);
      // M3-H: the stored key points come with the meeting.
      return detail ? { ...detail, keyPoints: insights.snapshot(id) } : null;
    },
    'meetings.delete': (id) => {
      // Translation still running for this meeting would write into rows that are about to go.
      translation.cancelMeeting(id);
      insights.cancelMeeting(id); // M3-H
      deps.afterMeeting.cancelMeeting(id); // a notes run for it stops too
      return controller.deleteMeeting(id);
    },
    'settings.get': () => settings.view(),
    'settings.set': (patch) => {
      const before = settings.get().preferredLang;
      const view = settings.apply(patch);
      // M2-D-05: a new "my language" puts translated turns back to the original, before any window hears of it.
      if (canonicalLang(before) !== canonicalLang(view.settings.preferredLang)) translation.preferredLangChanged();
      shell.settingsChanged(view); // workstream G: other windows, the overlay window and the hotkeys follow
      insights.settingsChanged(); // M3-H: "keep key points updated in the background" may have been switched on
      deps.setup?.settingsChanged(patch); // M4-A: a replaced key is no longer "checked"; the setup summary follows
      return view;
    },
    'meetings.rename': (req) => renameMeeting({ store, broadcast: deps.broadcast ?? broadcastToWindows }, req),
    /* ---- M2 workstream G ---- */
    'overlay.getState': () => shell.overlay.getState(),
    'overlay.setVisible': (visible) => shell.overlay.setVisible(visible),
    'overlay.expand': () => shell.overlay.expand(),
    'overlay.setInteractive': (interactive) => shell.overlay.setInteractive(interactive),
    'hotkeys.getStatus': () => shell.hotkeys.getStatus(),
    'hotkeys.setSuspended': (suspended, context) => shell.hotkeys.setSuspended(suspended, context.senderId),
    'window.showMain': (view) => shell.showMainWindowAt(view),
    /* ---- end workstream G ---- */
    'system.openPrivacySettings': (pane) => (deps.platform ?? getPlatform()).openPrivacySettings(PRIVACY_PANES[pane]),
    'translation.request': (req) => translation.request(req),
    'turn.setDisplayLang': (req) => translation.setDisplayLang(req),
    'translation.translateAll': (req) => translation.translateAll(req),
    'translation.cancelAll': (id) => translation.cancelAll(id),
    'llm.getStatus': () => llm.status(),
    'llm.test': () => llm.test(),
    /* ---- M3 assistant ---- */
    'assistant.explain': (req) => deps.assistant.explain(req),
    'assistant.ask': (req) => deps.assistant.ask(req),
    'assistant.cancel': (requestId) => deps.assistant.cancel(requestId),
    'assistant.askHistory': (meetingId) => store.listAsks(meetingId),
    /* ---- end M3 assistant ---- */
    /* ---- M3-H ---- */
    'keypoints.open': (id, context) => insights.openKeyPoints(id, context.senderId),
    'keypoints.close': (id, context) => insights.closeKeyPoints(id, context.senderId),
    'keypoints.setView': (req, context) => insights.setKeyPointsView(req.meetingId, context.senderId, req.view), // M4
    // Resolves once the update is started; its outcome arrives as events.
    'keypoints.refresh': (id) => {
      insights.refresh(id).catch(() => undefined);
      if (!store.getMeeting(id)) throw new Error('This meeting is not saved, so it has no key points.');
    },
    'catchup.request': (req) => insights.requestCatchUp(req),
    'catchup.cancel': (id) => insights.cancelCatchUp(id),
    'overlay.setCardHeight': (height) => shell.overlay.setCardHeight(height),
    /* ---- end M3-H ---- */
    /* ---- M3 "After the meeting" ---- */
    'bookmarks.add': deps.afterMeeting['bookmarks.add'],
    'bookmarks.update': deps.afterMeeting['bookmarks.update'],
    'bookmarks.remove': deps.afterMeeting['bookmarks.remove'],
    'notes.get': deps.afterMeeting['notes.get'],
    'notes.generate': deps.afterMeeting['notes.generate'],
    'notes.cancel': deps.afterMeeting['notes.cancel'],
    'notes.copy': deps.afterMeeting['notes.copy'],
    'notes.export': deps.afterMeeting['notes.export'],
    'meetings.search': deps.afterMeeting['meetings.search'],
    /* ---- end "After the meeting" ---- */
    /* ---- M4-A ---- */
    'setup.getStatus': () => setup().view(),
    'setup.setProgress': (patch) => setup().setProgress(patch),
    'setup.testCapture': (req) => setup().testCapture(req),
    'setup.verifySpeech': () => setup().verifySpeech(),
    'setup.soundCheck': (action) => setup().soundCheck(action),
    'setup.copySignInCommand': () => setup().copySignInCommand(),
    'audio.getState': () => deps.setup?.audioState() ?? { levels: null, hint: null },
    /* ---- end M4-A ---- */
    /* ---- M4 glossary and "this is me" ---- */
    'glossary.get': (req) => deps.glossary.view(req?.meetingId),
    'glossary.add': (req) => deps.glossary.add(req),
    'glossary.update': (req) => deps.glossary.update(req),
    'glossary.remove': (id) => deps.glossary.remove(id),
    'glossary.import': (req) => deps.glossary.import(req),
    'speaker.setSelf': (req) => controller.setSelfSpeaker(req),
    /* ---- end M4 glossary ---- */
  };
}
