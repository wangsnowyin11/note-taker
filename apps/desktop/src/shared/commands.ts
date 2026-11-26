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
] as const satisfies readonly CommandName[];

/** IPC channel names. Internal to preload and main; the renderer never sees them. */
export const IPC_EVENT_CHANNEL = 'nt:event';
export function commandChannel(name: CommandName): string {
  return `nt:cmd:${name}`;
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
  };
  settings: {
    get(): Promise<SettingsView>;
    set(patch: SettingsPatch): Promise<SettingsView>;
  };
  events: {
    /** Subscribes to every event from main. Returns the unsubscribe function. */
    subscribe(listener: (event: AppEvent) => void): Unsubscribe;
  };
};
