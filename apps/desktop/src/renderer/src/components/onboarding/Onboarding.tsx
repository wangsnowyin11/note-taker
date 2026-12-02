/**
 * Guided setup (M4-A, PRD 6.1). A page of the full window, like Settings: the
 * top bar and the Start button stay where they are, so setup never stands
 * between the user and the app. Every step can be skipped, and every step shows
 * what the main process actually found (`SetupView`), never an assumption.
 */
import { useCallback, useEffect, useReducer, useRef } from 'react';
import {
  ONBOARDING_STEP_IDS,
  type MeetingId,
  type OnboardingStepId,
  type SessionSnapshot,
  type SettingsPatch,
  type SettingsView as SettingsData,
  type SetupView,
} from '@shared/index';
import { useApi } from '../../api';
import { failureMessage } from '../../lib/failures';
import { isSessionActive } from '../../state/app';
import { initialOnboarding, onboardingReducer, stepDone, stepMark, STEP_TITLES, type StepMark } from '../../state/onboarding';
import { visibleTurns, type TranscriptState } from '../../state/transcript';
import type { AudioLevels } from '../../state/useSetup';
import { ClaudeStep, DoneStep, LanguageStep, PermissionsStep, SoundCheckStep, SpeechStep, WelcomeStep } from './steps';

type Props = {
  /** null while loading. */
  view: SetupView | null;
  settings: SettingsData | null;
  onChangeSettings: (patch: SettingsPatch) => Promise<void>;
  /** Open on this step (a failed Start, a line of the Setup summary) instead of where the user left off. */
  initialStep?: OnboardingStepId;
  session: SessionSnapshot;
  live: TranscriptState;
  levels: AudioLevels;
  /** Re-reads the setup status (after something outside the page may have changed it). */
  onRefresh: () => void;
  /** The user left setup without finishing it. */
  onClose: () => void;
  /** The user finished; `start`: and wants to start a meeting now. */
  onFinish: (start: boolean) => void;
  /** The user finished and wants to see the glossary (Settings). Optional: without it the last step does not mention it. */
  onOpenGlossary?: () => void;
  /** The sound check's throwaway meeting is gone: the live view must not keep showing it. */
  onForgetMeeting: (meetingId: MeetingId) => void;
};

const MARK_LABEL: Record<StepMark, string> = { ok: 'done', problem: 'needs attention', todo: 'to do', none: '' };

export function Onboarding(props: Props): React.JSX.Element {
  const { view, settings, session, live, levels, onForgetMeeting } = props;
  const api = useApi();
  const [ui, dispatch] = useReducer(onboardingReducer, props.initialStep ?? view?.onboarding.step ?? 'welcome', initialOnboarding);
  const status = view?.status ?? null;

  // The step is remembered, so closing the window in the middle continues there.
  const savedStep = useRef<OnboardingStepId | null>(null);
  useEffect(() => {
    if (savedStep.current === ui.step) return;
    savedStep.current = ui.step;
    void api.setup.setProgress({ step: ui.step }).catch(() => undefined);
  }, [api, ui.step]);

  /* ---- sound check: a real, short session whose meeting is thrown away ---- */
  const checkMeeting = ui.soundCheck.check?.meetingId ?? null;
  const checkMeetingRef = useRef<MeetingId | null>(null);
  checkMeetingRef.current = checkMeeting;
  const endSoundCheck = useCallback(() => {
    const id = checkMeetingRef.current;
    if (id === null) return;
    checkMeetingRef.current = null;
    void api.setup
      .soundCheck('stop')
      .catch(() => undefined)
      .then(() => onForgetMeeting(id));
  }, [api, onForgetMeeting]);
  // Leaving the page ends a check that is still there. Through a ref: the cleanup must run on
  // unmount only, not whenever a prop of the page gets a new identity.
  const endRef = useRef(endSoundCheck);
  endRef.current = endSoundCheck;
  useEffect(() => () => endRef.current(), []);
  // The sample has played and the session has stopped by itself. "Over" needs the session to have
  // been seen running first: the answer to `start` can reach this page before the session's state does.
  const checkSessionOn = checkMeeting !== null && isSessionActive(session) && session.meetingId === checkMeeting;
  const sawCheckSession = useRef<MeetingId | null>(null);
  if (checkSessionOn) sawCheckSession.current = checkMeeting;
  const checkSessionOver = ui.soundCheck.phase === 'running' && !checkSessionOn && sawCheckSession.current === checkMeeting;
  useEffect(() => {
    if (checkSessionOver) dispatch({ type: 'soundCheck.sessionEnded' });
  }, [checkSessionOver]);
  // Should the session's state never arrive at all, the check still ends: after the sample and its tail.
  const checkDuration = ui.soundCheck.check?.durationMs ?? 0;
  useEffect(() => {
    if (ui.soundCheck.phase !== 'running') return;
    const timer = setTimeout(() => dispatch({ type: 'soundCheck.sessionEnded' }), checkDuration + 15_000);
    return () => clearTimeout(timer);
  }, [ui.soundCheck.phase, checkDuration]);
  const checkTurns = checkMeeting !== null && live.meetingId === checkMeeting ? visibleTurns(live.turns) : [];

  const goto = (step: OnboardingStepId): void => {
    if (ui.step === 'sound-check' && step !== 'sound-check') {
      endSoundCheck();
      dispatch({ type: 'soundCheck.reset' });
    }
    dispatch({ type: 'goto', step });
  };
  const index = ONBOARDING_STEP_IDS.indexOf(ui.step);
  const next = ONBOARDING_STEP_IDS[index + 1];
  const previous = ONBOARDING_STEP_IDS[index - 1];

  const startSoundCheck = (): void => {
    dispatch({ type: 'soundCheck.starting' });
    api.setup.soundCheck('start').then(
      (check) => dispatch({ type: 'soundCheck.started', check }),
      (err: unknown) => dispatch({ type: 'soundCheck.failed', message: failureMessage('The sound check could not start.', err) }),
    );
  };
  const testCapture = (what: 'microphone' | 'system-audio'): void => {
    dispatch({ type: 'capture.started', what });
    api.setup.testCapture({ systemAudio: what === 'system-audio' }).then(
      (result) => dispatch({ type: 'capture.finished', result }),
      (err: unknown) => dispatch({ type: 'capture.failed', message: failureMessage('The test could not run.', err) }),
    );
  };
  const verifySpeech = (): void => {
    dispatch({ type: 'speech.checking' });
    api.setup.verifySpeech().then(
      () => dispatch({ type: 'speech.checked' }),
      (err: unknown) => dispatch({ type: 'speech.failed', message: failureMessage('The key could not be checked.', err) }),
    );
  };
  const testClaude = useCallback((): void => {
    dispatch({ type: 'claude.testing' });
    api.llm
      .test()
      .then(
        (result) => dispatch({ type: 'claude.tested', result }),
        () => dispatch({ type: 'claude.tested', result: null }),
      )
      .then(props.onRefresh);
  }, [api, props.onRefresh]);
  const copySignIn = (): void => {
    void api.setup.copySignInCommand().then(
      () => dispatch({ type: 'claude.copied' }),
      () => undefined,
    );
  };

  const done = stepDone(ui.step, status, ui, checkTurns.length);
  const busy = ui.capture.running !== null || ui.soundCheck.phase === 'starting' || ui.soundCheck.phase === 'running';

  return (
    <section className="page onboarding" aria-labelledby="onboarding-title" data-testid="onboarding" data-step={ui.step}>
      <header className="page-head">
        <h1 id="onboarding-title">Set up Note Taker</h1>
        <button
          type="button"
          className="button onboarding-close"
          title="Close setup. You can come back from Settings at any time."
          onClick={() => {
            endSoundCheck();
            props.onClose();
          }}
        >
          Close setup
        </button>
      </header>

      <nav aria-label="Setup steps">
        <ol className="onboarding-steps">
          {ONBOARDING_STEP_IDS.map((step, i) => {
            const mark = step === 'done' ? 'none' : stepMark(step, status);
            return (
              <li key={step}>
                <button
                  type="button"
                  className="onboarding-step"
                  aria-current={step === ui.step ? 'step' : undefined}
                  data-mark={mark}
                  disabled={busy && step !== ui.step}
                  onClick={() => goto(step)}
                >
                  <span className="onboarding-step-number" aria-hidden="true">
                    {mark === 'ok' ? '✓' : mark === 'problem' ? '!' : i + 1}
                  </span>
                  <span className="onboarding-step-title">{STEP_TITLES[step]}</span>
                  {mark !== 'none' && <span className="visually-hidden">, {MARK_LABEL[mark]}</span>}
                </button>
              </li>
            );
          })}
        </ol>
      </nav>

      <div className="onboarding-body" data-testid={`onboarding-${ui.step}`}>
        {ui.step === 'welcome' && <WelcomeStep />}
        {ui.step === 'language' && <LanguageStep settings={settings} onChange={props.onChangeSettings} />}
        {ui.step === 'permissions' && (
          <PermissionsStep
            status={status}
            capture={ui.capture}
            levels={levels.meetingId === null ? levels.channels : null}
            sessionActive={isSessionActive(session)}
            onTest={testCapture}
            onRecheck={props.onRefresh}
          />
        )}
        {ui.step === 'speech' && (
          <SpeechStep status={status} settings={settings} speech={ui.speech} onChange={props.onChangeSettings} onVerify={verifySpeech} />
        )}
        {ui.step === 'claude' && (
          <ClaudeStep
            view={view}
            settings={settings}
            claude={ui.claude}
            onChange={props.onChangeSettings}
            onTest={testClaude}
            onCopy={copySignIn}
          />
        )}
        {ui.step === 'sound-check' && (
          <SoundCheckStep
            status={status}
            settings={settings}
            soundCheck={ui.soundCheck}
            turns={checkTurns}
            speakers={live.speakers}
            levels={checkMeeting !== null && levels.meetingId === checkMeeting ? levels.channels : null}
            sessionActive={isSessionActive(session)}
            onStart={startSoundCheck}
            onGoto={goto}
          />
        )}
        {ui.step === 'done' && <DoneStep status={status} onGoto={goto} onFinish={props.onFinish} onOpenGlossary={props.onOpenGlossary} />}
      </div>

      {ui.step !== 'done' && (
        <footer className="onboarding-foot">
          {previous && (
            <button type="button" className="button" disabled={busy} onClick={() => goto(previous)}>
              Back
            </button>
          )}
          {next && (
            <button type="button" className={`button ${done ? 'button-primary' : ''}`} data-testid="onboarding-next" disabled={busy} onClick={() => goto(next)}>
              {done ? 'Continue' : 'Skip for now'}
            </button>
          )}
        </footer>
      )}
    </section>
  );
}
