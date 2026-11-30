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
import type { Meeting, MeetingDetail, MeetingId, Scenario, SessionSnapshot, SpeakerKey } from './domain';
import type { AppEvent } from './events';
import type { HotkeyStatus } from './hotkeys';
import type { SourceLangSetting } from './lang';
import type { SettingsPatch, SettingsView } from './settings';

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

/* ---- M2 workstream G: compact overlay, hotkeys ---- */
/** The compact overlay window, as the other windows need to know it. */
export type OverlayState = { visible: boolean };

/**
 * App-level changes a window must follow that are not part of a meeting's
 * event stream: main -> every window, on their own channel.
 */
export const IPC_UI_CHANNEL = 'nt:ui';
export type UiEvent =
  /** Settings were changed (in any window, or by main). Complete new view. */
  | { type: 'settings.changed'; view: SettingsView }
  /** The overlay was shown or hidden. */
  | { type: 'overlay.state'; state: OverlayState };
export const UI_EVENT_TYPES = ['settings.changed', 'overlay.state'] as const satisfies readonly UiEvent['type'][];
/* ---- end workstream G ---- */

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
  /** Each hotkey and whether the operating system accepted it. */
  'hotkeys.getStatus': { req: void; res: HotkeyStatus[] };
  /** Switches all global hotkeys off (true) while Settings records a new one, and back on (false). */
  'hotkeys.setSuspended': { req: boolean; res: HotkeyStatus[] };
  /* ---- end workstream G ---- */
  /** Opens the OS settings page where the user grants the given permission. Added after M1. */
  'system.openPrivacySettings': { req: PrivacyPaneId; res: void };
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
  /* ---- M2 workstream G ---- */
  'overlay.getState',
  'overlay.setVisible',
  'overlay.expand',
  'overlay.setInteractive',
  'hotkeys.getStatus',
  'hotkeys.setSuspended',
  /* ---- end workstream G ---- */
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
export const MENU_ACTIONS = ['open-settings', 'caption-zoom-in', 'caption-zoom-out', 'caption-zoom-reset'] as const;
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
  /* ---- M2 workstream G ---- */
  overlay: {
    getState(): Promise<OverlayState>;
    setVisible(visible: boolean): Promise<OverlayState>;
    expand(): Promise<OverlayState>;
    setInteractive(interactive: boolean): Promise<void>;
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
};
