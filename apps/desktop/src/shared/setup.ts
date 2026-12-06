/**
 * Setup status, onboarding progress and input levels (M4 workstream A).
 *
 * `SetupStatus` is the one description of "what is ready" that onboarding, the
 * Setup summary in Settings and the error banners all read. It is built in the
 * main process (`src/main/setup/status.ts`); nothing here contains a key, a
 * token or any audio.
 */
import type { MeetingId, SessionError } from './domain';
import type { LlmStatus } from './llm';
import type { SttProviderId } from './settings';

/* ------------------------------------------------------------ onboarding */

/**
 * The screens of guided setup. The first four are the path to a first caption (welcome and
 * languages, the speech service, sound in and out, ready); `claude` comes after it, offered as
 * "translation and summaries", because captions do not need it.
 */
export const ONBOARDING_STEP_IDS = ['welcome', 'speech', 'permissions', 'done', 'claude'] as const;
/** The screens between a new user and a first caption, in order. */
export const ONBOARDING_PATH = ['welcome', 'speech', 'permissions', 'done'] as const satisfies readonly (typeof ONBOARDING_STEP_IDS)[number][];
export type OnboardingStepId = (typeof ONBOARDING_STEP_IDS)[number];
export function isOnboardingStepId(value: unknown): value is OnboardingStepId {
  return typeof value === 'string' && (ONBOARDING_STEP_IDS as readonly string[]).includes(value);
}

/** Kept in `setup-state.json` in the app's data directory. */
export type OnboardingProgress = {
  /** The step to open on next time. */
  step: OnboardingStepId;
  /** When the user reached "Done" and left it; null until then. */
  finishedAt: number | null;
  /** When the user closed onboarding without finishing; it is not shown by itself again. */
  closedAt: number | null;
};

export type OnboardingProgressPatch = {
  step?: OnboardingStepId;
  /** true: the user finished onboarding. */
  finished?: boolean;
  /** true: the user closed it without finishing. */
  closed?: boolean;
  /** true: "Set up again": back to the first step, as if never shown. */
  restart?: boolean;
};

/* ----------------------------------------------------------------- status */

/**
 * What the operating system says about a permission.
 * `unknown`: the system offers no way to read it. `not-needed`: this system has no such permission.
 */
export type PermissionState = 'granted' | 'denied' | 'undetermined' | 'unknown' | 'not-needed';
export const PERMISSION_STATES = ['granted', 'denied', 'undetermined', 'unknown', 'not-needed'] as const satisfies readonly PermissionState[];

export type SetupItemId = 'capture' | 'microphone' | 'system-audio' | 'speech' | 'claude';
export const SETUP_ITEM_IDS = ['capture', 'microphone', 'system-audio', 'speech', 'claude'] as const satisfies readonly SetupItemId[];

/**
 * `ready`: known to work. `unverified`: nothing is known to be wrong, but it has not been
 * proven to work either. `demo`: usable, but a stand-in (mock captions, the fake Claude).
 * `not-set-up`: the user has not done this yet. `problem`: tried and refused, or broken.
 */
export type SetupItemState = 'ready' | 'unverified' | 'demo' | 'not-set-up' | 'problem';

export type SetupItem = {
  id: SetupItemId;
  label: string;
  state: SetupItemState;
  /** One plain sentence: what is known, and what to do when something is missing. */
  text: string;
  /** The onboarding step where this is set up or fixed. */
  step: OnboardingStepId;
};

/** The outcome of checking a speech service's key with a real connection. Never contains the key. */
export type SpeechVerification =
  | { provider: SttProviderId; ok: true; at: number }
  | {
      provider: SttProviderId;
      ok: false;
      /** `auth`: the service refused the key. `network`: the service could not be reached. */
      code: 'auth' | 'network' | 'failed';
      message: string;
      at: number;
    };

export type SetupStatus = {
  checkedAt: number;
  capture: {
    /** The native capture helper is part of this build. */
    helperPresent: boolean;
    /** Development runs only: audio comes from a recording, so no helper and no permission is involved. */
    recording: boolean;
  };
  microphone: PermissionState;
  systemAudio: {
    /** What the system reports. On macOS this comes from a private query and is a hint, not proof. */
    permission: PermissionState;
    /** The last time sound played on this computer was actually captured; null if never. This is the proof. */
    heardAt: number | null;
  };
  speech: {
    provider: SttProviderId;
    label: string;
    needsKey: boolean;
    keyStored: boolean;
    /** The last check of the stored key, if one was made since the key was saved. */
    verification: SpeechVerification | null;
  };
  claude: {
    status: LlmStatus;
    /** The last time a request through the selected connection worked; null if never. */
    lastOkAt: number | null;
    /** Development runs only: a deterministic stand-in answers instead of Claude. */
    fake: boolean;
  };
  /** One line per item, in the order they are set up. */
  items: SetupItem[];
  /** A session can be started and should produce captions (possibly mock ones). */
  canStart: boolean;
  /** Every item is `ready`. */
  complete: boolean;
};

/** What `setup.getStatus` returns, and what `setup.changed` carries. */
export type SetupView = {
  status: SetupStatus;
  onboarding: OnboardingProgress;
  /** Onboarding should open by itself in a window that just started. */
  autoShow: boolean;
  /** The one-time sign-in command for the subscription connection, ready to paste into a terminal. */
  claudeSignInCommand: string;
};

/** The onboarding step that deals with a failed Start, or null when setup cannot fix it. */
export function setupStepForError(code: SessionError['code'], status: SetupStatus | null): OnboardingStepId | null {
  switch (code) {
    case 'mic-permission':
    case 'system-audio-permission':
      return 'permissions';
    case 'stt-auth':
      return 'speech';
    case 'audio-failed':
      // Only when setup knows why: the capture helper is missing, or a permission is refused.
      if (!status) return null;
      if (!status.capture.helperPresent && !status.capture.recording) return 'permissions';
      if (status.microphone === 'denied' || status.systemAudio.permission === 'denied') return 'permissions';
      return null;
    default:
      return null;
  }
}

/* ------------------------------------------------------- capture test */

/**
 * `captured`: samples that are not silence arrived (with `speak`: a voice clearly above the room's
 * noise was heard). `unheard`: sound arrives, but nothing rose above the room's noise while the
 * user was asked to speak. `silent`: capture ran but every sample was zero. `denied`: the system
 * refused. `waiting`: the system prompt was not answered in time. `failed`: capture could not run
 * for another reason.
 */
export type CaptureOutcome = 'captured' | 'unheard' | 'silent' | 'denied' | 'waiting' | 'failed';

export type CaptureTestRequest = {
  /** Also test system audio by playing a short tone through the speakers. */
  systemAudio: boolean;
  /**
   * The user was asked to say a few words: the microphone passes only when its level rises clearly
   * above the room's noise within a few seconds. Without it, any sound that is not silence passes.
   */
  speak?: boolean;
};

export type CaptureTestResult = {
  microphone: { outcome: CaptureOutcome; /** Loudest sample, 0 to 1. */ peak: number };
  /** null when system audio was not tested. */
  systemAudio: { outcome: CaptureOutcome; peak: number } | null;
  /** Set when capture ended in an error. */
  error: SessionError | null;
  view: SetupView;
};

/* --------------------------------------------------------- sound check */

export type SoundCheckAction = 'start' | 'stop';
export const SOUND_CHECK_ACTIONS = ['start', 'stop'] as const satisfies readonly SoundCheckAction[];

export type SoundCheckState = {
  /** The sample is playing or its last captions are still arriving. */
  running: boolean;
  /** The throwaway meeting the captions belong to; null when none exists. It is deleted on `stop`. */
  meetingId: MeetingId | null;
  /** What is played: a spoken English sentence, or a tone when this system has no speech voice. */
  sample: 'speech' | 'tone' | null;
  /** The sentence that is spoken, so the reader can compare it with the captions. */
  sampleText: string | null;
  /** Length of the sample in milliseconds. */
  durationMs: number;
  /** The start failed (same codes as a failed session). */
  error: SessionError | null;
};

/* ---------------------------------------------------------- input levels */

export type ChannelLevel = {
  /** 0 = microphone, 1 = system audio. */
  channel: number;
  /** Loudest sample since the previous event, 0 (silence) to 1 (full scale). */
  peak: number;
  /** Every sample since the session started was exactly zero. */
  flat: boolean;
};

/**
 * Why no captions may be coming:
 * `system-audio-zeros`: the system-audio channel has delivered only zeros since Start (nothing is
 * playing, or the permission is missing: the two look the same). `mic-zeros`: the same for the
 * microphone. `no-sound`: samples arrive, but nothing loud enough to be speech yet.
 */
export type AudioHintCode = 'system-audio-zeros' | 'mic-zeros' | 'no-sound';
export const AUDIO_HINT_CODES = ['system-audio-zeros', 'mic-zeros', 'no-sound'] as const satisfies readonly AudioHintCode[];
export type AudioHint = { code: AudioHintCode; meetingId: MeetingId | null };

/** `audio.getState`: for a window that opens mid-session. */
export type AudioState = {
  /** null when no session is capturing. */
  levels: ChannelLevel[] | null;
  hint: AudioHint | null;
};

/** App-level events of this workstream, on the ui channel. */
export type SetupUiEvent =
  /** A few times per second while a session captures audio. Levels only, never audio. */
  | { type: 'audio.levels'; meetingId: MeetingId | null; channels: ChannelLevel[] }
  /** A hint appeared, changed or (null) went away. */
  | { type: 'audio.hint'; hint: AudioHint | null }
  /** The setup status or the onboarding progress changed. */
  | { type: 'setup.changed'; view: SetupView };
