import type { SessionError } from '@shared/index';

export type ErrorAction = 'retry' | 'open-settings' | 'open-microphone-privacy' | 'open-system-audio-privacy';

export type ErrorCopy = {
  title: string;
  /** What happened and what to do about it, in plain words. */
  body: string;
  /** Numbered steps, when fixing it happens outside the app. */
  steps?: string[];
  actions: ErrorAction[];
  /** One short sentence for places with little room (the compact overlay). */
  brief: string;
  /** Where the full window should open to fix it: Settings for a key problem, otherwise the live view with the full explanation. */
  fixIn: 'live' | 'settings';
};

/**
 * One entry per `SessionError` code. The `Record` type makes a new code in the
 * contract a compile error here until it has an explanation.
 */
export const ERROR_COPY: Record<SessionError['code'], ErrorCopy> = {
  'pipeline-unavailable': {
    brief: 'Live captions are not available in this build.',
    fixIn: 'live',
    title: 'Live captions are not available in this build yet',
    body: 'The part of the app that listens to a meeting is still being built, so Start cannot capture audio. To see captions now, play a sample from the Developer menu (Developer > Replay).',
    actions: [],
  },
  'mic-permission': {
    brief: 'Note Taker is not allowed to use the microphone.',
    fixIn: 'live',
    title: 'Note Taker is not allowed to use the microphone',
    body: 'Captions need the microphone. Allow it in System Settings, then press Start again.',
    steps: ['Open System Settings (the button here goes straight to the right page).', 'Go to Privacy & Security > Microphone.', 'Turn on Note Taker.'],
    actions: ['open-microphone-privacy', 'retry'],
  },
  'system-audio-permission': {
    brief: 'Note Taker is not allowed to capture system audio.',
    fixIn: 'live',
    title: 'Note Taker is not allowed to capture system audio',
    body: 'To caption the other people in an online meeting, the app needs to hear the sound your Mac plays. Allow it in System Settings, then press Start again. To caption only the room, choose "In room" instead.',
    steps: [
      'Open System Settings (the button here goes straight to the right page).',
      'Go to Privacy & Security > Screen & System Audio Recording.',
      'Under "System Audio Recording Only", turn on Note Taker.',
    ],
    actions: ['open-system-audio-privacy', 'retry'],
  },
  'audio-failed': {
    brief: 'Audio capture stopped.',
    fixIn: 'live',
    title: 'Audio capture stopped',
    body: 'The app could no longer read audio from the microphone or the system. Check that your input device is connected and selected in System Settings > Sound, then start again. What was captioned so far is saved.',
    actions: ['retry'],
  },
  'stt-auth': {
    brief: 'The speech service key is missing or was not accepted. Add a valid key in Settings.',
    fixIn: 'settings',
    title: 'The speech service did not accept the API key',
    body: 'The key for the speech-to-text service is missing, mistyped or expired. Open Settings, paste a valid key under API keys, then press Start again.',
    actions: ['open-settings', 'retry'],
  },
  'stt-failed': {
    brief: 'The connection to the speech service was lost.',
    fixIn: 'live',
    title: 'The connection to the speech service was lost',
    body: 'Captions stopped because the speech-to-text service could not be reached. Check your internet connection, then start again. What was captioned so far is saved.',
    actions: ['retry'],
  },
  'replay-failed': {
    brief: 'The replay log could not be played.',
    fixIn: 'live',
    title: 'The replay log could not be played',
    body: 'The file is not a valid replay log, or it could not be read. Pick another log from Developer > Replay.',
    actions: [],
  },
  internal: {
    brief: 'Something went wrong and the session stopped.',
    fixIn: 'live',
    title: 'Something went wrong',
    body: 'The session stopped because of an unexpected error. What was captioned so far is saved. Try starting again; if it keeps happening, the detail below helps to report it.',
    actions: ['retry'],
  },
};

/**
 * M4-D-06. `stt-auth` covers two different situations: no key was ever saved, and a saved key was
 * refused. Someone who never entered a key must not be told that it "was not accepted".
 */
export function isMissingKey(error: SessionError): boolean {
  return error.code === 'stt-auth' && /^No API key is stored/i.test(error.message);
}

export const MISSING_KEY_COPY: ErrorCopy = {
  brief: 'Captions need a speech service, and none is set up yet. Open Settings to add one.',
  fixIn: 'settings',
  title: 'Captions need a speech service',
  body: 'A speech service turns the sound of the meeting into captions, and no key for one is saved yet. Open setup to add a key, or to try the demo without an account. Then press Start again.',
  actions: ['open-settings', 'retry'],
};

export function errorCopy(error: SessionError): ErrorCopy {
  if (isMissingKey(error)) return MISSING_KEY_COPY;
  return ERROR_COPY[error.code] ?? ERROR_COPY.internal;
}
