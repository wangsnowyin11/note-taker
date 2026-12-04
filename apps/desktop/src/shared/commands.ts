/**
 * Command contract: renderer -> main (request/response).
 *
 * `CommandMap` is the single source of truth. The preload bridge, the main
 * handlers and `NoteTakerApi` are all derived from or checked against it, so a
 * command cannot exist on one side only.
 *
 * After M1 this file may only change ADDITIVELY: new commands and new optional
 * request fields. Never rename, remove or re-type an existing one.
 */
import type { DisplayLang, KeyPointsSnapshot, KeyPointsViewKind, Meeting, MeetingDetail, MeetingId, Scenario, SessionSnapshot, SpeakerKey, TurnId } from './domain';
import type {
  AddBookmarkRequest,
  AfterMeetingUiEvent,
  ExportNotesRequest,
  ExportNotesResult,
  GenerateNotesRequest,
  NotesView,
  RemoveBookmarkRequest,
  SearchRequest,
  SearchResults,
  StoredBookmark,
  UpdateBookmarkRequest,
} from './afterMeeting';
import type { AppEvent } from './events';
import type { HotkeyStatus } from './hotkeys';
import type { LangCode, SourceLangSetting } from './lang';
import type { LlmStatus, LlmTestResult } from './llm';
import type { AskEntry, AskRequest, ExplainRequest, ExplainStarted } from './assistant'; // M3 assistant
import type { SettingsPatch, SettingsView } from './settings';
import type { AudioState, CaptureTestRequest, CaptureTestResult, OnboardingProgressPatch, SetupUiEvent, SetupView, SoundCheckAction, SoundCheckState } from './setup'; // M4-A
import type { GlossaryEntry } from './domain'; // M4 glossary
import type {
  AddGlossaryRequest,
  AddGlossaryResult,
  GetGlossaryRequest,
  GlossaryView,
  ImportGlossaryRequest,
  ImportGlossaryResult,
  SetSelfSpeakerRequest,
  UpdateGlossaryRequest,
} from './glossary'; // M4 glossary and "this is me"

export type StartSessionRequest = {
  /** Defaults to a dated title. */
  title?: string;
  /** Defaults to `settings.defaultScenario`. */
  scenario?: Scenario;
  /** Defaults to `settings.meetingSourceLang`. */
  sourceLang?: SourceLangSetting;
  /** Expected names and jargon, passed to the STT provider. */
  keyterms?: string[];
};

export type RenameSpeakerRequest = {
  meetingId: MeetingId;
  speakerKey: SpeakerKey;
  /** null (or empty) resets to the default label. */
  displayName: string | null;
};

/** A macOS privacy pane (or its equivalent on another OS) where the user grants a permission. Added after M1. */
export type PrivacyPaneId = 'microphone' | 'system-audio';
export const PRIVACY_PANE_IDS = ['microphone', 'system-audio'] as const satisfies readonly PrivacyPaneId[];

/** Added after M1. */
export type RenameMeetingRequest = {
  meetingId: MeetingId;
  /** Trimmed by main; at most `MEETING_TITLE_MAX` characters. Empty resets to the default title. */
  title: string;
};

/* ---- Translation (M2-F). The source language is always the turn's own; the target is always explicit. ---- */

/** Why a translation was asked for; recorded in the latency log. */
export type TranslationReason = 'click' | 'retry' | 'auto';
export const TRANSLATION_REASONS = ['click', 'retry', 'auto'] as const satisfies readonly TranslationReason[];

export type TranslateTurnRequest = {
  meetingId: MeetingId;
  turnId: TurnId;
  targetLang: LangCode;
  /** Defaults to `auto` (the UI found a turn in translated view with sentences missing). */
  reason?: TranslationReason;
};

/** At most this many turns in one `turn.setDisplayLang`. */
export const SET_DISPLAY_LANG_MAX_TURNS = 20_000;

export type SetTurnDisplayLangRequest = {
  meetingId: MeetingId;
  /** One turn for the translate button; many for "Show original" on a whole transcript. */
  turnIds: TurnId[];
  displayLang: DisplayLang;
  /** Required with `preferred`: the language to show, normally `settings.preferredLang`. */
  targetLang?: LangCode;
};

export type TranslateAllRequest = { meetingId: MeetingId; targetLang: LangCode };
export type TranslateAllStarted = {
  /** Sentences that will be translated; 0 when everything is translated already. */
  total: number;
};
/* ---- M2 workstream G: compact overlay, hotkeys ---- */
/** A view of the full window that another window can ask for. */
export type MainWindowView = 'live' | 'settings';
export const MAIN_WINDOW_VIEWS = ['live', 'settings'] as const satisfies readonly MainWindowView[];

/** The compact overlay window, as the other windows need to know it. */
export type OverlayState = { visible: boolean };

/**
 * App-level changes a window must follow that are not part of a meeting's
 * event stream: main -> every window, on their own channel.
 */
export const IPC_UI_CHANNEL = 'nt:ui';
export type UiEvent =
  /* M3 "After the meeting": bookmarks changed, notes progress. */
  | AfterMeetingUiEvent
  /* M4-A: input levels, the silent-input hint, setup status. */
  | SetupUiEvent
  /** Settings were changed (in any window, or by main). Complete new view. */
  | { type: 'settings.changed'; view: SettingsView }
  /** The overlay was shown or hidden. */
  | { type: 'overlay.state'; state: OverlayState };
export const UI_EVENT_TYPES = [
  'settings.changed',
  'overlay.state',
  'bookmarks.changed',
  'notes.progress',
  /* ---- M4-A ---- */
  'audio.levels',
  'audio.hint',
  'setup.changed',
  /* ---- end M4-A ---- */
] as const satisfies readonly UiEvent['type'][];
/* ---- end workstream G ---- */

/* ---- M3-H: rolling key points and "Catch me up" ---- */
export type CatchUpRequest = {
  meetingId: MeetingId;
  /** Defaults to `settings.catchUpMinutes`. */
  minutes?: number;
};
export type CatchUpStarted = { requestId: string };
/** M4 */
export type SetKeyPointsViewRequest = { meetingId: MeetingId; view: KeyPointsViewKind };
/** Tallest card the overlay window grows for, in CSS pixels. */
export const OVERLAY_CARD_MAX_HEIGHT = 400;
/* ---- end M3-H ---- */

export type CommandMap = {
  /** Starts a live session. Resolves once the session is `starting`; progress arrives as `session.state`. */
  'session.start': { req: StartSessionRequest; res: SessionSnapshot };
  /** Stops the running session (live or replay). No-op when idle. */
  'session.stop': { req: void; res: SessionSnapshot };
  /** Current state, for a window that opens or reloads mid-session. */
  'session.getState': { req: void; res: SessionSnapshot };
  /** Renames a speaker for the whole meeting; emits `speaker.renamed`. */
  'speaker.rename': { req: RenameSpeakerRequest; res: void };
  /** Meetings, newest first. */
  'meetings.list': { req: void; res: Meeting[] };
  /** null when the meeting does not exist. */
  'meetings.get': { req: MeetingId; res: MeetingDetail | null };
  /** Deletes a meeting and all its data, including kept audio. Rejects for the meeting in session. */
  'meetings.delete': { req: MeetingId; res: void };
  'settings.get': { req: void; res: SettingsView };
  /** Applies a patch and returns the new view. */
  'settings.set': { req: SettingsPatch; res: SettingsView };
  /**
   * Renames a meeting, running or ended; emits `meeting.renamed`. Resolves to the
   * updated meeting (its title is the default one when the request's was empty).
   * Added after M1.
   */
  'meetings.rename': { req: RenameMeetingRequest; res: Meeting };

  /* ---- M2 workstream G ---- */
  'overlay.getState': { req: void; res: OverlayState };
  /**
   * Shows or hides the compact overlay. Hiding it while it is the only window
   * showing a running session opens the full window first, so the listening
   * indicator never disappears.
   */
  'overlay.setVisible': { req: boolean; res: OverlayState };
  /** The overlay's "expand" control: shows the full window and hides the overlay. */
  'overlay.expand': { req: void; res: OverlayState };
  /**
   * From the overlay page, while click-through is on: true when the pointer is
   * over one of its controls (the window then takes clicks), false when it left.
   */
  'overlay.setInteractive': { req: boolean; res: void };
  /**
   * From the overlay: brings the full window to the front on the given view (the
   * live captions, where a failed start is explained, or Settings). The overlay stays.
   */
  'window.showMain': { req: MainWindowView; res: void };
  /** Each hotkey and whether the operating system accepted it. */
  'hotkeys.getStatus': { req: void; res: HotkeyStatus[] };
  /** Switches all global hotkeys off (true) while Settings records a new one, and back on (false). */
  'hotkeys.setSuspended': { req: boolean; res: HotkeyStatus[] };
  /* ---- end workstream G ---- */
  /** Opens the OS settings page where the user grants the given permission. Added after M1. */
  'system.openPrivacySettings': { req: PrivacyPaneId; res: void };
  /**
   * Translates the sentences of one turn that have no translation in
   * `targetLang` yet. Resolves once the work is queued; text arrives as
   * `translation.requested` / `translation.delta`, a failure as
   * `translation.failed`. A no-op for sentences already translated or in flight. M2-F.
   */
  'translation.request': { req: TranslateTurnRequest; res: void };
  /**
   * Sets which text turns show, stores it (`turns.display_lang`) and emits
   * `turn.displayLang`. `preferred` also translates what is missing and, for a
   * turn of the running session, keeps translating its new sentences as they
   * finalize. `source` cancels translation still in flight for those turns. M2-F.
   */
  'turn.setDisplayLang': { req: SetTurnDisplayLangRequest; res: void };
  /**
   * Translates every untranslated turn of a meeting in batches; each turn
   * switches to translated view when its text is complete. Progress arrives as
   * `translation.progress`. One run per meeting at a time. M2-F.
   */
  'translation.translateAll': { req: TranslateAllRequest; res: TranslateAllStarted };
  /** Cancels the meeting's "Translate all" run; what is already translated is kept. M2-F. */
  'translation.cancelAll': { req: MeetingId; res: void };
  /** Which Claude connection is selected and whether it looks usable, without calling the model. M2-F. */
  'llm.getStatus': { req: void; res: LlmStatus };
  /** "Test connection": one tiny real request through the selected backend. M2-F. */
  'llm.test': { req: void; res: LlmTestResult };

  /* ---- M3 assistant (Explain and Ask) ---- */
  /**
   * Explains a sentence, or a word or phrase selected in it, in `targetLang`.
   * Resolves with the stored explanation when there is one; otherwise the text
   * arrives as `explain.delta` events carrying the request's id.
   */
  'assistant.explain': { req: ExplainRequest; res: ExplainStarted };
  /** Answers a question about the meeting; the answer arrives as `ask.delta` events and is stored when complete. */
  'assistant.ask': { req: AskRequest; res: void };
  /** Stops an Explain or Ask request by its id. Unknown ids are ignored. */
  'assistant.cancel': { req: string; res: void };
  /** The questions asked about a meeting and their answers, oldest first. */
  'assistant.askHistory': { req: MeetingId; res: AskEntry[] };
  /* ---- end M3 assistant ---- */
  /* ---- M3-H ---- */
  /**
   * The calling window now shows the meeting's key-points panel. Resolves to the
   * stored key points (null: none yet). While at least one window has a running
   * meeting's panel open, the summarizer keeps its key points up to date
   * (`keypoints.status`, `keypoints.updated`, `keypoints.failed`), starting with
   * whatever was said since the stored state. For an ended meeting nothing is generated.
   * The subscription ends with `keypoints.close`, or when the page goes away.
   */
  'keypoints.open': { req: MeetingId; res: KeyPointsSnapshot | null };
  'keypoints.close': { req: MeetingId; res: void };
  /**
   * Brings the meeting's key points up to date now: the panel's "Try again", and
   * "Make key points" for a meeting that has none. Resolves once the work is
   * started; the outcome arrives as events. A no-op while an update is running.
   */
  'keypoints.refresh': { req: MeetingId; res: void };
  /**
   * M4: which language the calling window's key-points panel shows. `meeting`
   * asks for the rendering in the meeting's language: it is made now if it does
   * not exist or is behind (only the items that changed are translated), and it
   * is kept in step while this window shows it; the events for it carry
   * `view: 'meeting'`. Resolves to what is stored for that view right now (null:
   * nothing yet). The choice ends with `keypoints.close` or the page.
   */
  'keypoints.setView': { req: SetKeyPointsViewRequest; res: KeyPointsSnapshot | null };
  /**
   * "Catch me up": a few bullets about the last minutes of the meeting, streamed as
   * `catchup.started`, `catchup.delta`, and `catchup.failed` to every window. Works
   * with the key-points panel closed. A new request replaces one still running.
   */
  'catchup.request': { req: CatchUpRequest; res: CatchUpStarted };
  /**
   * The reader closed the catch-up card: stops the summary if it is still being written and
   * closes the card in every window (`catchup.failed` with `aborted` for its request).
   */
  'catchup.cancel': { req: MeetingId; res: void };
  /**
   * From the overlay page: the height of the card it wants to show above the
   * captions (0: none). The overlay window grows by that much, upward where there
   * is room so the caption lines stay where they are, and shrinks back at 0.
   */
  'overlay.setCardHeight': { req: number; res: void };
  /* ---- end M3-H ---- */
  /* ---- M3 "After the meeting": bookmarks, notes, history search ---- */
  /** Marks a moment. With an empty request: now, in the meeting in session. Emits `bookmarks.changed`. */
  'bookmarks.add': { req: AddBookmarkRequest; res: StoredBookmark };
  'bookmarks.update': { req: UpdateBookmarkRequest; res: StoredBookmark };
  'bookmarks.remove': { req: RemoveBookmarkRequest; res: void };
  /** Stored notes of a meeting in every language, and any run in progress. */
  'notes.get': { req: MeetingId; res: NotesView };
  /** Writes (or rewrites) the notes in one language. Progress arrives as `notes.progress`. Calls the model. */
  'notes.generate': { req: GenerateNotesRequest; res: void };
  'notes.cancel': { req: GenerateNotesRequest; res: void };
  /** Copies the notes (and optionally the transcript) to the clipboard as Markdown. */
  'notes.copy': { req: ExportNotesRequest; res: void };
  /** Saves the same Markdown to a file the user picks in a save dialog. */
  'notes.export': { req: ExportNotesRequest; res: ExportNotesResult };
  /** Searches titles, transcript text and stored translations of every meeting. */
  'meetings.search': { req: SearchRequest; res: SearchResults };
  /* ---- end "After the meeting" ---- */
  /* ---- M4-A: onboarding, setup status, input levels ---- */
  /** What is ready (permissions as far as the system tells, speech key, Claude, capture helper) and the onboarding progress. Calls no cloud service. */
  'setup.getStatus': { req: void; res: SetupView };
  /** Saves where onboarding is; `finished`, `closed` and `restart` end or reopen it. Emits `setup.changed`. */
  'setup.setProgress': { req: OnboardingProgressPatch; res: SetupView };
  /**
   * Captures for a few seconds through the normal capture path, which is what makes the system ask
   * for the microphone and (with `systemAudio`) for system audio, and reports what actually arrived.
   * With `systemAudio` a short tone is played through the speakers. Rejects while a session runs.
   */
  'setup.testCapture': { req: CaptureTestRequest; res: CaptureTestResult };
  /** Checks the selected speech service's stored key with one real, minimal connection. The result is in the returned status. */
  'setup.verifySpeech': { req: void; res: SetupView };
  /**
   * `start`: runs a short real session (titled "Sound check") while a spoken sample plays through the
   * speakers; captions arrive as for any session. `stop`: ends it and deletes its throwaway meeting.
   */
  'setup.soundCheck': { req: SoundCheckAction; res: SoundCheckState };
  /** Puts the one-time Claude sign-in command on the clipboard. The app never runs it. */
  'setup.copySignInCommand': { req: void; res: void };
  /** The latest input levels and hint, for a window that opens mid-session. */
  'audio.getState': { req: void; res: AudioState };
  /* ---- end M4-A ---- */
  /* ---- M4 glossary and "this is me" ---- */
  /** The global glossary, the terms of one meeting when asked for, and suggested terms. */
  'glossary.get': { req: GetGlossaryRequest | undefined; res: GlossaryView };
  /** Adds a term (to a meeting when `meetingId` is given). A term that exists gets the new note instead. */
  'glossary.add': { req: AddGlossaryRequest; res: AddGlossaryResult };
  'glossary.update': { req: UpdateGlossaryRequest; res: GlossaryEntry };
  'glossary.remove': { req: string; res: void };
  /** Reads plain text, one `term = note` per line, into the global glossary. */
  'glossary.import': { req: ImportGlossaryRequest; res: ImportGlossaryResult };
  /** Marks a speaker as the user for this meeting, or unmarks them; emits `speaker.selfChanged`. */
  'speaker.setSelf': { req: SetSelfSpeakerRequest; res: void };
  /* ---- end M4 glossary ---- */
};

export type CommandName = keyof CommandMap;
export type CommandReq<K extends CommandName> = CommandMap[K]['req'];
export type CommandRes<K extends CommandName> = CommandMap[K]['res'];

/** Every command name, for runtime registration (kept in sync by a type test). */
export const COMMAND_NAMES = [
  'session.start',
  'session.stop',
  'session.getState',
  'speaker.rename',
  'meetings.list',
  'meetings.get',
  'meetings.delete',
  'settings.get',
  'settings.set',
  'system.openPrivacySettings',
  'meetings.rename',
  'translation.request',
  'turn.setDisplayLang',
  'translation.translateAll',
  'translation.cancelAll',
  'llm.getStatus',
  'llm.test',
  /* ---- M3 assistant ---- */
  'assistant.explain',
  'assistant.ask',
  'assistant.cancel',
  'assistant.askHistory',
  /* ---- end M3 assistant ---- */
  /* ---- M2 workstream G ---- */
  'overlay.getState',
  'overlay.setVisible',
  'overlay.expand',
  'overlay.setInteractive',
  'hotkeys.getStatus',
  'hotkeys.setSuspended',
  'window.showMain',
  /* ---- end workstream G ---- */
  /* ---- M3-H ---- */
  'keypoints.open',
  'keypoints.close',
  'keypoints.refresh',
  'keypoints.setView',
  'catchup.request',
  'catchup.cancel',
  'overlay.setCardHeight',
  /* ---- end M3-H ---- */
  /* ---- M3 "After the meeting" ---- */
  'bookmarks.add',
  'bookmarks.update',
  'bookmarks.remove',
  'notes.get',
  'notes.generate',
  'notes.cancel',
  'notes.copy',
  'notes.export',
  'meetings.search',
  /* ---- end "After the meeting" ---- */
  /* ---- M4-A ---- */
  'setup.getStatus',
  'setup.setProgress',
  'setup.testCapture',
  'setup.verifySpeech',
  'setup.soundCheck',
  'setup.copySignInCommand',
  'audio.getState',
  /* ---- end M4-A ---- */
  /* ---- M4 glossary and "this is me" ---- */
  'glossary.get',
  'glossary.add',
  'glossary.update',
  'glossary.remove',
  'glossary.import',
  'speaker.setSelf',
  /* ---- end M4 glossary ---- */
] as const satisfies readonly CommandName[];

/** IPC channel names. Internal to preload and main; the renderer never sees them. */
export const IPC_EVENT_CHANNEL = 'nt:event';
export function commandChannel(name: CommandName): string {
  return `nt:cmd:${name}`;
}

/**
 * Application-menu items that act on a window: main -> renderer, on their own
 * channel (they are not part of a meeting's event stream). Added after M1.
 */
export const IPC_MENU_CHANNEL = 'nt:menu';
export const MENU_ACTIONS = ['open-settings', 'caption-zoom-in', 'caption-zoom-out', 'caption-zoom-reset', 'open-live', /* M4 */ 'explain-latest', /* M4-A */ 'open-onboarding'] as const;
export type MenuAction = (typeof MENU_ACTIONS)[number];
export function isMenuAction(value: unknown): value is MenuAction {
  return typeof value === 'string' && (MENU_ACTIONS as readonly string[]).includes(value);
}

export type Unsubscribe = () => void;

/**
 * The object the preload script exposes as `window.noteTaker`. This is the
 * renderer's ENTIRE capability surface: no generic invoke, no Node, no network.
 */
export type NoteTakerApi = {
  session: {
    start(req?: StartSessionRequest): Promise<SessionSnapshot>;
    stop(): Promise<SessionSnapshot>;
    getState(): Promise<SessionSnapshot>;
  };
  speakers: {
    rename(req: RenameSpeakerRequest): Promise<void>;
    /** M4: marks (or unmarks) a speaker as the user for that meeting. */
    setSelf(req: SetSelfSpeakerRequest): Promise<void>;
  };
  meetings: {
    list(): Promise<Meeting[]>;
    get(id: MeetingId): Promise<MeetingDetail | null>;
    delete(id: MeetingId): Promise<void>;
    rename(req: RenameMeetingRequest): Promise<Meeting>;
  };
  settings: {
    get(): Promise<SettingsView>;
    set(patch: SettingsPatch): Promise<SettingsView>;
  };
  events: {
    /** Subscribes to every event from main. Returns the unsubscribe function. */
    subscribe(listener: (event: AppEvent) => void): Unsubscribe;
  };
  system: {
    openPrivacySettings(pane: PrivacyPaneId): Promise<void>;
  };
  menu: {
    /** Subscribes to application-menu items chosen for this window ("Settings…", caption text size). */
    subscribe(listener: (action: MenuAction) => void): Unsubscribe;
  };
  /** Per-turn translation (M2-F). */
  translation: {
    request(req: TranslateTurnRequest): Promise<void>;
    setDisplayLang(req: SetTurnDisplayLangRequest): Promise<void>;
    translateAll(req: TranslateAllRequest): Promise<TranslateAllStarted>;
    cancelAll(meetingId: MeetingId): Promise<void>;
  };
  /** The Claude connection (M2-F). */
  llm: {
    getStatus(): Promise<LlmStatus>;
    test(): Promise<LlmTestResult>;
  };
  /* ---- M3 assistant (Explain and Ask) ---- */
  assistant: {
    explain(req: ExplainRequest): Promise<ExplainStarted>;
    ask(req: AskRequest): Promise<void>;
    cancel(requestId: string): Promise<void>;
    askHistory(meetingId: MeetingId): Promise<AskEntry[]>;
  };
  /* ---- end M3 assistant ---- */
  /* ---- M2 workstream G ---- */
  overlay: {
    getState(): Promise<OverlayState>;
    setVisible(visible: boolean): Promise<OverlayState>;
    expand(): Promise<OverlayState>;
    setInteractive(interactive: boolean): Promise<void>;
    /** Brings the full window to the front on a view; the overlay stays. */
    showMainWindow(view: MainWindowView): Promise<void>;
  };
  hotkeys: {
    getStatus(): Promise<HotkeyStatus[]>;
    setSuspended(suspended: boolean): Promise<HotkeyStatus[]>;
  };
  ui: {
    /** Subscribes to app-level changes (settings, overlay shown or hidden). */
    subscribe(listener: (event: UiEvent) => void): Unsubscribe;
  };
  /* ---- end workstream G ---- */
  /* ---- M3-H: key points and "Catch me up" ---- */
  insights: {
    openKeyPoints(meetingId: MeetingId): Promise<KeyPointsSnapshot | null>;
    closeKeyPoints(meetingId: MeetingId): Promise<void>;
    refreshKeyPoints(meetingId: MeetingId): Promise<void>;
    /** M4: the reader's language, or the meeting's. */
    setKeyPointsView(req: SetKeyPointsViewRequest): Promise<KeyPointsSnapshot | null>;
    catchUp(req: CatchUpRequest): Promise<CatchUpStarted>;
    cancelCatchUp(meetingId: MeetingId): Promise<void>;
    /** Overlay page only: room for a card above the captions (0: none). */
    setOverlayCardHeight(height: number): Promise<void>;
  };
  /* ---- end M3-H ---- */
  /* ---- M3 "After the meeting" ---- */
  bookmarks: {
    add(req?: AddBookmarkRequest): Promise<StoredBookmark>;
    update(req: UpdateBookmarkRequest): Promise<StoredBookmark>;
    remove(req: RemoveBookmarkRequest): Promise<void>;
  };
  notes: {
    get(meetingId: MeetingId): Promise<NotesView>;
    generate(req: GenerateNotesRequest): Promise<void>;
    cancel(req: GenerateNotesRequest): Promise<void>;
    copy(req: ExportNotesRequest): Promise<void>;
    export(req: ExportNotesRequest): Promise<ExportNotesResult>;
  };
  search: {
    meetings(req: SearchRequest): Promise<SearchResults>;
  };
  /* ---- end "After the meeting" ---- */
  /* ---- M4-A: onboarding, setup status, input levels ---- */
  setup: {
    getStatus(): Promise<SetupView>;
    setProgress(patch: OnboardingProgressPatch): Promise<SetupView>;
    testCapture(req: CaptureTestRequest): Promise<CaptureTestResult>;
    verifySpeech(): Promise<SetupView>;
    soundCheck(action: SoundCheckAction): Promise<SoundCheckState>;
    copySignInCommand(): Promise<void>;
  };
  audio: {
    getState(): Promise<AudioState>;
  };
  /* ---- end M4-A ---- */
  /* ---- M4 glossary ---- */
  glossary: {
    get(req?: GetGlossaryRequest): Promise<GlossaryView>;
    add(req: AddGlossaryRequest): Promise<AddGlossaryResult>;
    update(req: UpdateGlossaryRequest): Promise<GlossaryEntry>;
    remove(id: string): Promise<void>;
    import(req: ImportGlossaryRequest): Promise<ImportGlossaryResult>;
  };
  /* ---- end M4 glossary ---- */
};
