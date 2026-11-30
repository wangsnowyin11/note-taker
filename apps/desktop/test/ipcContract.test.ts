import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import {
  APP_EVENT_TYPES,
  COMMAND_NAMES,
  commandChannel,
  IPC_EVENT_CHANNEL,
  IPC_MENU_CHANNEL,
  IPC_UI_CHANNEL,
  UI_EVENT_TYPES,
  DEFAULT_SETTINGS,
  MENU_ACTIONS,
  STT_PROVIDER_IDS,
  STT_PROVIDERS,
  type AppEvent,
  type AppEventOf,
  type AppEventType,
  type CommandMap,
  type CommandName,
  type CommandReq,
  type CommandRes,
  type LangCode,
  type Meeting,
  type MeetingDetail,
  type MenuAction,
  type NoteTakerApi,
  type SessionSnapshot,
  type SettingsView,
  type TranscriptEvent,
  type UiEvent,
  type Turn,
} from '@shared/index';
import type { SttProvider, SttSegment } from '@shared/stt';
import { registerCommandHandlers, type CommandHandlers } from '../src/main/ipc/register';
import { validators } from '../src/main/ipc/validate';
import { createApi, plainCommandError } from '../src/preload/api';

/* ----------------------------------------------------------------------------
 * Type-level contract. These fail `npm run typecheck` (and `npm test`, which
 * transpiles this file) if the contract drifts.
 * ------------------------------------------------------------------------- */

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assertType = <_T extends true>(): void => {};

// The runtime lists name exactly the members of the unions: nothing missing, nothing extra.
assertType<Equal<(typeof COMMAND_NAMES)[number], CommandName>>();
assertType<Equal<(typeof APP_EVENT_TYPES)[number], AppEventType>>();

// The contract contains exactly the agreed events.
assertType<
  Equal<
    AppEventType,
    | 'session.state'
    | 'turn.started'
    | 'utterance.partial'
    | 'utterance.final'
    | 'speaker.renamed'
    | 'meeting.renamed'
    | 'translation.requested'
    | 'translation.delta'
    | 'keypoints.updated'
  >
>();

// Only the SessionController emits session.state; pipelines and logs cannot.
// meeting.renamed comes only from the meetings.rename command.
assertType<Equal<Exclude<AppEvent, TranscriptEvent>['type'], 'session.state' | 'meeting.renamed'>>();

// Language is carried per turn and per translation, as LangCode, never assumed.
assertType<Equal<AppEventOf<'turn.started'>['turn']['sourceLang'], LangCode>>();
assertType<Equal<Turn['sourceLang'], LangCode>>();
assertType<Equal<AppEventOf<'translation.delta'>['lang'], LangCode>>();
assertType<Equal<AppEventOf<'translation.requested'>['sourceLang' | 'targetLang'], LangCode>>();
assertType<Equal<SttSegment['language'], LangCode>>();
assertType<Equal<SttProvider['supportedLanguages'], readonly LangCode[]>>();

// Each preload method has exactly the request and response types of its command.
type Method<K extends CommandName> = CommandReq<K> extends void
  ? () => Promise<CommandRes<K>>
  : (req: CommandReq<K>) => Promise<CommandRes<K>>;
assertType<Equal<NoteTakerApi['session']['stop'], Method<'session.stop'>>>();
assertType<Equal<NoteTakerApi['session']['getState'], Method<'session.getState'>>>();
assertType<Equal<NoteTakerApi['speakers']['rename'], Method<'speaker.rename'>>>();
assertType<Equal<NoteTakerApi['meetings']['list'], Method<'meetings.list'>>>();
assertType<Equal<NoteTakerApi['meetings']['get'], Method<'meetings.get'>>>();
assertType<Equal<NoteTakerApi['meetings']['delete'], Method<'meetings.delete'>>>();
assertType<Equal<NoteTakerApi['meetings']['rename'], Method<'meetings.rename'>>>();
assertType<Equal<NoteTakerApi['settings']['get'], Method<'settings.get'>>>();
assertType<Equal<NoteTakerApi['settings']['set'], Method<'settings.set'>>>();
// session.start may be called with no argument.
assertType<Equal<NoteTakerApi['session']['start'], (req?: CommandReq<'session.start'>) => Promise<SessionSnapshot>>>();

// No generic passthrough: the API has these groups and nothing else.
assertType<Equal<keyof NoteTakerApi, 'session' | 'speakers' | 'meetings' | 'settings' | 'events' | 'system' | 'menu' | 'overlay' | 'hotkeys' | 'ui'>>();
// Workstream G.
assertType<Equal<NoteTakerApi['overlay']['setVisible'], Method<'overlay.setVisible'>>>();
assertType<Equal<NoteTakerApi['overlay']['expand'], Method<'overlay.expand'>>>();
assertType<Equal<NoteTakerApi['hotkeys']['getStatus'], Method<'hotkeys.getStatus'>>>();
assertType<Equal<(typeof UI_EVENT_TYPES)[number], UiEvent['type']>>();
assertType<Equal<NoteTakerApi['system']['openPrivacySettings'], Method<'system.openPrivacySettings'>>>();
assertType<Equal<MenuAction, (typeof MENU_ACTIONS)[number]>>();

// Provider key values can be written but never read back.
assertType<Equal<SettingsView['providerKeys'][string], { isSet: boolean }>>();

describe('contract types', () => {
  it('command results have the documented shapes', () => {
    expectTypeOf<CommandRes<'meetings.list'>>().toEqualTypeOf<Meeting[]>();
    expectTypeOf<CommandRes<'meetings.get'>>().toEqualTypeOf<MeetingDetail | null>();
    expectTypeOf<CommandRes<'session.start'>>().toEqualTypeOf<SessionSnapshot>();
    expectTypeOf<CommandMap['settings.set']['res']>().toEqualTypeOf<SettingsView>();
  });

  it('every event can be narrowed by its type', () => {
    const describeEvent = (event: AppEvent): string => {
      switch (event.type) {
        case 'session.state':
          return event.session.status;
        case 'turn.started':
          return event.turn.sourceLang;
        case 'utterance.partial':
          return event.text;
        case 'utterance.final':
          return event.utterance.text;
        case 'speaker.renamed':
          return event.displayName ?? '';
        case 'meeting.renamed':
          return event.title;
        case 'translation.requested':
          return event.targetLang;
        case 'translation.delta':
          return event.delta;
        case 'keypoints.updated':
          return String(event.updatedAt);
        default:
          return event satisfies never;
      }
    };
    expect(describeEvent({ type: 'utterance.partial', meetingId: 'm', turnId: 't', text: 'hi', startMs: 0, endMs: 1 })).toBe('hi');
  });
});

/* ------------------------------------------------------------- runtime wiring */

function fakeIpcRenderer() {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  return {
    invoke: vi.fn(async (_channel: string, ..._args: unknown[]): Promise<unknown> => 'result'),
    on: vi.fn((channel: string, fn: (...args: unknown[]) => void) => {
      listeners.set(channel, (listeners.get(channel) ?? new Set()).add(fn));
    }),
    removeListener: vi.fn((channel: string, fn: (...args: unknown[]) => void) => {
      listeners.get(channel)?.delete(fn);
    }),
    send(channel: string, payload: unknown) {
      for (const fn of listeners.get(channel) ?? []) fn({ sender: 'ipcRenderer internals' }, payload);
    },
    listenerCount: (channel: string) => listeners.get(channel)?.size ?? 0,
  };
}

/** Calls every function of the API once and returns the channels that were invoked. */
function exerciseApi(api: NoteTakerApi): void {
  void api.session.start({ scenario: 'room' });
  void api.session.stop();
  void api.session.getState();
  void api.speakers.rename({ meetingId: 'm', speakerKey: 'ch1:0', displayName: 'Sarah' });
  void api.meetings.list();
  void api.meetings.get('m');
  void api.meetings.delete('m');
  void api.meetings.rename({ meetingId: 'm', title: 'Standup' });
  void api.settings.get();
  void api.settings.set({ keepRawAudio: true });
  void api.system.openPrivacySettings('microphone');
  void api.overlay.getState();
  void api.overlay.setVisible(true);
  void api.overlay.expand();
  void api.overlay.setInteractive(true);
  void api.hotkeys.getStatus();
  void api.hotkeys.setSuspended(true);
}

describe('preload bridge', () => {
  it('exposes exactly one function per command plus the two subscriptions, and nothing generic', () => {
    const api = createApi(fakeIpcRenderer() as never);
    const paths = Object.entries(api).flatMap(([group, members]) =>
      Object.entries(members as Record<string, unknown>).map(([name, value]) => {
        expect(typeof value).toBe('function');
        return `${group}.${name}`;
      }),
    );
    expect(paths.sort()).toEqual(
      [
        'events.subscribe',
        'menu.subscribe',
        'ui.subscribe',
        'overlay.getState',
        'overlay.setVisible',
        'overlay.expand',
        'overlay.setInteractive',
        'hotkeys.getStatus',
        'hotkeys.setSuspended',
        'system.openPrivacySettings',
        'meetings.delete',
        'meetings.rename',
        'meetings.get',
        'meetings.list',
        'session.getState',
        'session.start',
        'session.stop',
        'settings.get',
        'settings.set',
        'speakers.rename',
      ].sort(),
    );
    expect(paths).toHaveLength(COMMAND_NAMES.length + 3);
  });

  it('reaches every contract channel and no other', () => {
    const ipc = fakeIpcRenderer();
    exerciseApi(createApi(ipc as never));
    const invoked = ipc.invoke.mock.calls.map((call) => call[0]);
    expect(invoked.sort()).toEqual(COMMAND_NAMES.map(commandChannel).sort());
    expect(new Set(invoked).size).toBe(COMMAND_NAMES.length);
  });

  it('passes the request through unchanged and returns the response', async () => {
    const ipc = fakeIpcRenderer();
    const api = createApi(ipc as never);
    const req = { meetingId: 'm', speakerKey: 'ch1:0', displayName: 'Sarah' };
    await api.speakers.rename(req);
    expect(ipc.invoke).toHaveBeenLastCalledWith('nt:cmd:speaker.rename', req);
    await expect(api.meetings.get('m1')).resolves.toBe('result');
    expect(ipc.invoke).toHaveBeenLastCalledWith('nt:cmd:meetings.get', 'm1');
    await api.session.start();
    expect(ipc.invoke).toHaveBeenLastCalledWith('nt:cmd:session.start', {});
  });

  it('delivers events without the IPC event object, until unsubscribed', () => {
    const ipc = fakeIpcRenderer();
    const api = createApi(ipc as never);
    const listener = vi.fn();
    const unsubscribe = api.events.subscribe(listener);
    const event: AppEvent = { type: 'speaker.renamed', meetingId: 'm', speakerKey: 'ch1:0', displayName: 'Sarah' };

    ipc.send(IPC_EVENT_CHANNEL, event);
    expect(listener).toHaveBeenCalledExactlyOnceWith(event);

    unsubscribe();
    ipc.send(IPC_EVENT_CHANNEL, event);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(ipc.listenerCount(IPC_EVENT_CHANNEL)).toBe(0);
  });
});

describe('additions after M1', () => {
  it('delivers application-menu actions on their own channel, and only known ones', () => {
    const ipc = fakeIpcRenderer();
    const api = createApi(ipc as never);
    const listener = vi.fn();
    const unsubscribe = api.menu.subscribe(listener);
    ipc.send(IPC_MENU_CHANNEL, 'open-settings');
    ipc.send(IPC_MENU_CHANNEL, 'format-disk');
    ipc.send(IPC_EVENT_CHANNEL, 'open-settings');
    expect(listener).toHaveBeenCalledExactlyOnceWith('open-settings');
    unsubscribe();
    expect(ipc.listenerCount(IPC_MENU_CHANNEL)).toBe(0);
  });

  it('never passes the transport text of a rejected command to the page (D-12)', async () => {
    const ipc = fakeIpcRenderer();
    ipc.invoke.mockRejectedValueOnce(new Error("Error invoking remote method 'nt:cmd:settings.set': Error: Invalid value for setting \"sttProvider\"."));
    await expect(createApi(ipc as never).settings.set({})).rejects.toThrow(/^Invalid value for setting "sttProvider"\.$/);
    expect(plainCommandError(new Error("Error invoking remote method 'nt:cmd:x': InvalidRequest: Invalid request: nope")).message).toBe('Invalid request: nope');
    expect(plainCommandError('plain').message).toBe('plain');
  });

  it('describes every speech provider for the settings screen (D-04)', () => {
    expect(Object.keys(STT_PROVIDERS).sort()).toEqual([...STT_PROVIDER_IDS].sort());
    expect(STT_PROVIDERS.mock.needsKey).toBe(false);
    expect(STT_PROVIDERS.deepgram.needsKey).toBe(true);
  });

  it('validates meetings.rename: trims, allows empty (reset) and up to 120 characters', () => {
    const validate = validators['meetings.rename'];
    expect(validate({ meetingId: 'm', title: '  Weekly sync  ', extra: 'dropped' })).toEqual({ meetingId: 'm', title: 'Weekly sync' });
    expect(validate({ meetingId: 'm', title: '   ' })).toEqual({ meetingId: 'm', title: '' });
    expect(validate({ meetingId: 'm', title: `  ${'x'.repeat(120)}  ` }).title).toHaveLength(120);
    expect(validate({ meetingId: 'm', title: '周会 – Q4 计划' }).title).toBe('周会 – Q4 计划');
    expect(() => validate({ meetingId: 'm', title: 'x'.repeat(121) })).toThrow('Invalid request');
    expect(() => validate({ meetingId: '', title: 'ok' })).toThrow('Invalid request');
  });

  it('delivers app-level changes on the ui channel, and only known ones (workstream G)', () => {
    const ipc = fakeIpcRenderer();
    const api = createApi(ipc as never);
    const listener = vi.fn();
    const unsubscribe = api.ui.subscribe(listener);
    const shown: UiEvent = { type: 'overlay.state', state: { visible: true } };
    const changed: UiEvent = { type: 'settings.changed', view: { settings: DEFAULT_SETTINGS, providerKeys: {}, secureStorageAvailable: true } };
    ipc.send(IPC_UI_CHANNEL, shown);
    ipc.send(IPC_UI_CHANNEL, changed);
    ipc.send(IPC_UI_CHANNEL, { type: 'window.destroy' });
    ipc.send(IPC_UI_CHANNEL, null);
    ipc.send(IPC_EVENT_CHANNEL, shown);
    expect(listener.mock.calls.map((call) => call[0])).toEqual([shown, changed]);
    unsubscribe();
    expect(ipc.listenerCount(IPC_UI_CHANNEL)).toBe(0);
  });

  it('takes only true or false for the overlay and hotkey switches (workstream G)', () => {
    for (const name of ['overlay.setVisible', 'overlay.setInteractive', 'hotkeys.setSuspended'] as const) {
      expect(validators[name](true)).toBe(true);
      expect(validators[name](false)).toBe(false);
      expect(() => validators[name]('true')).toThrow('Invalid request');
      expect(() => validators[name](undefined)).toThrow('Invalid request');
    }
    expect(() => validators['overlay.expand']({ everything: true })).toThrow('Invalid request');
  });

  it('accepts only the known privacy panes', () => {
    expect(validators['system.openPrivacySettings']('microphone')).toBe('microphone');
    expect(validators['system.openPrivacySettings']('system-audio')).toBe('system-audio');
    expect(() => validators['system.openPrivacySettings']('x-apple.systempreferences:anything')).toThrow('Invalid request');
    expect(() => validators['system.openPrivacySettings'](undefined)).toThrow('Invalid request');
  });
});

describe('main command registration', () => {
  type Invoke = (event: unknown, raw?: unknown) => Promise<unknown>;

  function setup(trusted = true) {
    const channels = new Map<string, Invoke>();
    const calls: [string, unknown][] = [];
    const handlers = Object.fromEntries(
      COMMAND_NAMES.map((name) => [name, (req: unknown) => (calls.push([name, req]), `${name} ok`)]),
    ) as unknown as CommandHandlers;
    registerCommandHandlers(
      { handle: (channel: string, fn: Invoke) => void channels.set(channel, fn) } as never,
      handlers,
      () => trusted,
    );
    return { channels, calls, invoke: (name: CommandName, raw?: unknown) => channels.get(commandChannel(name))!({}, raw) };
  }

  it('registers exactly the contract channels, matching what the preload invokes', () => {
    const { channels } = setup();
    const ipc = fakeIpcRenderer();
    exerciseApi(createApi(ipc as never));
    expect([...channels.keys()].sort()).toEqual(ipc.invoke.mock.calls.map((call) => call[0]).sort());
  });

  it('has a validator for every command', () => {
    expect(Object.keys(validators).sort()).toEqual([...COMMAND_NAMES].sort());
  });

  it('routes a valid call to its handler', async () => {
    const { invoke, calls } = setup();
    await expect(invoke('meetings.get', 'm1')).resolves.toBe('meetings.get ok');
    await expect(invoke('session.start', undefined)).resolves.toBe('session.start ok');
    await invoke('session.start', { title: 'Standup', scenario: 'hybrid', sourceLang: 'auto', keyterms: ['Kubernetes'], extra: 'dropped' });
    await invoke('speaker.rename', { meetingId: 'm', speakerKey: 'ch1:0', displayName: null });
    expect(calls).toEqual([
      ['meetings.get', 'm1'],
      ['session.start', {}],
      ['session.start', { title: 'Standup', scenario: 'hybrid', sourceLang: 'auto', keyterms: ['Kubernetes'] }],
      ['speaker.rename', { meetingId: 'm', speakerKey: 'ch1:0', displayName: null }],
    ]);
  });

  it.each<[CommandName, unknown]>([
    ['meetings.get', undefined],
    ['meetings.get', { id: 'm1' }],
    ['meetings.delete', ''],
    ['session.stop', 'unexpected'],
    ['session.start', { scenario: 'underwater' }],
    ['session.start', { sourceLang: 'English please' }],
    ['session.start', { keyterms: 'Kubernetes' }],
    ['speaker.rename', { meetingId: 'm', speakerKey: 'ch1:0' }],
    ['speaker.rename', { meetingId: 'm', displayName: 'Sarah' }],
    ['settings.set', 'keepRawAudio'],
    ['settings.set', { providerKeys: 'sk-123' }],
    ['system.openPrivacySettings', 'camera'],
    ['meetings.rename', 'Standup'],
    ['meetings.rename', { title: 'Standup' }],
    ['meetings.rename', { meetingId: 'm' }],
    ['meetings.rename', { meetingId: 'm', title: 42 }],
    ['meetings.rename', { meetingId: 'm', title: 'x'.repeat(121) }],
    ['meetings.rename', { meetingId: 'm', title: 'two\nlines' }],
  ])('rejects a malformed %s request (%j) before the handler runs', async (name, raw) => {
    const { invoke, calls } = setup();
    await expect(invoke(name, raw)).rejects.toThrow('Invalid request');
    expect(calls).toEqual([]);
  });

  it('refuses every command from an untrusted sender', async () => {
    const { invoke, calls } = setup(false);
    for (const name of COMMAND_NAMES) await expect(invoke(name, 'm1')).rejects.toThrow('Forbidden');
    expect(calls).toEqual([]);
  });
});
