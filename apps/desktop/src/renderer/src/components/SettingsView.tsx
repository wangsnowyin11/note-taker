import { useEffect, useId, useRef, useState } from 'react';
import { GlossarySettings } from './GlossarySettings'; // M4
import {
  isLlmBackendId,
  isSttProviderId,
  LLM_BACKEND_IDS,
  LLM_BACKENDS,
  PROVIDER_KEY_ANTHROPIC,
  SCENARIOS,
  STT_PROVIDER_IDS,
  STT_PROVIDERS,
  sttProviderKeyId,
  type LlmBackendId,
  type LlmStatus,
  type NoteTakerApi,
  type ProviderKeyId,
  type SettingsPatch,
  type SettingsView as SettingsData,
  type OnboardingStepId,
  type SetupView,
} from '@shared/index';
import { SetupSummary } from './SetupSummary'; // M4-A
import { failureMessage } from '../lib/failures';
import { langLabel, PREFERRED_LANG_CHOICES, SOURCE_LANG_CHOICES, withCurrent } from '../lib/langs';
import { NotesSettings } from './NotesSettings';
import { HotkeySettings, OverlaySettings } from './OverlaySettings';
import { isKeyInUse, providerKeyIds, providerKeyLabel, providerKeyPurpose } from '../lib/providerKeys';
import { SCENARIO_LABELS } from './SessionBar';

type Props = {
  /** null while loading. */
  view: SettingsData | null;
  /** Applies a patch; rejects with a readable message when the main process refuses it. */
  onChange: (patch: SettingsPatch) => Promise<void>;
  onClose: () => void;
  /** The Claude connection's status and test. Without it the choice is shown but cannot be tested. */
  llm?: NoteTakerApi['llm'];
  /** M4-A: the Setup summary at the top. Without `onOpenSetup` it is not shown. */
  setup?: SetupView | null;
  onOpenSetup?: (step: OnboardingStepId | 'restart') => void;
  /** M4: the glossary commands. Without them the Glossary section is not shown. */
  glossary?: NoteTakerApi['glossary'];
};

export function SettingsView({ view, onChange, onClose, llm, glossary, setup, onOpenSetup }: Props): React.JSX.Element {
  const [error, setError] = useState<string | null>(null);
  const ids = { preferred: useId(), source: useId(), scenario: useId(), audio: useId(), audioHelp: useId(), provider: useId(), llm: useId() };

  const apply = (patch: SettingsPatch): Promise<void> =>
    onChange(patch).then(
      () => setError(null),
      (err: unknown) => {
        setError(failureMessage('Could not save the setting.', err));
        throw err;
      },
    );
  const applyQuietly = (patch: SettingsPatch): void => void apply(patch).catch(() => undefined);

  return (
    <section className="page" aria-labelledby="settings-title">
      <header className="page-head">
        <button type="button" className="button" onClick={onClose} aria-keyshortcuts="Escape">
          ‹ Back
        </button>
        <h1 id="settings-title">Settings</h1>
      </header>

      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {!view ? (
        <p className="muted">Loading…</p>
      ) : (
        <div className="settings">
          {/* ---- M4-A: what is ready, and the way back into guided setup ---- */}
          {onOpenSetup && <SetupSummary view={setup ?? null} onOpenSetup={onOpenSetup} />}
          {/* ---- end M4-A ---- */}
          <h2>Language</h2>
          <div className="field">
            <label htmlFor={ids.preferred}>My language</label>
            <select
              id={ids.preferred}
              value={view.settings.preferredLang}
              onChange={(e) => applyQuietly({ preferredLang: e.target.value })}
            >
              {withCurrent(PREFERRED_LANG_CHOICES, view.settings.preferredLang).map((code) => (
                <option key={code} value={code} lang={code}>
                  {langLabel(code)}
                </option>
              ))}
            </select>
            <p className="field-help">The language you read most easily. Translations and summaries will use it.</p>
          </div>
          <div className="field">
            <label htmlFor={ids.source}>Meeting language</label>
            <select
              id={ids.source}
              value={view.settings.meetingSourceLang}
              onChange={(e) => applyQuietly({ meetingSourceLang: e.target.value })}
            >
              {withCurrent(SOURCE_LANG_CHOICES, view.settings.meetingSourceLang).map((code) => (
                <option key={code} value={code}>
                  {langLabel(code)}
                </option>
              ))}
            </select>
            <p className="field-help">The language spoken in your meetings. More languages will be added later.</p>
          </div>

          <h2>Meetings</h2>
          <div className="field">
            <label htmlFor={ids.scenario}>Default meeting type</label>
            <select
              id={ids.scenario}
              value={view.settings.defaultScenario}
              onChange={(e) => applyQuietly({ defaultScenario: e.target.value as (typeof SCENARIOS)[number] })}
            >
              {SCENARIOS.map((scenario) => (
                <option key={scenario} value={scenario}>
                  {SCENARIO_LABELS[scenario].label}
                </option>
              ))}
            </select>
            <p className="field-help">{SCENARIO_LABELS[view.settings.defaultScenario].hint}</p>
          </div>
          <div className="field field-check">
            <input
              id={ids.audio}
              type="checkbox"
              checked={view.settings.keepRawAudio}
              aria-describedby={ids.audioHelp}
              onChange={(e) => applyQuietly({ keepRawAudio: e.target.checked })}
            />
            <label htmlFor={ids.audio}>Keep raw audio for debugging</label>
            <p id={ids.audioHelp} className="field-help">
              Off by default. When on, each meeting's audio is saved on this Mac and deleted together with the meeting.
            </p>
          </div>

          {/* ---- M3-H: key points and "Catch me up" ---- */}
          <h2>Key points and Catch me up</h2>
          <div className="field field-check">
            <input
              id={`${ids.audio}-kp`}
              type="checkbox"
              checked={view.settings.keyPointsBackground}
              aria-describedby={`${ids.audio}-kp-help`}
              onChange={(e) => applyQuietly({ keyPointsBackground: e.target.checked })}
            />
            <label htmlFor={`${ids.audio}-kp`}>Keep key points updated in the background</label>
            <p id={`${ids.audio}-kp-help`} className="field-help">
              Off by default: key points are then made only while the key-points panel is open, and catch up when you open it. When on, every
              meeting is summarized about once a minute even with the panel closed, which uses more of your Claude plan.
            </p>
          </div>
          <div className="field">
            <label htmlFor={`${ids.audio}-cu`}>Catch me up covers</label>
            <select
              id={`${ids.audio}-cu`}
              value={view.settings.catchUpMinutes}
              onChange={(e) => applyQuietly({ catchUpMinutes: Number(e.target.value) })}
            >
              {[1, 2, 3, 4, 5].map((minutes) => (
                <option key={minutes} value={minutes}>
                  the last {minutes === 1 ? 'minute' : `${minutes} minutes`}
                </option>
              ))}
            </select>
            <p className="field-help">How far back the summary looks when you press Catch me up.</p>
          </div>
          {/* ---- end M3-H ---- */}

          {/* ---- M2 workstream G: overlay and global hotkeys ---- */}
          <OverlaySettings view={view} onChange={apply} />
          <HotkeySettings view={view} onChange={apply} />
          {/* ---- end workstream G ---- */}
          {/* ---- M3 "After the meeting" ---- */}
          <NotesSettings view={view} onChange={apply} />
          {/* ---- end "After the meeting" ---- */}

          <h2>Speech recognition</h2>
          <SpeechProviderField id={ids.provider} view={view} onChange={(sttProvider) => applyQuietly({ sttProvider })} />

          {/* ---- M4 glossary ---- */}
          {glossary && <GlossarySettings api={glossary} provider={view.settings.sttProvider} />}
          {/* ---- end M4 glossary ---- */}

          <h2>Claude</h2>
          <ClaudeConnectionField id={ids.llm} view={view} llm={llm} onChange={(llmBackend) => apply({ llmBackend })} />

          <h2>API keys</h2>
          <p className="field-help">
            Keys are stored encrypted on this Mac. A saved key is never shown again; you can only replace or remove it.
          </p>
          {!view.secureStorageAvailable && (
            <p className="form-error" role="alert">
              This system offers no secure storage, so keys cannot be saved.
            </p>
          )}
          {providerKeyIds(view).map((id) => (
            <ProviderKeyField
              key={id}
              id={id}
              isSet={view.providerKeys[id]?.isSet === true}
              inUse={isKeyInUse(id, view)}
              disabled={!view.secureStorageAvailable}
              onSave={(value) => apply({ providerKeys: { [id]: value } })}
            />
          ))}
        </div>
      )}
    </section>
  );
}

/**
 * Which speech service captions come from. Every provider of the contract is
 * listed; whether one needs a key comes from the contract too, never from its name.
 */
function SpeechProviderField(props: { id: string; view: SettingsData; onChange: (provider: (typeof STT_PROVIDER_IDS)[number]) => void }): React.JSX.Element {
  const { id, view, onChange } = props;
  const current = view.settings.sttProvider;
  const info = isSttProviderId(current) ? STT_PROVIDERS[current] : null;
  const missingKey = info?.needsKey === true && view.providerKeys[sttProviderKeyId(current)]?.isSet !== true;
  return (
    <div className="field">
      <label htmlFor={id}>Speech service</label>
      <select
        id={id}
        value={current}
        onChange={(e) => {
          if (isSttProviderId(e.target.value)) onChange(e.target.value);
        }}
      >
        {!info && <option value={current}>{current}</option>}
        {STT_PROVIDER_IDS.map((provider) => (
          <option key={provider} value={provider}>
            {STT_PROVIDERS[provider].label}
          </option>
        ))}
      </select>
      <p className="field-help" data-testid="provider-help">
        {info?.description ?? 'This build does not know this service.'}
        {missingKey && ' No key is saved for it yet: add one under API keys below.'}
      </p>
    </div>
  );
}

/** How to sign in for the subscription connection. The app cannot do this step for the user. */
const SIGN_IN_HELP =
  'To sign in: install Claude Code, open Terminal, run "claude auth login" and choose your Claude subscription. Then press Test connection.';

/**
 * How the app reaches Claude: the subscription sign-in on this Mac (default)
 * or an API key. The status line says whether it works; "Test connection"
 * makes one tiny real request. The API key field below only matters for the
 * API-key choice.
 */
function ClaudeConnectionField(props: {
  id: string;
  view: SettingsData;
  llm: NoteTakerApi['llm'] | undefined;
  onChange: (backend: LlmBackendId) => Promise<void>;
}): React.JSX.Element {
  const { id, view, llm, onChange } = props;
  const current = view.settings.llmBackend;
  const [status, setStatus] = useState<LlmStatus | null>(null);
  const [testing, setTesting] = useState(false);
  const [tested, setTested] = useState<string | null>(null);
  const keySaved = view.providerKeys[PROVIDER_KEY_ANTHROPIC]?.isSet === true;

  // Re-read when the choice or the stored key changes: both change what "ready" means.
  useEffect(() => {
    if (!llm) return;
    let cancelled = false;
    llm.getStatus().then(
      (next) => !cancelled && setStatus(next),
      () => !cancelled && setStatus(null),
    );
    return () => {
      cancelled = true;
    };
  }, [llm, current, keySaved]);

  const test = (): void => {
    if (!llm) return;
    setTesting(true);
    setTested(null);
    llm
      .test()
      .then(
        (result) => setTested(result.ok ? `Working. First text after ${(result.firstTextMs / 1000).toFixed(1)} s (${result.model}).` : null),
        () => setTested(null),
      )
      .then(() => llm.getStatus())
      .then(setStatus, () => undefined)
      .finally(() => setTesting(false));
  };

  const info = LLM_BACKENDS[current];
  const needsSignIn = !testing && status?.backend === current && status.error?.code === 'not-logged-in';
  const line = testing
    ? 'Testing…'
    : status?.backend !== current
      ? ''
      : needsSignIn
        ? 'Claude Code is not signed in on this Mac.' // the how-to follows; the general message would repeat it
        : status.state === 'error'
          ? (status.error?.message ?? 'Not working.')
          : status.state === 'ready'
            ? (tested ?? 'Working.')
            : current === 'claude-subscription'
              ? 'Not tested yet. Press Test connection to check the sign-in.'
              : 'Not tested yet.';

  return (
    <div className="field" data-testid="llm-connection">
      <label htmlFor={id}>Claude connection</label>
      <select
        id={id}
        value={current}
        onChange={(e) => {
          if (!isLlmBackendId(e.target.value)) return;
          setTested(null);
          void onChange(e.target.value).catch(() => undefined);
        }}
      >
        {LLM_BACKEND_IDS.map((backend) => (
          <option key={backend} value={backend}>
            {LLM_BACKENDS[backend].label}
          </option>
        ))}
      </select>
      <p className="field-help">
        {info.description}
        {info.needsKey && !keySaved && ' No key is saved yet: add one under API keys below.'}
      </p>
      {llm && (
        <div className="connection-status">
          <span
            className={`badge ${status?.backend === current && status.state === 'ready' && !testing ? 'badge-ok' : status?.backend === current && status.state === 'error' && !testing ? 'badge-warn' : ''}`}
            data-testid="llm-status"
            data-state={testing ? 'testing' : (status?.state ?? 'unknown')}
            role="status"
          >
            {line}
          </span>
          <button type="button" className="button" onClick={test} disabled={testing}>
            Test connection
          </button>
        </div>
      )}
      {needsSignIn && <p className="field-help">{SIGN_IN_HELP}</p>}
    </div>
  );
}

type KeyFieldProps = {
  id: ProviderKeyId;
  isSet: boolean;
  /** True for the key of the selected speech service. */
  inUse: boolean;
  disabled: boolean;
  /** A string stores the key, null removes it. */
  onSave: (value: string | null) => Promise<void>;
};

/**
 * Write-only: the input starts empty and is cleared after saving. Nothing
 * here ever receives a stored key, only whether one exists.
 */
function ProviderKeyField({ id, isSet, inUse, disabled, onSave }: KeyFieldProps): React.JSX.Element {
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  /** Removing a key asks first: it cannot be shown again, so it cannot be put back by hand. */
  const [confirming, setConfirming] = useState(false);
  const removeRef = useRef<HTMLButtonElement>(null);
  const refocusRemove = useRef(false);
  useEffect(() => {
    if (!confirming && refocusRemove.current) {
      refocusRemove.current = false;
      removeRef.current?.focus();
    }
  }, [confirming]);
  const cancelRemove = (): void => {
    refocusRemove.current = true;
    setConfirming(false);
  };
  const inputId = useId();
  const label = providerKeyLabel(id);
  const purpose = providerKeyPurpose(id);

  const save = (value: string | null): void => {
    setBusy(true);
    onSave(value)
      .then(() => setDraft(''))
      .catch(() => undefined)
      .finally(() => setBusy(false));
  };

  return (
    <form
      className="field key-field"
      data-testid={`provider-key-${id}`}
      onSubmit={(e) => {
        e.preventDefault();
        if (draft.trim() !== '') save(draft.trim());
      }}
    >
      <label htmlFor={inputId}>
        {label}
        <span className="key-badges">
          <span className={`badge ${isSet ? 'badge-ok' : ''}`} data-testid="key-status">
            {isSet ? 'Key saved' : 'No key'}
          </span>
          {inUse && <span className="badge">In use</span>}
        </span>
      </label>
      <div className="key-row">
        <input
          id={inputId}
          className="text-input"
          type="password"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder={isSet ? 'Paste a new key to replace the saved one' : 'Paste the key'}
          autoComplete="off"
          spellCheck={false}
          disabled={disabled || busy}
        />
        <button type="submit" className="button button-primary" disabled={disabled || busy || draft.trim() === ''}>
          {isSet ? 'Replace' : 'Save'}
        </button>
        {isSet && !confirming && (
          <button
            ref={removeRef}
            type="button"
            className="button"
            disabled={disabled || busy}
            onClick={() => setConfirming(true)}
            aria-label={`Remove the ${label} key`}
          >
            Remove
          </button>
        )}
      </div>
      {isSet && confirming && (
        <div
          className="key-confirm"
          role="alertdialog"
          aria-label={`Remove the ${label} key?`}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              // Escape answers the question; it does not also leave Settings.
              e.preventDefault();
              e.stopPropagation();
              cancelRemove();
            }
          }}
        >
          <p>Remove the saved key? It cannot be shown again; to use this service later you will need to paste the key again.</p>
          <button type="button" className="button" autoFocus onClick={cancelRemove}>
            Cancel
          </button>
          <button
            type="button"
            className="button button-danger"
            onClick={() => {
              setConfirming(false);
              save(null);
            }}
          >
            Remove key
          </button>
        </div>
      )}
      {purpose && <p className="field-help">{purpose}</p>}
    </form>
  );
}
