/**
 * Plain messages for commands the main process rejected. The user never sees
 * transport text ("Error invoking remote method 'nt:cmd:…'") or a developer's
 * validation message: each failure is the action that failed, in words, plus
 * a reason when it is one the user can act on.
 */
const TRANSPORT_PREFIX = /^(?:Error:\s*)?Error invoking remote method '[^']*':\s*/;
const ERROR_NAME_PREFIX = /^(?:(?:[A-Za-z]*Error|InvalidRequest):\s*)+/;

/** The handler's own message, without what Electron and `String(error)` put in front of it. */
export function stripTransport(text: string): string {
  return text.replace(TRANSPORT_PREFIX, '').replace(ERROR_NAME_PREFIX, '').trim();
}

const KNOWN_REASONS: readonly [RegExp, string][] = [
  [/stop the session before deleting/i, 'Stop the session first, then delete the meeting.'],
  [/already running/i, 'A session is already running. Stop it first.'],
  [/unknown meeting/i, 'That meeting no longer exists.'],
  [/unknown speaker/i, 'That speaker is no longer part of this meeting.'],
  [/unknown sentence/i, 'This sentence is not saved, so it cannot be explained.'],
  [/nothing has been captioned/i, 'Nothing has been captioned in this meeting yet.'],
  [/unknown turn/i, 'This part of the meeting is not saved, so it cannot be translated.'],
  [/already being translated/i, 'This meeting is already being translated.'],
  [/secure storage is not available/i, 'This system offers no secure storage, so keys cannot be saved.'],
  [/invalid (request|value|provider key)|must be a non-empty/i, 'The app did not accept that value.'],
];

/** A reason worth showing, or null when the raw message would mean nothing to a user. */
export function plainReason(err: unknown): string | null {
  const raw = stripTransport(err instanceof Error ? err.message : String(err));
  // Hotkey validation already speaks to the user ("Shortcut ⌃⌥S is already used for …").
  if (/^Shortcut /.test(raw)) return raw;
  /* ---- M4 glossary and "this is me": these messages are written for the user (glossaryService, setSelfSpeaker). ---- */
  if (/^(The glossary is full|A meeting can have at most|A glossary term cannot be empty|This glossary entry no longer exists|In an online meeting)/.test(raw)) return raw;
  if (/ is already in the glossary\.$/.test(raw)) return raw;
  /* ---- end M4 glossary ---- */
  return KNOWN_REASONS.find(([pattern]) => pattern.test(raw))?.[1] ?? null;
}

/**
 * `what` is a full sentence naming the action ("Could not delete the meeting.").
 * The raw error goes to the console for whoever is debugging.
 */
export function failureMessage(what: string, err: unknown): string {
  console.warn(what, err);
  return `${what} ${plainReason(err) ?? 'Please try again.'}`;
}
