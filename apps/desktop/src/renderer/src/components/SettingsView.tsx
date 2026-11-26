import { useId, useState } from 'react';
import { SCENARIOS, type ProviderKeyId, type SettingsPatch, type SettingsView as SettingsData } from '@shared/index';
import { langLabel, PREFERRED_LANG_CHOICES, SOURCE_LANG_CHOICES, withCurrent } from '../lib/langs';
import { providerKeyIds, providerKeyLabel, providerKeyPurpose } from '../lib/providerKeys';
import { SCENARIO_LABELS } from './SessionBar';

type Props = {
  /** null while loading. */
  view: SettingsData | null;
  /** Applies a patch; rejects with a readable message when the main process refuses it. */
  onChange: (patch: SettingsPatch) => Promise<void>;
  onClose: () => void;
};

export function SettingsView({ view, onChange, onClose }: Props): React.JSX.Element {
  const [error, setError] = useState<string | null>(null);
  const ids = { preferred: useId(), source: useId(), scenario: useId(), audio: useId(), audioHelp: useId() };

  const apply = (patch: SettingsPatch): Promise<void> =>
    onChange(patch).then(
      () => setError(null),
      (err: unknown) => {
        setError(err instanceof Error ? err.message : String(err));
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
          Could not save: {error}
        </p>
      )}
      {!view ? (
        <p className="muted">Loading…</p>
      ) : (
        <div className="settings">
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
              disabled={!view.secureStorageAvailable}
              onSave={(value) => apply({ providerKeys: { [id]: value } })}
            />
          ))}
        </div>
      )}
    </section>
  );
}

type KeyFieldProps = {
  id: ProviderKeyId;
  isSet: boolean;
  disabled: boolean;
  /** A string stores the key, null removes it. */
  onSave: (value: string | null) => Promise<void>;
};

/**
 * Write-only: the input starts empty and is cleared after saving. Nothing
 * here ever receives a stored key, only whether one exists.
 */
function ProviderKeyField({ id, isSet, disabled, onSave }: KeyFieldProps): React.JSX.Element {
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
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
        <span className={`badge ${isSet ? 'badge-ok' : ''}`} data-testid="key-status">
          {isSet ? 'Key saved' : 'No key'}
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
        {isSet && (
          <button type="button" className="button" disabled={disabled || busy} onClick={() => save(null)} aria-label={`Remove the ${label} key`}>
            Remove
          </button>
        )}
      </div>
      {purpose && <p className="field-help">{purpose}</p>}
    </form>
  );
}
