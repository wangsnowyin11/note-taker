/**
 * THE description of what is ready (M4-A): one pure function from what the
 * main process can observe to a `SetupStatus`. Onboarding, the Setup summary in
 * Settings and the error banners all show its result, so they cannot disagree.
 *
 * It never claims more than was observed. In particular, system audio counts as
 * `ready` only after sound was actually captured: macOS has no public way to
 * read that permission, and capture without it looks exactly like capture on a
 * silent Mac (docs/m0/audio-capture-findings.md).
 */
import type { LlmStatus } from '@shared/llm';
import { STT_PROVIDERS, type LlmBackendId, type SttProviderId } from '@shared/settings';
import type { PermissionState, SetupItem, SetupStatus, SpeechVerification } from '@shared/setup';

export type SetupInputs = {
  now: number;
  /** The native capture helper exists on disk. */
  helperPresent: boolean;
  /** Development: audio comes from a recording (`NOTE_TAKER_AUDIO_FILE`). */
  recording: boolean;
  microphone: PermissionState;
  systemAudioPermission: PermissionState;
  /** Last time system audio was actually captured. */
  systemAudioHeardAt: number | null;
  provider: SttProviderId;
  keyStored: boolean;
  /** The last check of the stored key of `provider`; null when it was never checked or the key changed since. */
  speechVerification: SpeechVerification | null;
  llm: LlmStatus;
  /** Development: the fake Claude backend answers. */
  llmFake: boolean;
  /** The last successful request, and through which connection. */
  claudeLastOk: { backend: LlmBackendId; at: number } | null;
};

export function buildSetupStatus(input: SetupInputs): SetupStatus {
  const providerInfo = STT_PROVIDERS[input.provider];
  const verification = input.speechVerification?.provider === input.provider ? input.speechVerification : null;
  const lastOkAt = input.claudeLastOk?.backend === input.llm.backend ? input.claudeLastOk.at : null;

  const items: SetupItem[] = [
    captureItem(input),
    microphoneItem(input),
    systemAudioItem(input),
    speechItem(input, verification),
    claudeItem(input, lastOkAt),
  ];
  const state = (id: SetupItem['id']): SetupItem['state'] => items.find((item) => item.id === id)!.state;
  const blocked = (id: SetupItem['id']): boolean => state(id) === 'problem' || state(id) === 'not-set-up';

  return {
    checkedAt: input.now,
    capture: { helperPresent: input.helperPresent, recording: input.recording },
    microphone: input.recording ? 'not-needed' : input.microphone,
    systemAudio: { permission: input.recording ? 'not-needed' : input.systemAudioPermission, heardAt: input.systemAudioHeardAt },
    speech: {
      provider: input.provider,
      label: providerInfo.label,
      needsKey: providerInfo.needsKey,
      keyStored: input.keyStored,
      verification,
    },
    claude: { status: input.llm, lastOkAt, fake: input.llmFake },
    items,
    // Captions need capture, the microphone and a speech service. An undecided permission does not
    // block: Start is what makes macOS ask. System audio and Claude are not needed for a first caption.
    canStart: state('capture') !== 'problem' && state('microphone') !== 'problem' && !blocked('speech'),
    complete: items.every((item) => item.state === 'ready'),
  };
}

function captureItem(input: SetupInputs): SetupItem {
  const base = { id: 'capture' as const, label: 'Audio capture', step: 'permissions' as const };
  // Shown to the user only when it is a problem (the screens leave it out otherwise: nobody can act on "installed").
  if (input.recording) return { ...base, state: 'demo', text: 'Sound comes from a recording instead of the microphone (development run).' };
  if (input.helperPresent) return { ...base, state: 'ready', text: 'Installed.' };
  return { ...base, state: 'problem', text: 'This copy of Note Taker is incomplete and cannot listen. Please install the app again.' };
}

function microphoneItem(input: SetupInputs): SetupItem {
  const base = { id: 'microphone' as const, label: 'Microphone', step: 'permissions' as const };
  if (input.recording) return { ...base, state: 'demo', text: 'Not used: audio comes from a recording (development run).' };
  switch (input.microphone) {
    case 'granted':
    case 'not-needed':
      return { ...base, state: 'ready', text: 'Note Taker is allowed to use the microphone.' };
    case 'denied':
      return { ...base, state: 'problem', text: 'Note Taker is not allowed to use the microphone. Turn it on in System Settings > Privacy & Security > Microphone.' };
    case 'undetermined':
      return { ...base, state: 'not-set-up', text: 'Not asked yet. Your Mac asks the first time Note Taker listens.' };
    default:
      return { ...base, state: 'unverified', text: 'This system does not say whether the microphone is allowed. A test shows whether it works.' };
  }
}

function systemAudioItem(input: SetupInputs): SetupItem {
  const base = { id: 'system-audio' as const, label: 'Sound from this Mac', step: 'permissions' as const };
  if (input.recording) return { ...base, state: 'demo', text: 'Not used: audio comes from a recording (development run).' };
  const permission = input.systemAudioPermission;
  if (permission === 'not-needed') return { ...base, state: 'ready', text: 'This system needs no permission to hear its own sound.' };
  // A denial reported now outweighs a capture that worked earlier: the permission can be taken away.
  if (permission === 'denied') {
    return {
      ...base,
      state: 'problem',
      text: 'Note Taker is not allowed to record system audio. Turn it on in System Settings > Privacy & Security > Screen & System Audio Recording, under "System Audio Recording Only".',
    };
  }
  if (input.systemAudioHeardAt !== null) return { ...base, state: 'ready', text: 'Working: sound played on this Mac was captured.' };
  if (permission === 'undetermined') return { ...base, state: 'not-set-up', text: 'Not asked yet. Your Mac asks the first time Note Taker listens to an online meeting.' };
  if (permission === 'granted') return { ...base, state: 'unverified', text: 'Allowed, but not tested yet. Press "Test sound" to see that sound really arrives.' };
  return { ...base, state: 'unverified', text: 'Not tested yet. Press "Test sound" to see that sound arrives.' };
}

function speechItem(input: SetupInputs, verification: SpeechVerification | null): SetupItem {
  const base = { id: 'speech' as const, label: 'Speech service', step: 'speech' as const };
  const info = STT_PROVIDERS[input.provider];
  if (!info.needsKey) {
    return { ...base, state: 'demo', text: 'Demo mode: prepared sample text, not what is really said. For a real meeting, add a speech service.' };
  }
  if (!input.keyStored) return { ...base, state: 'not-set-up', text: `No ${info.label} key is saved yet. Captions need one.` };
  if (!verification) return { ...base, state: 'unverified', text: `A ${info.label} key is saved. Press "Check the key" to see that it works.` };
  if (verification.ok) return { ...base, state: 'ready', text: `${info.label} accepted your key.` };
  // Only a refusal is a problem with the key; an unreachable service says nothing about it.
  return { ...base, state: verification.code === 'network' ? 'unverified' : 'problem', text: verification.message };
}

function claudeItem(input: SetupInputs, lastOkAt: number | null): SetupItem {
  const base = { id: 'claude' as const, label: 'Translation and summaries', step: 'claude' as const };
  const how = input.llm.backend === 'anthropic-api' ? 'your API key' : 'your Claude subscription';
  if (input.llmFake) return { ...base, state: 'demo', text: 'Demo mode: prepared answers instead of Claude (development run).' };
  const { state, error } = input.llm;
  if (state === 'ready') return { ...base, state: 'ready', text: `On. Claude answers through ${how}.` };
  if (state === 'error' && error) {
    if (error.code === 'not-logged-in') return { ...base, state: 'not-set-up', text: 'Not turned on yet: this Mac is not signed in to Claude. Captions work without it.' };
    if (error.code === 'no-api-key') return { ...base, state: 'not-set-up', text: 'Not turned on yet: no Claude API key is saved. Captions work without it.' };
    return { ...base, state: 'problem', text: error.message };
  }
  if (lastOkAt !== null) return { ...base, state: 'ready', text: `On. It worked the last time, through ${how}.` };
  return { ...base, state: 'unverified', text: 'Not turned on yet. Captions work without it; translation, summaries and notes need it.' };
}
