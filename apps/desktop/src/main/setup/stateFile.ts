/**
 * What setup remembers between runs (M4-A), in `setup-state.json` in the app's
 * data directory: where onboarding is, and what was last PROVEN to work. It
 * holds no setting and no secret; deleting it only makes onboarding show again.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isLlmBackendId, isSttProviderId, type LlmBackendId, type SttProviderId } from '@shared/settings';
import { isOnboardingStepId, type OnboardingProgress, type SpeechVerification } from '@shared/setup';

export type SetupState = {
  onboarding: OnboardingProgress;
  /** The last check of each provider's stored key. Dropped when that key is replaced or removed. */
  speechVerified: Partial<Record<SttProviderId, SpeechVerification>>;
  claudeLastOk: { backend: LlmBackendId; at: number } | null;
  systemAudioHeardAt: number | null;
  /** Throwaway meetings of sound checks that still have to be deleted (the app quit before it could). */
  soundCheckMeetings: string[];
};

export const INITIAL_SETUP_STATE: SetupState = {
  onboarding: { step: 'welcome', finishedAt: null, closedAt: null },
  speechVerified: {},
  claudeLastOk: null,
  systemAudioHeardAt: null,
  soundCheckMeetings: [],
};

const time = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null);

/** A state with only known fields and valid values; anything else falls back to the initial value. */
export function sanitizeSetupState(raw: unknown): SetupState {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const onboarding = obj.onboarding && typeof obj.onboarding === 'object' ? (obj.onboarding as Record<string, unknown>) : {};
  const speechVerified: SetupState['speechVerified'] = {};
  if (obj.speechVerified && typeof obj.speechVerified === 'object') {
    for (const [id, value] of Object.entries(obj.speechVerified as Record<string, unknown>)) {
      const v = value as Partial<Record<string, unknown>> | null;
      const at = time(v?.at);
      if (!isSttProviderId(id) || !v || at === null) continue;
      if (v.ok === true) speechVerified[id] = { provider: id, ok: true, at };
      else if (v.ok === false && (v.code === 'auth' || v.code === 'network' || v.code === 'failed') && typeof v.message === 'string') {
        speechVerified[id] = { provider: id, ok: false, code: v.code, message: v.message.slice(0, 500), at };
      }
    }
  }
  const lastOk = obj.claudeLastOk as { backend?: unknown; at?: unknown } | null | undefined;
  const lastOkAt = time(lastOk?.at);
  return {
    onboarding: {
      step: isOnboardingStepId(onboarding.step) ? onboarding.step : 'welcome',
      finishedAt: time(onboarding.finishedAt),
      closedAt: time(onboarding.closedAt),
    },
    speechVerified,
    claudeLastOk: lastOk && isLlmBackendId(lastOk.backend) && lastOkAt !== null ? { backend: lastOk.backend, at: lastOkAt } : null,
    systemAudioHeardAt: time(obj.systemAudioHeardAt),
    soundCheckMeetings: Array.isArray(obj.soundCheckMeetings) ? obj.soundCheckMeetings.filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 200) : [],
  };
}

export class SetupStateFile {
  private state: SetupState;

  constructor(private readonly file: string) {
    this.state = this.read();
  }

  get(): SetupState {
    return this.state;
  }

  update(change: (state: SetupState) => SetupState): SetupState {
    const next = sanitizeSetupState(change(this.state));
    if (JSON.stringify(next) === JSON.stringify(this.state)) return this.state;
    this.state = next;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify(next, null, 2));
      renameSync(tmp, this.file);
    } catch {
      // Not being able to remember progress must never stop the app; it is asked again next time.
    }
    return next;
  }

  private read(): SetupState {
    try {
      return sanitizeSetupState(JSON.parse(readFileSync(this.file, 'utf8')));
    } catch {
      return sanitizeSetupState(null);
    }
  }
}
