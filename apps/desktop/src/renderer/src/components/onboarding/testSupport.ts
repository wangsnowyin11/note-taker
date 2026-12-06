/** Fakes for tests of anything that uses setup status or input levels (M4-A). */
import { vi } from 'vitest';
import type { AudioState, CaptureTestResult, NoteTakerApi, SetupItem, SetupStatus, SetupView, SoundCheckState } from '@shared/index';

const ITEMS: SetupItem[] = [
  { id: 'capture', label: 'Audio capture', state: 'ready', text: 'Installed.', step: 'permissions' },
  { id: 'microphone', label: 'Microphone', state: 'ready', text: 'Note Taker is allowed to use the microphone.', step: 'permissions' },
  { id: 'system-audio', label: 'Sound from this Mac', state: 'ready', text: 'Working: sound played on this Mac was captured.', step: 'permissions' },
  { id: 'speech', label: 'Speech service', state: 'ready', text: 'Deepgram accepted your key.', step: 'speech' },
  { id: 'claude', label: 'Translation and summaries', state: 'ready', text: 'On. Claude answers through your Claude subscription.', step: 'claude' },
];

/** A status where everything is ready; `items` replaces single lines by id. */
export function fakeSetupStatus(overrides: Partial<Omit<SetupStatus, 'items'>> & { items?: Partial<Record<SetupItem['id'], Partial<SetupItem>>> } = {}): SetupStatus {
  const { items: itemOverrides, ...rest } = overrides;
  const items = ITEMS.map((item) => ({ ...item, ...(itemOverrides?.[item.id] ?? {}) }));
  const blocked = (id: SetupItem['id']): boolean => ['problem', 'not-set-up'].includes(items.find((item) => item.id === id)!.state);
  return {
    checkedAt: 1,
    capture: { helperPresent: true, recording: false },
    microphone: 'granted',
    systemAudio: { permission: 'granted', heardAt: 1 },
    speech: { provider: 'deepgram', label: 'Deepgram', needsKey: true, keyStored: true, verification: { provider: 'deepgram', ok: true, at: 1 } },
    claude: { status: { backend: 'claude-subscription', state: 'ready', error: null, model: 'test-model' }, lastOkAt: 1, fake: false },
    items,
    canStart: !blocked('capture') && !blocked('microphone') && !blocked('speech'),
    complete: items.every((item) => item.state === 'ready'),
    ...rest,
  };
}

export function fakeSetupView(overrides: Partial<SetupView> = {}): SetupView {
  return {
    status: fakeSetupStatus(),
    onboarding: { step: 'welcome', finishedAt: 1, closedAt: null },
    autoShow: false,
    claudeSignInCommand: "'/Applications/Note Taker.app/claude' auth login",
    ...overrides,
  };
}

/** The `setup` and `audio` groups of the API: everything set up, nothing capturing. Spread into a fake `NoteTakerApi`. */
export function fakeSetupApi(view: SetupView = fakeSetupView()): Pick<NoteTakerApi, 'setup' | 'audio'> {
  const check: SoundCheckState = { running: false, meetingId: null, sample: null, sampleText: null, durationMs: 0, error: null };
  return {
    setup: {
      getStatus: vi.fn(async () => view),
      setProgress: vi.fn(async () => view),
      testCapture: vi.fn(async (): Promise<CaptureTestResult> => ({ microphone: { outcome: 'captured', peak: 0.2 }, systemAudio: null, error: null, view })),
      verifySpeech: vi.fn(async () => view),
      soundCheck: vi.fn(async () => check),
      copySignInCommand: vi.fn(async () => undefined),
    },
    audio: { getState: vi.fn(async (): Promise<AudioState> => ({ levels: null, hint: null })) },
  };
}
