/**
 * Main process entry: builds the services, registers the IPC contract, opens
 * the window. All network access and all storage live in this process.
 */
import { join } from 'node:path';
import { app, clipboard, dialog, ipcMain } from 'electron';
import { replayFromCommandLine, startLaunchReplay } from './cli';
import { installMenu } from './devMenu';
import { createInsightsFake, INSIGHTS_LATENCY_FILE_NAME, InsightsLatencyLog, InsightsService } from './insights';
import { GlossaryService } from './glossary'; // M4
import { createCommandHandlers } from './ipc/handlers';
import { registerCommandHandlers } from './ipc/register';
import { ASSISTANT_LATENCY_FILE, AssistantService } from './assistant'; // M3 assistant
import { createAppLlm } from './llm/setup';
import { createLogger } from './log';
import { createPipelineFactory } from './pipeline';
import { getPlatform } from './platform';
import { SessionController } from './session/sessionController';
import { SettingsStore } from './settings/settingsStore';
import { createShell, type Shell } from './shell';
import { Store } from './store';
import { LATENCY_FILE_NAME, LatencyLog, TranslationService } from './translation';
import { createAfterMeeting } from './notes/setup';
/* ---- M4-A ---- */
import { LevelMonitor, withLevelMonitor } from './audio/levels';
import { SetupService, SetupStateFile, setupOptionsFromEnv, withSoundCheckDemo } from './setup';
import { verifySttKey } from './stt';
/* ---- end M4-A ---- */
import { broadcast, broadcastUi, getMainWindow, isTrustedSender, onPageGone } from './windows';

const log = createLogger('main');

// Dev runs keep their data apart from an installed app. NOTE_TAKER_USER_DATA
// points a run at a throwaway directory (used by automated launches).
if (process.env.NOTE_TAKER_USER_DATA) {
  app.setPath('userData', process.env.NOTE_TAKER_USER_DATA);
} else if (!app.isPackaged) {
  app.setPath('userData', join(app.getPath('appData'), 'Note Taker Dev'));
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  void main().catch((err: unknown) => {
    log.error('startup failed', err);
    dialog.showErrorBox('Note Taker could not start', err instanceof Error ? err.message : String(err));
    app.exit(1);
  });
}

async function main(): Promise<void> {
  await app.whenReady();

  const platform = getPlatform();
  const store = new Store(platform.paths.database());
  const reopened = store.closeDanglingMeetings();
  if (reopened > 0) log.warn(`${reopened} meeting(s) were left open by a previous run and have been closed`);

  const settings = new SettingsStore(platform.paths.settingsFile(), platform.secureStore);
  // Translation (M2-F): Claude through the backend chosen in Settings; it sees every event after the windows do.
  const llm = createAppLlm({ settings, userDataDir: platform.paths.userData(), isPackaged: app.isPackaged, env: process.env });
  const translation = new TranslationService({
    store,
    llm,
    broadcast,
    latency: new LatencyLog(join(platform.paths.userData(), LATENCY_FILE_NAME)),
    getPreferredLang: () => settings.get().preferredLang,
  });
  /* ---- M3 assistant (Explain and Ask) ---- */
  const assistant = new AssistantService({ store, llm, broadcast, latencyFile: join(platform.paths.userData(), ASSISTANT_LATENCY_FILE) });
  /* ---- end M3 assistant ---- */
  /* ---- M3-H: rolling key points and "Catch me up" ---- */
  const insights = new InsightsService({
    store,
    // Dev and automated runs with the fake backend: the insights prompts get their own deterministic answers.
    llm: !app.isPackaged && process.env.NOTE_TAKER_LLM_BACKEND === 'fake' ? createInsightsFake(process.env) : llm,
    broadcast,
    getSettings: () => settings.get(),
    latency: new InsightsLatencyLog(join(platform.paths.userData(), INSIGHTS_LATENCY_FILE_NAME)),
  });
  // A window that closes or reloads no longer shows a key-points panel.
  onPageGone((pageId) => insights.viewerGone(pageId));
  /* ---- end M3-H ---- */
  let shell: Shell | null = null;
  let quitting = false;
  /* ---- M3 "After the meeting": notes, bookmarks, history search, export ---- */
  const afterMeeting = createAfterMeeting({
    store,
    llm,
    settings,
    getSession: () => controller.getState(),
    broadcast: broadcastUi,
    getDialogParent: getMainWindow,
  });
  /* ---- end "After the meeting" ---- */
  /* ---- M4-A: input levels and the silent-input hint. The pipeline is unchanged: the monitor is one more listener on its audio source. ---- */
  const hintMs = Number(process.env.NOTE_TAKER_SILENCE_HINT_MS);
  const levelMonitor = new LevelMonitor({
    onLevels: (meetingId, channels) => broadcastUi({ type: 'audio.levels', meetingId, channels }),
    onHint: (hint) => broadcastUi({ type: 'audio.hint', hint }),
    onSystemAudioHeard: () => setup.systemAudioHeard(),
    // Development and automated runs: the hint without the 10 s wait.
    ...(!app.isPackaged && Number.isFinite(hintMs) && hintMs > 0 ? { silenceMs: hintMs } : {}),
  });
  const basePipeline = createPipelineFactory({ platform, settings, store });
  /* ---- end M4-A ---- */
  const glossary = new GlossaryService(store); // M4
  const controller = new SessionController({
    store,
    sessionKeyterms: (meetingId, requested) => glossary.startSession(meetingId, requested), // M4
    getSettings: () => settings.get(),
    broadcast: (event) => {
      broadcast(event);
      translation.onEvent(event);
      insights.onEvent(event); // M3-H
      // The menu-bar item follows the session state.
      if (event.type === 'session.state') shell?.sessionChanged(event.session);
      // M3 "After the meeting": notes are written when a live meeting ends.
      // M4-A: the throwaway session of onboarding's sound check gets no notes.
      if (event.type === 'session.state' && !setup.isSoundCheck(event.session)) afterMeeting.sessionChanged(event.session);
      if (event.type === 'session.state') setup.sessionChanged(event.session); // M4-A
    },
    // M4-A: the level monitor listens in; a sound check in demo mode captions the sample's own words.
    pipeline: withSoundCheckDemo(withLevelMonitor(basePipeline, levelMonitor), { starting: () => setup.startingSoundCheck, provider: () => setup.speechProvider() }),
    meetingAudioDir: platform.paths.meetingAudioDir,
  });

  /* ---- M4-A: setup status, onboarding progress, capture test, key check, sound check ---- */
  const setup: SetupService = new SetupService({
    stateFile: new SetupStateFile(join(platform.paths.userData(), 'setup-state.json')),
    platform,
    settings,
    llm,
    controller,
    // The same audio source a session gets, feeding the level meter (no meeting: `null`).
    createAudioSource: (scenario) => {
      const source = basePipeline.createAudioSource({
        meetingId: 'setup-capture-test',
        scenario,
        sourceLang: settings.get().meetingSourceLang,
        preferredLang: settings.get().preferredLang,
        keyterms: [],
        rawAudioDir: null,
      });
      levelMonitor.begin(null, scenario);
      source.onFrame((frame) => levelMonitor.onFrame(frame));
      return source;
    },
    monitor: levelMonitor,
    deleteMeeting: async (id) => {
      translation.cancelMeeting(id);
      insights.cancelMeeting(id);
      afterMeeting.commands.cancelMeeting(id);
      await controller.deleteMeeting(id);
    },
    hasLiveMeetings: () => store.listMeetings().some((meeting) => meeting.mode !== 'replay'),
    broadcast: broadcastUi,
    writeClipboard: (text) => clipboard.writeText(text),
    verifySttKey,
    soundDir: join(platform.paths.userData(), 'onboarding'),
    options: setupOptionsFromEnv(process.env, app.isPackaged),
  });
  // A sound check that a previous run could not clean up (the app quit mid-check).
  void setup.removeSoundCheckMeetings().catch((err: unknown) => log.warn('could not remove a leftover sound-check meeting', err));
  /* ---- end M4-A ---- */

  // Windows, overlay, menu-bar item and global hotkeys (see shell.ts).
  const ui = (shell = createShell({ controller, settings, platform, isQuitting: () => quitting, quit: () => app.quit() }));
  // For automated checks only: lets a test read window, tray and hotkey state from the main process.
  if (process.env.NOTE_TAKER_TEST_HOOKS === '1') (globalThis as { __noteTakerTest?: Shell }).__noteTakerTest = ui;

  // The global "translate the latest turn" hotkey (registered by the shell) toggles through the same path as the button.
  ui.hotkeys.setHandler('translateLatest', () => {
    try {
      translation.toggleLatest(settings.get().preferredLang);
    } catch (err) {
      log.warn('the translate hotkey could not switch the latest turn', err);
    }
  });

  // M3-H: the global "Catch me up" hotkey. The summary shows in the overlay when it is on screen, otherwise in the full window.
  ui.hotkeys.setHandler('catchUp', () => {
    try {
      const started = insights.catchUpLatest();
      if (!started) log.info('the catch-up hotkey was pressed with no meeting to summarize');
      else if (!ui.overlay.getState().visible) ui.showMainWindowAt('live');
    } catch (err) {
      log.warn('the catch-up hotkey could not start a summary', err);
    }
  });

  // M4: the optional "explain the latest sentence" hotkey. Explain lives in the full window, so that is where it goes.
  ui.hotkeys.setHandler('explainLatest', () => ui.explainLatestSentence());

  // M3 "After the meeting": the global bookmark hotkey marks "now" in the meeting in session.
  ui.hotkeys.setHandler('bookmark', () => afterMeeting.bookmarkNow());

  registerCommandHandlers(
    ipcMain,
    createCommandHandlers({
      controller,
      store,
      settings,
      translation,
      llm,
      assistant,
      shell: ui,
      insights,
      afterMeeting: afterMeeting.commands,
      // M4-A
      setup: {
        view: () => setup.view(),
        setProgress: (patch) => setup.setProgress(patch),
        testCapture: (req) => setup.testCapture(req),
        verifySpeech: () => setup.verifySpeech(),
        soundCheck: (action) => setup.soundCheck(action),
        copySignInCommand: () => setup.copySignInCommand(),
        settingsChanged: (patch) => setup.settingsChanged(patch),
        audioState: () => levelMonitor.state(),
      },
      glossary, // M4
    }),
    isTrustedSender,
  );
  installMenu(controller, ui);

  const win = ui.openMainWindow();
  log.info(`ready (schema v${store.schemaVersion()}, data in ${platform.paths.userData()})`);

  const replay = replayFromCommandLine();
  if (replay) {
    win.webContents.once('did-finish-load', () => {
      log.info(`replaying ${replay.file} at ${replay.speed}x`);
      startLaunchReplay(controller, replay).catch((err: unknown) => log.error('replay failed', err));
    });
  }

  app.on('second-instance', () => void ui.showMainWindow());
  app.on('activate', () => {
    // Dock icon clicked: bring back the full window unless the overlay is what the user is using.
    if (!ui.overlay.getState().visible) ui.showMainWindow();
  });
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  // End the session cleanly (meeting gets its end time) before the process exits.
  app.on('before-quit', (event) => {
    if (quitting) return;
    quitting = true;
    event.preventDefault();
    translation.dispose();
    assistant.dispose(); // M3 assistant
    insights.dispose(); // M3-H
    afterMeeting.dispose();
    setup.dispose(); // M4-A
    void llm.dispose();
    void controller
      .stop()
      .catch((err: unknown) => log.error('stop on quit failed', err))
      .finally(() => {
        ui.dispose();
        store.close();
        // Deferred: a quit requested while the first one is still being cancelled is ignored.
        setImmediate(() => app.quit());
      });
  });
}
