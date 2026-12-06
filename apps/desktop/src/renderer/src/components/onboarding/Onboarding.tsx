/**
 * Guided setup (M4-A, PRD 6.1). A page of the full window, like Settings: the
 * top bar and the Start button stay where they are, so setup never stands
 * between the user and the app. Every step can be skipped, and every step shows
 * what the main process actually found (`SetupView`), never an assumption.
 */
import { useCallback, useEffect, useReducer, useRef } from 'react';
import {
  ONBOARDING_PATH,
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
import { initialOnboarding, nextStep, onboardingReducer, previousStep, stepDone, stepMark, STEP_TITLES, type StepMark } from '../../state/onboarding';
import { visibleTurns, type TranscriptState } from '../../state/transcript';
import type { AudioLevels } from '../../state/useSetup';
import { ClaudeStep, DoneStep, SoundStep, SpeechStep, WelcomeStep, type SoundPhase } from './steps';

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
    if (ui.step === 'permissions' && step !== 'permissions') {
      endSoundCheck();
      dispatch({ type: 'soundCheck.reset' });
    }
    dispatch({ type: 'goto', step });
  };
  const onPath = (ONBOARDING_PATH as readonly OnboardingStepId[]).includes(ui.step);
  const next = onPath && nextStep(ui.step) !== ui.step ? nextStep(ui.step) : null;
  const previous = previousStep(ui.step) !== ui.step ? previousStep(ui.step) : null;

  const startSoundCheck = (): void => {
    dispatch({ type: 'soundCheck.starting' });
    api.setup.soundCheck('start').then(
      (check) => dispatch({ type: 'soundCheck.started', check }),
      (err: unknown) => dispatch({ type: 'soundCheck.failed', message: failureMessage('The sound check could not start.', err) }),
    );
  };
  /**
   * "Test sound": one press, two parts. First the microphone, with the user asked to say a few
   * words (it passes only on a voice above the room's noise). Then the played sentence, which
   * proves the sound of this Mac and, with a speech service, the captions. A microphone that is
   * refused or cannot run stops the test there; a quiet one does not.
   */
  const testSound = (): void => {
    endSoundCheck();
    dispatch({ type: 'soundCheck.reset' });
    dispatch({ type: 'capture.started', what: 'microphone' });
    api.setup.testCapture({ systemAudio: false, speak: true }).then(
      (result) => {
        dispatch({ type: 'capture.finished', result });
        const outcome = result.microphone.outcome;
        if (outcome === 'denied' || outcome === 'failed' || outcome === 'waiting') return;
        startSoundCheck();
      },
      (err: unknown) => dispatch({ type: 'capture.failed', message: failureMessage('The test could not run.', err) }),
    );
  };
  const soundPhase: SoundPhase =
    ui.capture.running !== null ? 'speak' : ui.soundCheck.phase === 'starting' ? 'starting' : ui.soundCheck.phase === 'running' ? 'playing' : ui.soundCheck.phase === 'finished' ? 'finished' : 'idle';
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
          {ONBOARDING_PATH.map((step, i) => {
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
          {/* Not on the path to a first caption: offered from Ready, and reachable here at any time. */}
          <li>
            <button
              type="button"
              className="onboarding-step onboarding-step-extra"
              aria-current={ui.step === 'claude' ? 'step' : undefined}
              data-mark={stepMark('claude', status)}
              disabled={busy && ui.step !== 'claude'}
              onClick={() => goto('claude')}
            >
              <span className="onboarding-step-number" aria-hidden="true">
                {stepMark('claude', status) === 'ok' ? '✓' : '+'}
              </span>
              <span className="onboarding-step-title">{STEP_TITLES.claude}</span>
              <span className="visually-hidden">, optional{stepMark('claude', status) === 'ok' ? ', done' : ''}</span>
            </button>
          </li>
        </ol>
      </nav>

      <div className="onboarding-body" data-testid={`onboarding-${ui.step}`}>
        {ui.step === 'welcome' && <WelcomeStep settings={settings} onChange={props.onChangeSettings} />}
        {ui.step === 'speech' && (
          <SpeechStep status={status} settings={settings} speech={ui.speech} onChange={props.onChangeSettings} onVerify={verifySpeech} />
        )}
        {ui.step === 'permissions' && (
          <SoundStep
            status={status}
            settings={settings}
            phase={soundPhase}
            capture={ui.capture}
            soundCheck={ui.soundCheck}
            turns={checkTurns}
            speakers={live.speakers}
            // The microphone part has no meeting; the played sentence belongs to the check's own.
            levels={soundPhase === 'speak' ? (levels.meetingId === null ? levels.channels : null) : checkMeeting !== null && levels.meetingId === checkMeeting ? levels.channels : null}
            sessionActive={isSessionActive(session) && session.meetingId !== checkMeeting}
            onTest={testSound}
            onRecheck={props.onRefresh}
            onGoto={goto}
          />
        )}
        {ui.step === 'done' && <DoneStep status={status} onGoto={goto} onFinish={props.onFinish} onOpenGlossary={props.onOpenGlossary} />}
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
      </div>

      {ui.step !== 'done' && (
        <footer className="onboarding-foot">
          {previous && (
            <button type="button" className="button" data-testid="onboarding-back" disabled={busy} onClick={() => goto(previous)}>
              {ui.step === 'claude' ? 'Back to Ready' : 'Back'}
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
