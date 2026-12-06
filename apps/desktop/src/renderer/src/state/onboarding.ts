/**
 * Onboarding as the renderer sees it (M4-A): which step is open, and what each
 * of the step's own actions (capture test, key check, Claude test, sound check)
 * is doing. Pure: what IS ready always comes from the main process's
 * `SetupStatus`; nothing here decides that something works.
 */
import {
  ONBOARDING_PATH,
  type CaptureOutcome,
  type CaptureTestResult,
  type LlmTestResult,
  type OnboardingStepId,
  type PermissionState,
  type SetupItem,
  type SetupItemState,
  type SetupStatus,
  type SoundCheckState,
} from '@shared/index';

export const STEP_TITLES: Record<OnboardingStepId, string> = {
  welcome: 'Welcome',
  speech: 'Speech service',
  permissions: 'Sound',
  done: 'Ready',
  claude: 'Translation and summaries',
};

export type OnboardingUi = {
  step: OnboardingStepId;
  capture: {
    /** Which test is running; a system-audio test tests the microphone too. */
    running: 'microphone' | 'system-audio' | null;
    result: CaptureTestResult | null;
    /** The test command itself was refused (a session is running). */
    error: string | null;
  };
  speech: { checking: boolean; error: string | null };
  claude: { testing: boolean; result: LlmTestResult | null; copied: boolean };
  soundCheck: {
    /** `finished`: the sample has played and the session has ended; its captions stay on screen. */
    phase: 'idle' | 'starting' | 'running' | 'finished';
    check: SoundCheckState | null;
    error: string | null;
  };
};

export type OnboardingAction =
  | { type: 'goto'; step: OnboardingStepId }
  | { type: 'next' }
  | { type: 'back' }
  | { type: 'capture.started'; what: 'microphone' | 'system-audio' }
  | { type: 'capture.finished'; result: CaptureTestResult }
  | { type: 'capture.failed'; message: string }
  | { type: 'speech.checking' }
  | { type: 'speech.checked' }
  | { type: 'speech.failed'; message: string }
  | { type: 'claude.testing' }
  | { type: 'claude.tested'; result: LlmTestResult | null }
  | { type: 'claude.copied' }
  | { type: 'soundCheck.starting' }
  | { type: 'soundCheck.started'; check: SoundCheckState }
  | { type: 'soundCheck.sessionEnded' }
  | { type: 'soundCheck.failed'; message: string }
  | { type: 'soundCheck.reset' };

export function initialOnboarding(step: OnboardingStepId = 'welcome'): OnboardingUi {
  return {
    step,
    capture: { running: null, result: null, error: null },
    speech: { checking: false, error: null },
    claude: { testing: false, result: null, copied: false },
    soundCheck: { phase: 'idle', check: null, error: null },
  };
}

/**
 * The path to a first caption is welcome, speech, sound, ready. "Translation and summaries"
 * (`claude`) is not on it: it is opened from Ready (or later, from Settings) and leads back there.
 */
export function nextStep(step: OnboardingStepId): OnboardingStepId {
  const at = (ONBOARDING_PATH as readonly OnboardingStepId[]).indexOf(step);
  return at === -1 ? 'done' : ONBOARDING_PATH[Math.min(at + 1, ONBOARDING_PATH.length - 1)]!;
}
export function previousStep(step: OnboardingStepId): OnboardingStepId {
  const at = (ONBOARDING_PATH as readonly OnboardingStepId[]).indexOf(step);
  return at === -1 ? 'done' : ONBOARDING_PATH[Math.max(at - 1, 0)]!;
}

export function onboardingReducer(state: OnboardingUi, action: OnboardingAction): OnboardingUi {
  switch (action.type) {
    case 'goto':
      return action.step === state.step ? state : { ...state, step: action.step };
    case 'next':
      return { ...state, step: nextStep(state.step) };
    case 'back':
      return { ...state, step: previousStep(state.step) };
    case 'capture.started':
      return { ...state, capture: { running: action.what, result: state.capture.result, error: null } };
    case 'capture.finished':
      return { ...state, capture: { running: null, result: mergeCapture(state.capture.result, action.result), error: null } };
    case 'capture.failed':
      return { ...state, capture: { ...state.capture, running: null, error: action.message } };
    case 'speech.checking':
      return { ...state, speech: { checking: true, error: null } };
    case 'speech.checked':
      return { ...state, speech: { checking: false, error: null } };
    case 'speech.failed':
      return { ...state, speech: { checking: false, error: action.message } };
    case 'claude.testing':
      return { ...state, claude: { ...state.claude, testing: true, result: null } };
    case 'claude.tested':
      return { ...state, claude: { ...state.claude, testing: false, result: action.result } };
    case 'claude.copied':
      return { ...state, claude: { ...state.claude, copied: true } };
    case 'soundCheck.starting':
      return { ...state, soundCheck: { phase: 'starting', check: null, error: null } };
    case 'soundCheck.started':
      // A start that failed comes back with `error` and no meeting.
      if (action.check.error || action.check.meetingId === null) {
        return { ...state, soundCheck: { phase: 'idle', check: action.check, error: action.check.error?.message ?? 'The sound check could not start.' } };
      }
      return { ...state, soundCheck: { phase: 'running', check: action.check, error: null } };
    case 'soundCheck.sessionEnded':
      return state.soundCheck.phase === 'running' ? { ...state, soundCheck: { ...state.soundCheck, phase: 'finished' } } : state;
    case 'soundCheck.failed':
      return { ...state, soundCheck: { phase: 'idle', check: null, error: action.message } };
    case 'soundCheck.reset':
      return state.soundCheck.phase === 'idle' && !state.soundCheck.error && !state.soundCheck.check ? state : { ...state, soundCheck: { phase: 'idle', check: null, error: null } };
  }
}

/** A microphone-only test must not erase what an earlier test found out about system audio. */
function mergeCapture(previous: CaptureTestResult | null, next: CaptureTestResult): CaptureTestResult {
  return next.systemAudio === null && previous?.systemAudio ? { ...next, systemAudio: previous.systemAudio } : next;
}

/* --------------------------------------------------------- reading status */

export function itemOf(status: SetupStatus, id: SetupItem['id']): SetupItem {
  return status.items.find((item) => item.id === id) ?? { id, label: id, state: 'unverified', text: '', step: 'welcome' };
}

/** Usable as it is: proven, or a labelled stand-in. */
const isFine = (state: SetupItemState): boolean => state === 'ready' || state === 'demo';

/** How a step shows in the step list: done, something is wrong, or still to do. */
export type StepMark = 'ok' | 'problem' | 'todo' | 'none';

export function stepMark(step: OnboardingStepId, status: SetupStatus | null): StepMark {
  if (!status) return 'none';
  const states = visibleItems(status)
    .filter((item) => item.step === step)
    .map((item) => item.state);
  if (states.length === 0) return 'none';
  if (states.includes('problem')) return 'problem';
  return states.every(isFine) ? 'ok' : 'todo';
}

/**
 * Whether the step's own job is done, which decides if its button says "Continue" or
 * "Skip for now". Every step can be left either way.
 */
export function stepDone(step: OnboardingStepId, status: SetupStatus | null, ui: OnboardingUi, captions: number): boolean {
  if (step === 'welcome' || step === 'done') return true;
  // Sound: the test has run to its end with text on screen, or both lines are proven already.
  if (step === 'permissions') return (ui.soundCheck.phase === 'finished' && captions > 0) || stepMark(step, status) === 'ok';
  return stepMark(step, status) === 'ok';
}

/** For the last step: what is proven, what runs on a labelled stand-in, and what is not usable yet. */
export function splitReady(status: SetupStatus): { ready: SetupItem[]; standIns: SetupItem[]; notReady: SetupItem[] } {
  const items = visibleItems(status);
  return {
    ready: items.filter((item) => item.state === 'ready'),
    standIns: items.filter((item) => item.state === 'demo'),
    notReady: items.filter((item) => !isFine(item.state)),
  };
}

/**
 * Four words a user can act on. "Not checked" and "not set up" are one thing to the reader:
 * something is left to do, and the sentence beside the badge says what.
 */
export const ITEM_STATE_LABEL: Record<SetupItemState, string> = {
  ready: 'Ready',
  demo: 'Demo',
  unverified: 'To do',
  'not-set-up': 'To do',
  problem: 'Needs attention',
};

/** What the screens list: everything a user can act on. "Audio capture" shows only when it is broken. */
export function visibleItems(status: SetupStatus): SetupItem[] {
  return status.items.filter((item) => item.id !== 'capture' || item.state === 'problem');
}

/* ------------------------------------------------- capture test wording */

export type CaptureCopy = {
  tone: 'ok' | 'warn' | 'bad';
  text: string;
  /** Offer the button to the System Settings pane. */
  openSettings: boolean;
};

/** What a capture outcome means, in words. `permission` is what the system reports now. */
export function captureCopy(kind: 'microphone' | 'system-audio', outcome: CaptureOutcome, permission: PermissionState, detail?: string): CaptureCopy {
  if (kind === 'microphone') {
    switch (outcome) {
      case 'captured':
        return { tone: 'ok', text: 'Working: Note Taker heard you.', openSettings: false };
      case 'unheard':
        return {
          tone: 'warn',
          text: 'Note Taker did not hear you. The microphone is on, but nothing louder than the room arrived. Check that the right microphone is chosen in System Settings > Sound > Input and that its input level is not too low, then test again and speak in your normal voice.',
          openSettings: false,
        };
      case 'silent':
        return {
          tone: 'warn',
          text: 'The microphone is allowed, but it sends only silence. Check which microphone is chosen, and that it is not muted, in System Settings > Sound > Input.',
          openSettings: false,
        };
      case 'denied':
        return {
          tone: 'bad',
          text: 'Note Taker is not allowed to use the microphone. Open System Settings, go to Privacy & Security > Microphone, turn on Note Taker, then test again.',
          openSettings: true,
        };
      case 'waiting':
        return { tone: 'warn', text: 'Your Mac is still waiting for an answer to its question about the microphone. Answer it, then test again.', openSettings: false };
      default:
        return { tone: 'bad', text: `The microphone test could not run. ${detail ?? ''}`.trim(), openSettings: permission === 'denied' };
    }
  }
  switch (outcome) {
    case 'captured':
      return { tone: 'ok', text: 'Working: the sound played on this Mac arrived.', openSettings: false };
    case 'denied':
      return {
        tone: 'bad',
        text: 'Note Taker is not allowed to record system audio. Open System Settings, go to Privacy & Security > Screen & System Audio Recording, turn on Note Taker under "System Audio Recording Only", then test again.',
        openSettings: true,
      };
    case 'silent':
      return {
        tone: permission === 'denied' ? 'bad' : 'warn',
        text:
          'A sound was played, but it did not arrive. Most likely Note Taker is not allowed to hear this Mac\'s sound yet: open System Settings, go to Privacy & Security > Screen & System Audio Recording and turn on Note Taker under "System Audio Recording Only". If it is already on, check that this Mac\'s sound is not switched off, then test again.',
        openSettings: true,
      };
    case 'waiting':
      return { tone: 'warn', text: 'Your Mac is still waiting for an answer to its question. Answer it, then test again.', openSettings: false };
    default:
      return { tone: 'bad', text: `The system audio test could not run. ${detail ?? ''}`.trim(), openSettings: permission === 'denied' };
  }
}
