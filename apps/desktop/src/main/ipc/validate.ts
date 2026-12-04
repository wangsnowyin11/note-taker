/**
 * Runtime validation of command arguments. The renderer is sandboxed and
 * typed, but IPC input is still checked at the boundary: a handler never sees
 * a value of the wrong shape.
 */
import {
  OVERLAY_CARD_MAX_HEIGHT,
  type CatchUpRequest,
  MAIN_WINDOW_VIEWS,
  PRIVACY_PANE_IDS,
  type MainWindowView,
  SET_DISPLAY_LANG_MAX_TURNS,
  TRANSLATION_REASONS,
  type CommandName,
  type CommandReq,
  type PrivacyPaneId,
  type RenameMeetingRequest,
  type RenameSpeakerRequest,
  type SetTurnDisplayLangRequest,
  type StartSessionRequest,
  type TranslateAllRequest,
  type TranslateTurnRequest,
  type TranslationReason,
} from '@shared/commands';
import { SEARCH_QUERY_MAX, type AddBookmarkRequest, type ExportNotesRequest, type GenerateNotesRequest, type SearchRequest } from '@shared/afterMeeting';
import { ASK_QUESTION_MAX, EXPLAIN_SELECTION_MAX, type AskRequest, type ExplainRequest } from '@shared/assistant'; // M3 assistant
import { CATCH_UP_MINUTES_RANGE, MEETING_TITLE_MAX, SCENARIOS, type Scenario } from '@shared/domain';
import { isLangCode } from '@shared/lang';
import type { SettingsPatch } from '@shared/settings';
import { isOnboardingStepId, SOUND_CHECK_ACTIONS, type CaptureTestRequest, type OnboardingProgressPatch, type SoundCheckAction } from '@shared/setup'; // M4-A
import {
  GLOSSARY_IMPORT_MODES,
  GLOSSARY_TEXT_MAX,
  type AddGlossaryRequest,
  type GetGlossaryRequest,
  type ImportGlossaryRequest,
  type SetSelfSpeakerRequest,
  type UpdateGlossaryRequest,
} from '@shared/glossary'; // M4

class InvalidRequest extends Error {
  constructor(message: string) {
    super(`Invalid request: ${message}`);
    this.name = 'InvalidRequest';
  }
}

function fail(message: string): never {
  throw new InvalidRequest(message);
}

function asObject(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(`${what} must be an object`);
  return value as Record<string, unknown>;
}

function asId(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 200) fail(`${what} must be a non-empty string`);
  return value;
}

function none(value: unknown): void {
  if (value !== undefined && value !== null) fail('this command takes no argument');
}

function startSession(value: unknown): StartSessionRequest {
  if (value === undefined || value === null) return {};
  const obj = asObject(value, 'request');
  const req: StartSessionRequest = {};
  if (obj.title !== undefined) {
    if (typeof obj.title !== 'string' || obj.title.length > 300) fail('title must be a string');
    req.title = obj.title;
  }
  if (obj.scenario !== undefined) {
    if (!SCENARIOS.includes(obj.scenario as Scenario)) fail('unknown scenario');
    req.scenario = obj.scenario as Scenario;
  }
  if (obj.sourceLang !== undefined) {
    if (obj.sourceLang !== 'auto' && !isLangCode(obj.sourceLang)) fail('sourceLang must be a language code or "auto"');
    req.sourceLang = obj.sourceLang as string;
  }
  if (obj.keyterms !== undefined) {
    const terms = obj.keyterms;
    if (!Array.isArray(terms) || terms.length > 500 || terms.some((t) => typeof t !== 'string' || t.length > 200)) {
      fail('keyterms must be a list of strings');
    }
    req.keyterms = terms as string[];
  }
  return req;
}

function renameSpeaker(value: unknown): RenameSpeakerRequest {
  const obj = asObject(value, 'request');
  const displayName = obj.displayName;
  if (displayName !== null && (typeof displayName !== 'string' || displayName.length > 100)) {
    fail('displayName must be a string or null');
  }
  return {
    meetingId: asId(obj.meetingId, 'meetingId'),
    speakerKey: asId(obj.speakerKey, 'speakerKey'),
    displayName,
  };
}

function settingsPatch(value: unknown): SettingsPatch {
  // Shape only; SettingsStore.apply validates each field's value.
  const obj = asObject(value, 'patch');
  if (obj.providerKeys !== undefined) asObject(obj.providerKeys, 'providerKeys');
  return obj as SettingsPatch;
}

function renameMeeting(value: unknown): RenameMeetingRequest {
  const obj = asObject(value, 'request');
  if (typeof obj.title !== 'string') fail('title must be a string');
  const title = obj.title.trim();
  // Counted like the Start field's `maxLength` (UTF-16 units), after trimming.
  if (title.length > MEETING_TITLE_MAX) fail(`title must be at most ${MEETING_TITLE_MAX} characters`);
  if (/[\u0000-\u001f\u007f]/.test(title)) fail('title must be a single line of text');
  return { meetingId: asId(obj.meetingId, 'meetingId'), title };
}

function privacyPane(value: unknown): PrivacyPaneId {
  if (!(PRIVACY_PANE_IDS as readonly unknown[]).includes(value)) fail('unknown privacy pane');
  return value as PrivacyPaneId;
}

function asLang(value: unknown, what: string): string {
  if (!isLangCode(value)) fail(`${what} must be a language code`);
  return value;
}

function translateTurn(value: unknown): TranslateTurnRequest {
  const obj = asObject(value, 'request');
  const req: TranslateTurnRequest = {
    meetingId: asId(obj.meetingId, 'meetingId'),
    turnId: asId(obj.turnId, 'turnId'),
    targetLang: asLang(obj.targetLang, 'targetLang'),
  };
  if (obj.reason !== undefined) {
    if (!(TRANSLATION_REASONS as readonly unknown[]).includes(obj.reason)) fail('unknown reason');
    req.reason = obj.reason as TranslationReason;
  }
  return req;
}

function setTurnDisplayLang(value: unknown): SetTurnDisplayLangRequest {
  const obj = asObject(value, 'request');
  const ids = obj.turnIds;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > SET_DISPLAY_LANG_MAX_TURNS) fail('turnIds must be a non-empty list');
  if (obj.displayLang !== 'source' && obj.displayLang !== 'preferred') fail('displayLang must be "source" or "preferred"');
  const req: SetTurnDisplayLangRequest = {
    meetingId: asId(obj.meetingId, 'meetingId'),
    turnIds: ids.map((id) => asId(id, 'turn id')),
    displayLang: obj.displayLang,
  };
  if (obj.displayLang === 'preferred') req.targetLang = asLang(obj.targetLang, 'targetLang');
  else if (obj.targetLang !== undefined) req.targetLang = asLang(obj.targetLang, 'targetLang');
  return req;
}

function translateAll(value: unknown): TranslateAllRequest {
  const obj = asObject(value, 'request');
  return { meetingId: asId(obj.meetingId, 'meetingId'), targetLang: asLang(obj.targetLang, 'targetLang') };
}
/* ---- M2 workstream G ---- */
function flag(value: unknown): boolean {
  if (typeof value !== 'boolean') fail('expected true or false');
  return value;
}
/* ---- end workstream G ---- */

/* ---- M3 assistant (Explain and Ask) ---- */
function explainRequest(value: unknown): ExplainRequest {
  const obj = asObject(value, 'request');
  const req: ExplainRequest = {
    requestId: asId(obj.requestId, 'requestId'),
    meetingId: asId(obj.meetingId, 'meetingId'),
    utteranceId: asId(obj.utteranceId, 'utteranceId'),
    targetLang: asLang(obj.targetLang, 'targetLang'),
  };
  if (obj.selection !== undefined && obj.selection !== null) {
    if (typeof obj.selection !== 'string' || obj.selection.length > EXPLAIN_SELECTION_MAX) fail(`selection must be text of at most ${EXPLAIN_SELECTION_MAX} characters`);
    const selection = obj.selection.replace(/\s+/g, ' ').trim();
    if (selection !== '') req.selection = selection;
  }
  return req;
}

function askRequest(value: unknown): AskRequest {
  const obj = asObject(value, 'request');
  if (typeof obj.question !== 'string') fail('question must be text');
  const question = obj.question.replace(/\s+/g, ' ').trim();
  if (question === '' || question.length > ASK_QUESTION_MAX) fail(`question must be 1 to ${ASK_QUESTION_MAX} characters`);
  return { requestId: asId(obj.requestId, 'requestId'), meetingId: asId(obj.meetingId, 'meetingId'), question, targetLang: asLang(obj.targetLang, 'targetLang') };
}
/* ---- end M3 assistant ---- */
/* ---- M3-H ---- */
function catchUp(value: unknown): CatchUpRequest {
  const obj = asObject(value, 'request');
  const req: CatchUpRequest = { meetingId: asId(obj.meetingId, 'meetingId') };
  if (obj.minutes !== undefined) {
    const { min, max } = CATCH_UP_MINUTES_RANGE;
    if (typeof obj.minutes !== 'number' || !Number.isInteger(obj.minutes) || obj.minutes < min || obj.minutes > max) {
      fail(`minutes must be a whole number from ${min} to ${max}`);
    }
    req.minutes = obj.minutes;
  }
  return req;
}
function cardHeight(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > OVERLAY_CARD_MAX_HEIGHT) {
    fail(`height must be a number from 0 to ${OVERLAY_CARD_MAX_HEIGHT}`);
  }
  return Math.round(value);
}
/* ---- end M3-H ---- */
/* ---- M3 "After the meeting" ---- */
function optionalLabel(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length > 400) fail('label must be a short text');
  return value;
}
function addBookmarkReq(value: unknown): AddBookmarkRequest {
  if (value === undefined || value === null) return {};
  const obj = asObject(value, 'request');
  const req: AddBookmarkRequest = {};
  if (obj.meetingId !== undefined) req.meetingId = asId(obj.meetingId, 'meetingId');
  if (obj.atMs !== undefined) {
    if (typeof obj.atMs !== 'number' || !Number.isFinite(obj.atMs) || obj.atMs < 0) fail('atMs must be a position in the meeting');
    req.atMs = obj.atMs;
  }
  const label = optionalLabel(obj.label);
  if (label !== undefined) req.label = label;
  return req;
}
function bookmarkId(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) fail('id must be a bookmark id');
  return value;
}
function notesTarget(value: unknown): GenerateNotesRequest {
  const obj = asObject(value, 'request');
  if (!isLangCode(obj.lang)) fail('lang must be a language code');
  return { meetingId: asId(obj.meetingId, 'meetingId'), lang: obj.lang as string };
}
function exportReq(value: unknown): ExportNotesRequest {
  const obj = asObject(value, 'request');
  if (obj.lang !== null && !isLangCode(obj.lang)) fail('lang must be a language code or null');
  if (typeof obj.includeTranscript !== 'boolean') fail('includeTranscript must be true or false');
  if (obj.lang === null && !obj.includeTranscript) fail('nothing to export');
  return { meetingId: asId(obj.meetingId, 'meetingId'), lang: obj.lang as string | null, includeTranscript: obj.includeTranscript };
}
function searchReq(value: unknown): SearchRequest {
  const obj = asObject(value, 'request');
  if (typeof obj.query !== 'string' || obj.query.length > SEARCH_QUERY_MAX) fail(`query must be a text of at most ${SEARCH_QUERY_MAX} characters`);
  return { query: obj.query.trim() };
}
/* ---- end "After the meeting" ---- */

/* ---- M4-A ---- */
function onboardingProgress(value: unknown): OnboardingProgressPatch {
  const obj = asObject(value, 'request');
  const patch: OnboardingProgressPatch = {};
  if (obj.step !== undefined) {
    if (!isOnboardingStepId(obj.step)) fail('unknown onboarding step');
    patch.step = obj.step;
  }
  for (const key of ['finished', 'closed', 'restart'] as const) {
    if (obj[key] === undefined) continue;
    if (typeof obj[key] !== 'boolean') fail(`${key} must be true or false`);
    if (obj[key]) patch[key] = true;
  }
  return patch;
}
function captureTest(value: unknown): CaptureTestRequest {
  const obj = asObject(value, 'request');
  if (typeof obj.systemAudio !== 'boolean') fail('systemAudio must be true or false');
  if (obj.speak !== undefined && typeof obj.speak !== 'boolean') fail('speak must be true or false');
  return { systemAudio: obj.systemAudio, ...(obj.speak ? { speak: true } : {}) };
}
function soundCheckAction(value: unknown): SoundCheckAction {
  if (!(SOUND_CHECK_ACTIONS as readonly unknown[]).includes(value)) fail('unknown sound-check action');
  return value as SoundCheckAction;
}
/* ---- end M4-A ---- */
/* ---- M4 glossary and "this is me" ---- */
// Lengths are generous here; the glossary service trims and cuts to its own limits.
function glossaryText(value: unknown, what: string, max = 1000): string {
  if (typeof value !== 'string' || value.length > max) fail(`${what} must be a text of at most ${max} characters`);
  return value;
}
function getGlossary(value: unknown): GetGlossaryRequest | undefined {
  if (value === undefined || value === null) return undefined;
  const obj = asObject(value, 'request');
  return obj.meetingId === undefined || obj.meetingId === null ? {} : { meetingId: asId(obj.meetingId, 'meetingId') };
}
function addGlossary(value: unknown): AddGlossaryRequest {
  const obj = asObject(value, 'request');
  const req: AddGlossaryRequest = { term: glossaryText(obj.term, 'term') };
  if (obj.note !== undefined) req.note = glossaryText(obj.note, 'note');
  if (obj.meetingId !== undefined && obj.meetingId !== null) req.meetingId = asId(obj.meetingId, 'meetingId');
  if (obj.replaceSpelling !== undefined) {
    if (typeof obj.replaceSpelling !== 'boolean') fail('replaceSpelling must be true or false');
    if (obj.replaceSpelling) req.replaceSpelling = true;
  }
  return req;
}
function updateGlossary(value: unknown): UpdateGlossaryRequest {
  const obj = asObject(value, 'request');
  return { id: asId(obj.id, 'id'), term: glossaryText(obj.term, 'term'), note: glossaryText(obj.note, 'note') };
}
function importGlossary(value: unknown): ImportGlossaryRequest {
  const obj = asObject(value, 'request');
  if (!GLOSSARY_IMPORT_MODES.includes(obj.mode as ImportGlossaryRequest['mode'])) fail('mode must be "add" or "replace"');
  return { text: glossaryText(obj.text, 'text', GLOSSARY_TEXT_MAX), mode: obj.mode as ImportGlossaryRequest['mode'] };
}
function setSelfSpeaker(value: unknown): SetSelfSpeakerRequest {
  const obj = asObject(value, 'request');
  if (typeof obj.isSelf !== 'boolean') fail('isSelf must be true or false');
  return { meetingId: asId(obj.meetingId, 'meetingId'), speakerKey: asId(obj.speakerKey, 'speakerKey'), isSelf: obj.isSelf };
}
/* ---- end M4 glossary ---- */

export const validators: { [K in CommandName]: (raw: unknown) => CommandReq<K> } = {
  'session.start': startSession,
  'session.stop': none,
  'session.getState': none,
  'speaker.rename': renameSpeaker,
  'meetings.list': none,
  'meetings.get': (raw) => asId(raw, 'meeting id'),
  'meetings.delete': (raw) => asId(raw, 'meeting id'),
  'settings.get': none,
  'settings.set': settingsPatch,
  'system.openPrivacySettings': privacyPane,
  'meetings.rename': renameMeeting,
  'translation.request': translateTurn,
  'turn.setDisplayLang': setTurnDisplayLang,
  'translation.translateAll': translateAll,
  'translation.cancelAll': (raw) => asId(raw, 'meeting id'),
  'llm.getStatus': none,
  'llm.test': none,
  /* ---- M3 assistant ---- */
  'assistant.explain': explainRequest,
  'assistant.ask': askRequest,
  'assistant.cancel': (raw) => asId(raw, 'request id'),
  'assistant.askHistory': (raw) => asId(raw, 'meeting id'),
  /* ---- end M3 assistant ---- */
  /* ---- M2 workstream G ---- */
  'overlay.getState': none,
  'overlay.setVisible': flag,
  'overlay.expand': none,
  'overlay.setInteractive': flag,
  'hotkeys.getStatus': none,
  'hotkeys.setSuspended': flag,
  'window.showMain': (raw) => {
    if (!(MAIN_WINDOW_VIEWS as readonly unknown[]).includes(raw)) fail('unknown view');
    return raw as MainWindowView;
  },
  /* ---- end workstream G ---- */
  /* ---- M3-H ---- */
  'keypoints.open': (raw) => asId(raw, 'meeting id'),
  'keypoints.close': (raw) => asId(raw, 'meeting id'),
  'keypoints.refresh': (raw) => asId(raw, 'meeting id'),
  'keypoints.setView': (raw) => {
    const obj = asObject(raw, 'request');
    if (obj.view !== 'preferred' && obj.view !== 'meeting') fail('view must be "preferred" or "meeting"');
    return { meetingId: asId(obj.meetingId, 'meetingId'), view: obj.view };
  },
  'catchup.request': catchUp,
  'catchup.cancel': (raw) => asId(raw, 'meeting id'),
  'overlay.setCardHeight': cardHeight,
  /* ---- end M3-H ---- */
  /* ---- M3 "After the meeting" ---- */
  'bookmarks.add': addBookmarkReq,
  'bookmarks.update': (raw) => {
    const obj = asObject(raw, 'request');
    return { meetingId: asId(obj.meetingId, 'meetingId'), id: bookmarkId(obj.id), label: optionalLabel(obj.label) ?? fail('label must be a short text') };
  },
  'bookmarks.remove': (raw) => {
    const obj = asObject(raw, 'request');
    return { meetingId: asId(obj.meetingId, 'meetingId'), id: bookmarkId(obj.id) };
  },
  'notes.get': (raw) => asId(raw, 'meeting id'),
  'notes.generate': notesTarget,
  'notes.cancel': notesTarget,
  'notes.copy': exportReq,
  'notes.export': exportReq,
  'meetings.search': searchReq,
  /* ---- M4-A ---- */
  'setup.getStatus': none,
  'setup.setProgress': onboardingProgress,
  'setup.testCapture': captureTest,
  'setup.verifySpeech': none,
  'setup.soundCheck': soundCheckAction,
  'setup.copySignInCommand': none,
  'audio.getState': none,
  /* ---- end M4-A ---- */
  /* ---- end "After the meeting" ---- */
  /* ---- M4 glossary and "this is me" ---- */
  'glossary.get': getGlossary,
  'glossary.add': addGlossary,
  'glossary.update': updateGlossary,
  'glossary.remove': (raw) => asId(raw, 'id'),
  'glossary.import': importGlossary,
  'speaker.setSelf': setSelfSpeaker,
  /* ---- end M4 glossary ---- */
};
