import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import {
  APP_EVENT_TYPES,
  COMMAND_NAMES,
  LLM_BACKEND_IDS,
  LLM_BACKENDS,
  LLM_ERROR_CODES,
  commandChannel,
  IPC_EVENT_CHANNEL,
  IPC_MENU_CHANNEL,
  IPC_UI_CHANNEL,
  UI_EVENT_TYPES,
  DEFAULT_HOTKEYS,
  DEFAULT_SETTINGS,
  HOTKEY_ACTIONS,
  HOTKEY_INFO,
  MENU_ACTIONS,
  validateHotkeys,
  STT_PROVIDER_IDS,
  STT_PROVIDERS,
  type AppEvent,
  type AppEventOf,
  type AppEventType,
  type CommandMap,
  type CommandName,
  type CommandReq,
  type CommandRes,
  type KeyPointsSnapshot,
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
    | 'translation.failed'
    | 'turn.displayLang'
    | 'translation.progress'
    | 'explain.delta'
    | 'ask.delta'
    | 'assistant.failed'
    | 'keypoints.updated'
    // M3-H
    | 'keypoints.status'
    | 'keypoints.failed'
    | 'catchup.started'
    | 'catchup.delta'
    | 'catchup.failed'
    | 'speaker.selfChanged' // M4 "this is me"
  >
>();

// Only the SessionController emits session.state; pipelines and logs cannot.
// meeting.renamed comes only from the meetings.rename command.
// translation.failed, turn.displayLang and translation.progress come only from the translation service (M2-F).
assertType<
  Equal<
    Exclude<AppEvent, TranscriptEvent>['type'],
    | 'session.state'
    | 'meeting.renamed'
    | 'translation.failed'
    | 'turn.displayLang'
    | 'translation.progress'
    // M3-H: only the insights service emits these.
    | 'keypoints.status'
    | 'keypoints.failed'
    | 'catchup.started'
    | 'catchup.delta'
    | 'catchup.failed'
    | 'speaker.selfChanged' // M4: only the speaker.setSelf command emits it
    | 'explain.delta'
    | 'ask.delta'
    | 'assistant.failed'
  >
>();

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
assertType<Equal<keyof NoteTakerApi, 'session' | 'speakers' | 'meetings' | 'settings' | 'events' | 'system' | 'menu' | 'translation' | 'llm' | 'overlay' | 'hotkeys' | 'ui' | 'insights' | 'assistant' | 'bookmarks' | 'notes' | 'search' | 'glossary' | /* M4-A */ 'setup' | 'audio'>>();
// M4-A.
assertType<Equal<NoteTakerApi['setup']['getStatus'], Method<'setup.getStatus'>>>();
assertType<Equal<NoteTakerApi['setup']['setProgress'], Method<'setup.setProgress'>>>();
assertType<Equal<NoteTakerApi['setup']['testCapture'], Method<'setup.testCapture'>>>();
assertType<Equal<NoteTakerApi['setup']['verifySpeech'], Method<'setup.verifySpeech'>>>();
assertType<Equal<NoteTakerApi['setup']['soundCheck'], Method<'setup.soundCheck'>>>();
assertType<Equal<NoteTakerApi['setup']['copySignInCommand'], Method<'setup.copySignInCommand'>>>();
assertType<Equal<NoteTakerApi['audio']['getState'], Method<'audio.getState'>>>();
// M3 "After the meeting".
assertType<Equal<NoteTakerApi['notes']['generate'], Method<'notes.generate'>>>();
assertType<Equal<NoteTakerApi['notes']['export'], Method<'notes.export'>>>();
assertType<Equal<NoteTakerApi['search']['meetings'], Method<'meetings.search'>>>();
assertType<Equal<NoteTakerApi['bookmarks']['update'], Method<'bookmarks.update'>>>();
assertType<Equal<NoteTakerApi['translation']['request'], Method<'translation.request'>>>();
assertType<Equal<NoteTakerApi['translation']['setDisplayLang'], Method<'turn.setDisplayLang'>>>();
assertType<Equal<NoteTakerApi['translation']['translateAll'], Method<'translation.translateAll'>>>();
assertType<Equal<NoteTakerApi['translation']['cancelAll'], Method<'translation.cancelAll'>>>();
assertType<Equal<NoteTakerApi['llm']['getStatus'], Method<'llm.getStatus'>>>();
assertType<Equal<NoteTakerApi['llm']['test'], Method<'llm.test'>>>();
// Translation always names its target language; the source is the turn's own (never part of a request).
assertType<Equal<CommandReq<'translation.request'>['targetLang'], LangCode>>();
assertType<Equal<CommandReq<'translation.translateAll'>['targetLang'], LangCode>>();
assertType<Equal<AppEventOf<'translation.failed'>['lang'], LangCode>>();
// The Claude connection is a closed choice, and the status never carries a credential.
assertType<Equal<SettingsView['settings']['llmBackend'], 'claude-subscription' | 'anthropic-api'>>();
assertType<Equal<keyof CommandRes<'llm.getStatus'>, 'backend' | 'state' | 'error' | 'model'>>();
// Workstream G.
assertType<Equal<NoteTakerApi['overlay']['setVisible'], Method<'overlay.setVisible'>>>();
assertType<Equal<NoteTakerApi['overlay']['expand'], Method<'overlay.expand'>>>();
assertType<Equal<NoteTakerApi['hotkeys']['getStatus'], Method<'hotkeys.getStatus'>>>();
assertType<Equal<(typeof UI_EVENT_TYPES)[number], UiEvent['type']>>();
assertType<Equal<NoteTakerApi['system']['openPrivacySettings'], Method<'system.openPrivacySettings'>>>();
assertType<Equal<MenuAction, (typeof MENU_ACTIONS)[number]>>();

// M3-H: key points and "Catch me up".
assertType<Equal<NoteTakerApi['insights']['openKeyPoints'], Method<'keypoints.open'>>>();
assertType<Equal<NoteTakerApi['insights']['closeKeyPoints'], Method<'keypoints.close'>>>();
assertType<Equal<NoteTakerApi['insights']['refreshKeyPoints'], Method<'keypoints.refresh'>>>();
assertType<Equal<NoteTakerApi['insights']['catchUp'], Method<'catchup.request'>>>();
assertType<Equal<NoteTakerApi['insights']['cancelCatchUp'], Method<'catchup.cancel'>>>();
assertType<Equal<NoteTakerApi['insights']['setOverlayCardHeight'], Method<'overlay.setCardHeight'>>>();
// Summaries say which language they are written in, and every line names its source sentences.
assertType<Equal<AppEventOf<'keypoints.updated'>['lang'], LangCode>>();
assertType<Equal<AppEventOf<'catchup.delta'>['lang'], LangCode>>();
assertType<Equal<AppEventOf<'catchup.delta'>['bullets'][number]['sourceUtteranceIds'], string[]>>();
assertType<Equal<NonNullable<MeetingDetail['keyPoints']>['lang'], LangCode>>();
assertType<Equal<CommandRes<'keypoints.open'>, KeyPointsSnapshot | null>>();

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
        case 'translation.failed':
          return event.error.code;
        case 'turn.displayLang':
          return event.displayLang;
        case 'translation.progress':
          return event.state;
        case 'explain.delta':
        case 'ask.delta':
          return event.delta;
        case 'assistant.failed':
          return event.error.code;
        case 'speaker.selfChanged':
          return String(event.speakerKey);
        case 'keypoints.updated':
          return String(event.updatedAt);
        case 'keypoints.status':
          return event.state;
        case 'keypoints.failed':
          return event.error.code;
        case 'catchup.started':
          return event.requestId;
        case 'catchup.delta':
          return String(event.bullets.length);
        case 'catchup.failed':
          return event.error.code;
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
  void api.translation.request({ meetingId: 'm', turnId: 't', targetLang: 'zh-Hans' });
  void api.translation.setDisplayLang({ meetingId: 'm', turnIds: ['t'], displayLang: 'preferred', targetLang: 'zh-Hans' });
  void api.translation.translateAll({ meetingId: 'm', targetLang: 'zh-Hans' });
  void api.translation.cancelAll('m');
  void api.llm.getStatus();
  void api.llm.test();
  void api.assistant.explain({ requestId: 'r1', meetingId: 'm', utteranceId: 'u', targetLang: 'zh-Hans' });
  void api.assistant.ask({ requestId: 'r2', meetingId: 'm', question: 'What was decided?', targetLang: 'zh-Hans' });
  void api.assistant.cancel('r1');
  void api.assistant.askHistory('m');
  void api.bookmarks.add();
  void api.bookmarks.update({ meetingId: 'm', id: 1, label: 'x' });
  void api.bookmarks.remove({ meetingId: 'm', id: 1 });
  void api.notes.get('m');
  void api.notes.generate({ meetingId: 'm', lang: 'zh-Hans' });
  void api.notes.cancel({ meetingId: 'm', lang: 'zh-Hans' });
  void api.notes.copy({ meetingId: 'm', lang: 'zh-Hans', includeTranscript: false });
  void api.notes.export({ meetingId: 'm', lang: null, includeTranscript: true });
  void api.search.meetings({ query: 'vendor' });
  // M4-A
  void api.setup.getStatus();
  void api.setup.setProgress({ step: 'speech' });
  void api.setup.testCapture({ systemAudio: true });
  void api.setup.verifySpeech();
  void api.setup.soundCheck('start');
  void api.setup.copySignInCommand();
  void api.audio.getState();
  void api.overlay.getState();
  void api.overlay.setVisible(true);
  void api.overlay.expand();
  void api.overlay.setInteractive(true);
  void api.hotkeys.getStatus();
  void api.hotkeys.setSuspended(true);
  void api.overlay.showMainWindow('settings');
  // M3-H
  void api.insights.openKeyPoints('m');
  void api.insights.closeKeyPoints('m');
  void api.insights.refreshKeyPoints('m');
  void api.insights.setKeyPointsView({ meetingId: 'm', view: 'meeting' }); // M4
  void api.insights.catchUp({ meetingId: 'm' });
  void api.insights.cancelCatchUp('m');
  void api.insights.setOverlayCardHeight(150);
  // M4 glossary and "this is me"
  void api.glossary.get();
  void api.glossary.add({ term: 'ARR', note: 'annual recurring revenue' });
  void api.glossary.update({ id: 'g1', term: 'ARR', note: '' });
  void api.glossary.remove('g1');
  void api.glossary.import({ text: 'ARR', mode: 'add' });
  void api.speakers.setSelf({ meetingId: 'm', speakerKey: 'ch0:1', isSelf: true });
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
        'overlay.showMainWindow',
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
        'translation.request',
        'translation.setDisplayLang',
        'translation.translateAll',
        'translation.cancelAll',
        'llm.getStatus',
        'llm.test',
        'assistant.explain',
        'assistant.ask',
        'assistant.cancel',
        'assistant.askHistory',
        // M3-H
        'insights.openKeyPoints',
        'insights.closeKeyPoints',
        'insights.refreshKeyPoints',
        'insights.setKeyPointsView', // M4
        'insights.catchUp',
        'insights.cancelCatchUp',
        'insights.setOverlayCardHeight',
        'bookmarks.add',
        'bookmarks.update',
        'bookmarks.remove',
        'notes.get',
        'notes.generate',
        'notes.cancel',
        'notes.copy',
        'notes.export',
        'search.meetings',
        // M4-A
        'setup.getStatus',
        'setup.setProgress',
        'setup.testCapture',
        'setup.verifySpeech',
        'setup.soundCheck',
        'setup.copySignInCommand',
        'audio.getState',
        // M4 glossary and "this is me"
        'glossary.get',
        'glossary.add',
        'glossary.update',
        'glossary.remove',
        'glossary.import',
        'speakers.setSelf',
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
    expect(validators['window.showMain']('settings')).toBe('settings');
    expect(validators['window.showMain']('live')).toBe('live');
    expect(() => validators['window.showMain']('meetings')).toThrow('Invalid request');
  });

  it('accepts only the known privacy panes', () => {
    expect(validators['system.openPrivacySettings']('microphone')).toBe('microphone');
    expect(validators['system.openPrivacySettings']('system-audio')).toBe('system-audio');
    expect(() => validators['system.openPrivacySettings']('x-apple.systempreferences:anything')).toThrow('Invalid request');
    expect(() => validators['system.openPrivacySettings'](undefined)).toThrow('Invalid request');
  });
});

describe('translation commands (M2-F)', () => {
  it('lists the Claude backends and their error codes for the UI', () => {
    expect(Object.keys(LLM_BACKENDS).sort()).toEqual([...LLM_BACKEND_IDS].sort());
    expect(DEFAULT_SETTINGS.llmBackend).toBe('claude-subscription');
    expect(LLM_BACKENDS['claude-subscription'].needsKey).toBe(false);
    expect(LLM_BACKENDS['anthropic-api'].needsKey).toBe(true);
    expect(new Set(LLM_ERROR_CODES).size).toBe(LLM_ERROR_CODES.length);
    expect(LLM_ERROR_CODES).toEqual(expect.arrayContaining(['not-logged-in', 'usage-limit']));
  });

  it('validates translation.request: ids, a language code, a known reason', () => {
    const validate = validators['translation.request'];
    expect(validate({ meetingId: 'm', turnId: 't', targetLang: 'zh-Hans', extra: 1 })).toEqual({ meetingId: 'm', turnId: 't', targetLang: 'zh-Hans' });
    expect(validate({ meetingId: 'm', turnId: 't', targetLang: 'de', reason: 'retry' }).reason).toBe('retry');
    expect(() => validate({ meetingId: 'm', turnId: 't' })).toThrow('Invalid request');
    expect(() => validate({ meetingId: 'm', turnId: 't', targetLang: 'Chinese please' })).toThrow('Invalid request');
    expect(() => validate({ meetingId: 'm', turnId: 't', targetLang: 'de', reason: 'because' })).toThrow('Invalid request');
  });

  it('validates turn.setDisplayLang: a target language is required to show a translation, not to go back', () => {
    const validate = validators['turn.setDisplayLang'];
    expect(validate({ meetingId: 'm', turnIds: ['a', 'b'], displayLang: 'source' })).toEqual({ meetingId: 'm', turnIds: ['a', 'b'], displayLang: 'source' });
    expect(validate({ meetingId: 'm', turnIds: ['a'], displayLang: 'preferred', targetLang: 'ja' }).targetLang).toBe('ja');
    expect(() => validate({ meetingId: 'm', turnIds: ['a'], displayLang: 'preferred' })).toThrow('Invalid request');
    expect(() => validate({ meetingId: 'm', turnIds: [], displayLang: 'source' })).toThrow('Invalid request');
    expect(() => validate({ meetingId: 'm', turnIds: 'a', displayLang: 'source' })).toThrow('Invalid request');
    expect(() => validate({ meetingId: 'm', turnIds: ['a'], displayLang: 'both' })).toThrow('Invalid request');
    expect(() => validate({ meetingId: 'm', turnIds: ['a', ''], displayLang: 'source' })).toThrow('Invalid request');
  });

  it('validates translation.translateAll, translation.cancelAll and the argument-free llm commands', () => {
    expect(validators['translation.translateAll']({ meetingId: 'm', targetLang: 'zh-Hans' })).toEqual({ meetingId: 'm', targetLang: 'zh-Hans' });
    expect(() => validators['translation.translateAll']({ meetingId: 'm' })).toThrow('Invalid request');
    expect(validators['translation.cancelAll']('m')).toBe('m');
    expect(() => validators['translation.cancelAll']({ meetingId: 'm' })).toThrow('Invalid request');
    expect(() => validators['llm.test']('now')).toThrow('Invalid request');
    expect(validators['llm.getStatus'](undefined)).toBeUndefined();
  });
});

describe('assistant commands (M3: Explain and Ask)', () => {
  it('validates assistant.explain: ids, a language, and a selection that is a phrase', () => {
    const validate = validators['assistant.explain'];
    const base = { requestId: 'r', meetingId: 'm', utteranceId: 'u', targetLang: 'zh-Hans' };
    expect(validate({ ...base, extra: 1 })).toEqual(base);
    expect(validate({ ...base, selection: '  flying   blind ' })).toEqual({ ...base, selection: 'flying blind' });
    expect(validate({ ...base, selection: '   ' })).toEqual(base);
    expect(() => validate({ ...base, selection: 'x'.repeat(201) })).toThrow('Invalid request');
    expect(() => validate({ ...base, selection: 42 })).toThrow('Invalid request');
    expect(() => validate({ ...base, targetLang: 'Chinese' })).toThrow('Invalid request');
    expect(() => validate({ ...base, utteranceId: '' })).toThrow('Invalid request');
  });

  it('validates assistant.ask: a question of 1 to 500 characters, trimmed', () => {
    const validate = validators['assistant.ask'];
    const base = { requestId: 'r', meetingId: 'm', targetLang: 'zh-Hans' };
    expect(validate({ ...base, question: '  What did David   say? ' })).toEqual({ ...base, question: 'What did David say?' });
    expect(() => validate({ ...base, question: '   ' })).toThrow('Invalid request');
    expect(() => validate({ ...base, question: 'x'.repeat(501) })).toThrow('Invalid request');
    expect(() => validate({ ...base })).toThrow('Invalid request');
    expect(validators['assistant.cancel']('r')).toBe('r');
    expect(validators['assistant.askHistory']('m')).toBe('m');
    expect(() => validators['assistant.askHistory'](undefined)).toThrow('Invalid request');
  });
});

describe('key points and catch-up commands (M3-H)', () => {
  it('validates the meeting id of the key-points commands and of catchup.cancel', () => {
    for (const name of ['keypoints.open', 'keypoints.close', 'keypoints.refresh', 'catchup.cancel'] as const) {
      expect(validators[name]('m1')).toBe('m1');
      expect(() => validators[name]('')).toThrow(/Invalid request/);
      expect(() => validators[name]({ meetingId: 'm1' })).toThrow(/Invalid request/);
    }
  });

  it('M4: validates keypoints.setView: a meeting and one of the two views', () => {
    const validate = validators['keypoints.setView'];
    expect(validate({ meetingId: 'm1', view: 'meeting', extra: 1 })).toEqual({ meetingId: 'm1', view: 'meeting' });
    expect(validate({ meetingId: 'm1', view: 'preferred' })).toEqual({ meetingId: 'm1', view: 'preferred' });
    for (const bad of [{ meetingId: 'm1' }, { meetingId: 'm1', view: 'en' }, { view: 'meeting' }, 'm1']) expect(() => validate(bad)).toThrow(/Invalid request/);
  });

  it('validates catchup.request: a meeting, and optionally 1 to 5 whole minutes', () => {
    const validate = validators['catchup.request'];
    expect(validate({ meetingId: 'm1' })).toEqual({ meetingId: 'm1' });
    expect(validate({ meetingId: 'm1', minutes: 5, extra: 'dropped' })).toEqual({ meetingId: 'm1', minutes: 5 });
    for (const minutes of [0, 6, 2.5, '2', null]) expect(() => validate({ meetingId: 'm1', minutes })).toThrow(/minutes/);
    expect(() => validate({ minutes: 2 })).toThrow(/meetingId/);
    expect(() => validate('m1')).toThrow(/Invalid request/);
  });

  it('validates overlay.setCardHeight: a height in pixels within the limit, rounded', () => {
    const validate = validators['overlay.setCardHeight'];
    expect(validate(0)).toBe(0);
    expect(validate(149.6)).toBe(150);
    for (const bad of [-1, 401, Number.NaN, '150', undefined]) expect(() => validate(bad)).toThrow(/height/);
  });

  it('has a hotkey for catch-up with a default that passes validation, and settings with safe defaults', () => {
    expect(HOTKEY_ACTIONS).toContain('catchUp');
    expect(HOTKEY_INFO.catchUp.available).toBe(true);
    expect(validateHotkeys(DEFAULT_HOTKEYS)).toEqual({ ok: true, hotkeys: DEFAULT_HOTKEYS });
    // Cost rule: summarizing in the background is opt-in.
    expect(DEFAULT_SETTINGS.keyPointsBackground).toBe(false);
    expect(DEFAULT_SETTINGS.catchUpMinutes).toBe(2);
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
    return { channels, calls, invoke: (name: CommandName, raw?: unknown) => channels.get(commandChannel(name))!({ sender: { id: 7 } }, raw) };
  }

  it('registers exactly the contract channels, matching what the preload invokes', () => {
    const { channels } = setup();
    const ipc = fakeIpcRenderer();
    exerciseApi(createApi(ipc as never));
    expect([...channels.keys()].sort()).toEqual(ipc.invoke.mock.calls.map((call) => call[0]).sort());
  });

  it('tells a handler which page called, so a page-bound request can end with that page', async () => {
    const channels = new Map<string, Invoke>();
    const seen: unknown[] = [];
    const handlers = Object.fromEntries(COMMAND_NAMES.map((name) => [name, (_req: unknown, context: unknown) => void seen.push(context)])) as unknown as CommandHandlers;
    registerCommandHandlers({ handle: (channel: string, fn: Invoke) => void channels.set(channel, fn) } as never, handlers, () => true);
    await channels.get(commandChannel('hotkeys.setSuspended'))!({ sender: { id: 42 } }, true);
    expect(seen).toEqual([{ senderId: 42 }]);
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

describe('setup and input-level commands (M4-A)', () => {
  it('validates setup.setProgress: a known step and plain switches; unknown fields are dropped', () => {
    const validate = validators['setup.setProgress'];
    expect(validate({ step: 'speech' })).toEqual({ step: 'speech' });
    expect(validate({ finished: true, closed: false, extra: 1 })).toEqual({ finished: true });
    expect(validate({ restart: true })).toEqual({ restart: true });
    expect(validate({})).toEqual({});
    expect(() => validate({ step: 'payment' })).toThrow(/unknown onboarding step/);
    expect(() => validate({ finished: 'yes' })).toThrow(/finished/);
    expect(() => validate('done')).toThrow(/Invalid request/);
  });

  it('validates setup.testCapture and setup.soundCheck; the others take no argument', () => {
    expect(validators['setup.testCapture']({ systemAudio: true, seconds: 900 })).toEqual({ systemAudio: true });
    expect(() => validators['setup.testCapture']({})).toThrow(/systemAudio/);
    expect(validators['setup.soundCheck']('start')).toBe('start');
    expect(validators['setup.soundCheck']('stop')).toBe('stop');
    expect(() => validators['setup.soundCheck']('loop')).toThrow(/unknown sound-check action/);
    for (const name of ['setup.getStatus', 'setup.verifySpeech', 'setup.copySignInCommand', 'audio.getState'] as const) {
      expect(validators[name](undefined)).toBeUndefined();
      expect(() => validators[name]({ command: 'rm -rf' })).toThrow(/no argument/);
    }
  });

  it('delivers levels, the hint and setup changes on the ui channel; the menu can open setup', () => {
    const ipc = fakeIpcRenderer();
    const api = createApi(ipc as never);
    const seen: UiEvent[] = [];
    api.ui.subscribe((event) => seen.push(event));
    const levels: UiEvent = { type: 'audio.levels', meetingId: 'm1', channels: [{ channel: 0, peak: 0.2, flat: false }] };
    const hint: UiEvent = { type: 'audio.hint', hint: { code: 'mic-zeros', meetingId: 'm1' } };
    ipc.send(IPC_UI_CHANNEL, levels);
    ipc.send(IPC_UI_CHANNEL, hint);
    ipc.send(IPC_UI_CHANNEL, { type: 'audio.raw', pcm: 'never' });
    expect(seen).toEqual([levels, hint]);
    expect(UI_EVENT_TYPES).toEqual(expect.arrayContaining(['audio.levels', 'audio.hint', 'setup.changed']));
    expect(MENU_ACTIONS).toContain('open-onboarding');
  });
});
