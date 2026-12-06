/**
 * Setup in the main process (M4-A): gathers what `buildSetupStatus` needs,
 * keeps the onboarding progress, and runs the three things onboarding does for
 * real: the capture test, the speech-key check and the sound check.
 *
 * It never runs the Claude sign-in and never sees a credential: the sign-in
 * command is only shown and copied.
 */
import type { MeetingId, SessionSnapshot } from '@shared/domain';
import { isSttProviderId, sttProviderKeyId, STT_PROVIDERS, type SettingsPatch, type SttProviderId } from '@shared/settings';
import type {
  CaptureTestRequest,
  CaptureTestResult,
  OnboardingProgressPatch,
  SetupUiEvent,
  SetupView,
  SoundCheckAction,
  SoundCheckState,
  SpeechVerification,
} from '@shared/setup';
import type { LevelMonitor } from '../audio/levels';
import type { LlmService } from '../llm';
import { createLogger } from '../log';
import type { Platform, Playback } from '../platform';
import type { SessionController } from '../session/sessionController';
import { toSessionError, type AudioSource } from '../session/seams';
import type { SettingsStore } from '../settings/settingsStore';
import type { VerifySttOptions, VerifySttResult } from '../stt/verify';
import { runCaptureTest, type CaptureTestOptions } from './captureTest';
import { ensureSpeechSample, ensureToneFile, SOUND_CHECK_TEXT } from './sample';
import type { SetupStateFile } from './stateFile';
import { buildSetupStatus } from './status';

const log = createLogger('setup');

export const SOUND_CHECK_TITLE = 'Sound check';

export type SetupServiceDeps = {
  stateFile: SetupStateFile;
  platform: Pick<Platform, 'paths' | 'permissions' | 'sound' | 'claudeBinary' | 'shellCommand'>;
  settings: Pick<SettingsStore, 'get' | 'getProviderKey'>;
  llm: Pick<LlmService, 'status'>;
  controller: Pick<SessionController, 'getState' | 'startLive' | 'stop'>;
  /** The audio source a session would use (already feeding the level monitor). */
  createAudioSource: (scenario: 'online' | 'room') => AudioSource;
  monitor: Pick<LevelMonitor, 'end' | 'endFor'>;
  /** Deletes a meeting the way the `meetings.delete` command does. */
  deleteMeeting: (id: MeetingId) => Promise<void>;
  /** True when at least one live meeting is saved: this user has evidently used the app before. */
  hasLiveMeetings: () => boolean;
  broadcast: (event: SetupUiEvent) => void;
  writeClipboard: (text: string) => void;
  verifySttKey: (id: string, options: VerifySttOptions) => Promise<VerifySttResult>;
  /** Where the generated sounds are kept. */
  soundDir: string;
  /** Development switches (see `setupOptionsFromEnv`). */
  options?: SetupOptions;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Timings of the capture test (tests). */
  captureTest?: Partial<CaptureTestOptions>;
  /** How long the sound check keeps listening after the sample ended, for the last captions. Default 4 s. */
  soundCheckTailMs?: number;
};

export type SetupOptions = {
  /** Audio comes from a recording: no helper, no permission, and nothing is played through the speakers. */
  recording?: boolean;
  /** The fake Claude backend is in use. */
  llmFake?: boolean;
  /** Overrides the `sttProvider` setting, as the pipeline does. */
  sttProvider?: string | null;
  sttUrl?: string | null;
  /** Never open onboarding by itself (automated runs that are not about onboarding). */
  autoShowOff?: boolean;
  /** Use this Claude Code executable in the sign-in command. */
  claudePath?: string | null;
};

/** `NOTE_TAKER_ONBOARDING=off` and the switches the pipeline and the Claude setup already read. */
export function setupOptionsFromEnv(env: NodeJS.ProcessEnv, isPackaged: boolean): SetupOptions {
  return {
    recording: Boolean(env.NOTE_TAKER_AUDIO_FILE),
    llmFake: !isPackaged && env.NOTE_TAKER_LLM_BACKEND === 'fake',
    sttProvider: env.NOTE_TAKER_STT_PROVIDER || null,
    sttUrl: env.NOTE_TAKER_STT_URL || null,
    autoShowOff: env.NOTE_TAKER_ONBOARDING === 'off',
    claudePath: (!isPackaged && env.NOTE_TAKER_CLAUDE_PATH) || null,
  };
}

const IDLE_CHECK: SoundCheckState = { running: false, meetingId: null, sample: null, sampleText: null, durationMs: 0, error: null };
const isActive = (session: SessionSnapshot): boolean => session.status !== 'idle' && session.status !== 'error';

export class SetupService {
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly options: SetupOptions;
  /** A check that could not reach the service: shown now, not remembered for the next run. */
  private transient: SpeechVerification | null = null;
  private testing = false;
  private check: SoundCheckState = IDLE_CHECK;
  private checkStarting = false;
  private playback: Playback | null = null;
  /** Bumped by every start and stop: a finished sample of an older run must not stop a newer one. */
  private checkRun = 0;

  constructor(private readonly deps: SetupServiceDeps) {
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.options = deps.options ?? {};
  }

  /** The speech provider a session would really use. */
  private provider(): SttProviderId {
    const override = this.options.sttProvider;
    return isSttProviderId(override) ? override : this.deps.settings.get().sttProvider;
  }

  /** What is ready, right now. Reads local state only: no cloud service is called. */
  async view(): Promise<SetupView> {
    const { deps } = this;
    const provider = this.provider();
    const llm = deps.llm.status();
    // A request that worked is remembered, so the next run does not start from "not checked".
    if (llm.state === 'ready' && !this.options.llmFake) {
      const last = deps.stateFile.get().claudeLastOk;
      if (last?.backend !== llm.backend || this.now() - last.at > 60_000) {
        deps.stateFile.update((state) => ({ ...state, claudeLastOk: { backend: llm.backend, at: this.now() } }));
      }
    }
    const state = deps.stateFile.get();
    const recording = this.options.recording === true;
    const status = buildSetupStatus({
      now: this.now(),
      helperPresent: deps.platform.paths.audioHelperBinary() !== null,
      recording,
      microphone: recording ? 'not-needed' : safe(() => deps.platform.permissions.microphone(), 'unknown' as const),
      systemAudioPermission: recording ? 'not-needed' : await deps.platform.permissions.systemAudio().catch(() => 'unknown' as const),
      systemAudioHeardAt: state.systemAudioHeardAt,
      provider,
      keyStored: STT_PROVIDERS[provider].needsKey && deps.settings.getProviderKey(sttProviderKeyId(provider)) !== null,
      speechVerification: this.transient?.provider === provider ? this.transient : (state.speechVerified[provider] ?? null),
      llm,
      llmFake: this.options.llmFake === true,
      claudeLastOk: state.claudeLastOk,
    });
    return {
      status,
      onboarding: state.onboarding,
      autoShow:
        !this.options.autoShowOff && state.onboarding.finishedAt === null && state.onboarding.closedAt === null && !safe(() => deps.hasLiveMeetings(), false),
      claudeSignInCommand: this.signInCommand(),
    };
  }

  /** Recomputes the status and tells every window. */
  async changed(): Promise<SetupView> {
    const view = await this.view();
    this.deps.broadcast({ type: 'setup.changed', view });
    return view;
  }

  setProgress(patch: OnboardingProgressPatch): Promise<SetupView> {
    const at = this.now();
    this.deps.stateFile.update((state) => {
      let onboarding = { ...state.onboarding };
      if (patch.restart) onboarding = { step: 'welcome', finishedAt: null, closedAt: null };
      if (patch.step) onboarding.step = patch.step;
      if (patch.finished) onboarding = { ...onboarding, finishedAt: at, closedAt: null };
      else if (patch.closed && onboarding.finishedAt === null) onboarding.closedAt = at;
      return { ...state, onboarding };
    });
    return this.changed();
  }

  /** `claude auth login` with the bundled executable, ready to paste into a terminal. The app never runs it. */
  signInCommand(): string {
    const binary = this.options.claudePath || this.deps.platform.claudeBinary();
    return this.deps.platform.shellCommand(binary ?? 'claude', ['auth', 'login']);
  }

  copySignInCommand(): void {
    this.deps.writeClipboard(this.signInCommand());
  }

  async testCapture(req: CaptureTestRequest): Promise<CaptureTestResult> {
    if (isActive(this.deps.controller.getState()) || this.checkStarting) throw new Error('A session is already running. Stop it first.');
    if (this.testing) throw new Error('A test is already running.');
    this.testing = true;
    const recording = this.options.recording === true;
    try {
      const before = recording ? 'not-needed' : await this.deps.platform.permissions.systemAudio().catch(() => 'unknown' as const);
      const tone = ensureToneFile(this.deps.soundDir);
      const outcome = await runCaptureTest(
        {
          createSource: this.deps.createAudioSource,
          // With a recording as input nothing listens to the speakers, so nothing is played.
          playTone: () => (recording ? { done: this.sleep(tone.durationMs), stop: () => {} } : this.deps.platform.sound.play(tone.file)),
          now: this.now,
          sleep: this.sleep,
        },
        // With a recording as input there is nobody to speak: the plain "not silence" test applies.
        { ...this.deps.captureTest, systemAudio: req.systemAudio, expectPrompt: before === 'undetermined', requireSpeech: req.speak === true && !recording },
      ).catch((err: unknown) => ({ microphone: { outcome: 'failed' as const, peak: 0 }, systemAudio: null, error: toSessionError(err, 'audio-failed') }));
      const floor = 'noiseFloor' in outcome && outcome.noiseFloor !== undefined ? `, room noise ${outcome.noiseFloor.toFixed(4)}, loudest ${outcome.microphone.peak.toFixed(4)}` : '';
      log.info(`capture test: microphone ${outcome.microphone.outcome}, system audio ${outcome.systemAudio?.outcome ?? 'not tested'}${floor}`);
      const { noiseFloor: _noiseFloor, ...result } = outcome as typeof outcome & { noiseFloor?: number };
      if (outcome.systemAudio?.outcome === 'captured' && !recording) this.systemAudioHeard(false);
      return { ...result, view: await this.changed() };
    } finally {
      this.testing = false;
      this.deps.monitor.endFor(null);
    }
  }

  /** One real, minimal connection with the stored key of the selected speech service. */
  async verifySpeech(): Promise<SetupView> {
    const provider = this.provider();
    const result = await this.deps.verifySttKey(provider, {
      getProviderKey: (id) => this.deps.settings.getProviderKey(id),
      url: this.options.sttUrl ?? undefined,
    });
    const at = this.now();
    this.transient = null;
    if (result.ok) this.remember(provider, { provider, ok: true, at });
    else if (result.code === 'auth' || result.code === 'failed') this.remember(provider, { provider, ok: false, code: result.code, message: result.message, at });
    else if (result.code === 'network') this.transient = { provider, ok: false, code: 'network', message: result.message, at };
    else this.remember(provider, null);
    log.info(`speech key check for ${provider}: ${result.ok ? 'accepted' : result.code}`);
    return this.changed();
  }

  private remember(provider: SttProviderId, verification: SpeechVerification | null): void {
    this.deps.stateFile.update((state) => {
      const speechVerified = { ...state.speechVerified };
      if (verification) speechVerified[provider] = verification;
      else delete speechVerified[provider];
      return { ...state, speechVerified };
    });
  }

  /** Call with every settings patch that was applied: a key that changed is no longer "checked". */
  settingsChanged(patch: SettingsPatch): void {
    for (const id of Object.keys(patch.providerKeys ?? {})) {
      const provider = (Object.keys(STT_PROVIDERS) as SttProviderId[]).find((candidate) => sttProviderKeyId(candidate) === id);
      if (!provider) continue;
      this.remember(provider, null);
      if (this.transient?.provider === provider) this.transient = null;
    }
    void this.changed().catch((err: unknown) => log.warn('could not refresh the setup status', err));
  }

  /** Sound played on this computer was captured: the only proof that system audio works. */
  systemAudioHeard(announce = true): void {
    if (this.options.recording) return;
    const before = this.deps.stateFile.get().systemAudioHeardAt;
    this.deps.stateFile.update((state) => ({ ...state, systemAudioHeardAt: this.now() }));
    if (announce && before === null) void this.changed().catch(() => undefined);
  }

  /** True while a sound check's session is being created: its speech provider is built in this time. */
  get startingSoundCheck(): boolean {
    return this.checkStarting;
  }

  /** The speech provider a session would really use (the setting, or the development override). */
  speechProvider(): SttProviderId {
    return this.provider();
  }

  /** True for the throwaway session of a sound check: it gets no meeting notes. */
  isSoundCheck(session: Pick<SessionSnapshot, 'meetingId'>): boolean {
    if (this.checkStarting) return true;
    return session.meetingId !== null && (this.check.meetingId === session.meetingId || this.deps.stateFile.get().soundCheckMeetings.includes(session.meetingId));
  }

  /** Call with every session snapshot. */
  sessionChanged(session: SessionSnapshot): void {
    if (isActive(session)) return;
    this.deps.monitor.end();
    if (this.check.running && !this.checkStarting) this.check = { ...this.check, running: false };
    // A failed Start is the moment the status is most likely to have changed (a permission was refused).
    if (session.status === 'error') void this.changed().catch(() => undefined);
  }

  async soundCheck(action: SoundCheckAction): Promise<SoundCheckState> {
    return action === 'start' ? this.startSoundCheck() : this.stopSoundCheck();
  }

  private async startSoundCheck(): Promise<SoundCheckState> {
    if (this.check.running || this.checkStarting) return this.check;
    await this.removeSoundCheckMeetings();
    if (isActive(this.deps.controller.getState())) throw new Error('A session is already running. Stop it first.');
    if (this.testing) throw new Error('A test is already running.');
    const run = ++this.checkRun;
    const recording = this.options.recording === true;
    this.checkStarting = true;
    try {
      const sample = recording
        ? // A recording is the input: nothing is played, but the check runs as long as the spoken sample would.
          { file: '', kind: 'speech' as const, durationMs: 7500 }
        : await ensureSpeechSample({ dir: this.deps.soundDir, synthesizeSpeech: (text, file) => this.deps.platform.sound.synthesizeSpeech(text, file) });
      // Online: system audio is what a remote meeting sounds like to the app, and the sample comes out of the speakers.
      const session = await this.deps.controller.startLive({ title: SOUND_CHECK_TITLE, scenario: 'online' });
      if (session.status === 'error' || session.meetingId === null) {
        this.check = { ...IDLE_CHECK, error: session.error ?? { code: 'internal', message: 'The sound check could not start.' } };
        return this.check;
      }
      const meetingId = session.meetingId;
      this.deps.stateFile.update((state) => ({ ...state, soundCheckMeetings: [...state.soundCheckMeetings.filter((id) => id !== meetingId), meetingId] }));
      this.check = {
        running: true,
        meetingId,
        sample: sample.kind,
        sampleText: sample.kind === 'speech' ? SOUND_CHECK_TEXT : null,
        durationMs: sample.durationMs,
        error: null,
      };
      this.playback = recording ? { done: this.sleep(sample.durationMs), stop: () => {} } : this.deps.platform.sound.play(sample.file);
      const playback = this.playback;
      void playback.done
        .then(() => this.sleep(this.deps.soundCheckTailMs ?? 4000))
        .then(async () => {
          if (run !== this.checkRun) return;
          if (this.deps.controller.getState().meetingId === meetingId) await this.deps.controller.stop();
          this.check = { ...this.check, running: false };
        })
        .catch((err: unknown) => log.warn('the sound check did not end cleanly', err));
      return this.check;
    } catch (err) {
      this.check = { ...IDLE_CHECK, error: toSessionError(err) };
      return this.check;
    } finally {
      this.checkStarting = false;
    }
  }

  private async stopSoundCheck(): Promise<SoundCheckState> {
    this.checkRun++;
    this.playback?.stop();
    this.playback = null;
    const meetingId = this.check.meetingId;
    if (meetingId !== null && this.deps.controller.getState().meetingId === meetingId && isActive(this.deps.controller.getState())) {
      await this.deps.controller.stop();
    }
    await this.removeSoundCheckMeetings();
    this.check = IDLE_CHECK;
    return this.check;
  }

  /** Deletes the throwaway meetings of earlier sound checks (also ones a previous run left behind). */
  async removeSoundCheckMeetings(): Promise<void> {
    const ids = this.deps.stateFile.get().soundCheckMeetings;
    if (ids.length === 0) return;
    const kept: string[] = [];
    for (const id of ids) {
      try {
        await this.deps.deleteMeeting(id);
      } catch (err) {
        // Still in session: tried again at the next stop or the next launch.
        kept.push(id);
        log.warn(`could not delete the sound-check meeting ${id}`, err);
      }
    }
    this.deps.stateFile.update((state) => ({ ...state, soundCheckMeetings: kept }));
  }

  dispose(): void {
    this.checkRun++;
    this.playback?.stop();
    this.playback = null;
  }
}

function safe<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}
