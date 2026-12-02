/** The steps of guided setup (M4-A). Each renders what `SetupStatus` says and offers the one action that moves it forward. */
import { useEffect, useId, useRef, useState } from 'react';
import {
  LLM_BACKEND_IDS,
  LLM_BACKENDS,
  PROVIDER_KEY_ANTHROPIC,
  sameLang,
  STT_PROVIDER_IDS,
  STT_PROVIDERS,
  sttProviderKeyId,
  type ChannelLevel,
  type OnboardingStepId,
  type PrivacyPaneId,
  type ProviderKeyId,
  type SettingsPatch,
  type SettingsView as SettingsData,
  type SetupItem,
  type SetupStatus,
  type SetupView,
  type Speaker,
  type SpeakerKey,
} from '@shared/index';
import { useApi } from '../../api';
import { AssistantContext } from '../../lib/assistantContext';
import { langLabel, langName, PREFERRED_LANG_CHOICES, SOURCE_LANG_CHOICES, withCurrent } from '../../lib/langs';
import { captureCopy, ITEM_STATE_LABEL, itemOf, splitReady, type OnboardingUi } from '../../state/onboarding';
import type { TurnView } from '../../state/transcript';
import { LevelMeter } from '../LevelMeter';
import { TurnRow } from '../TurnRow';

const BADGE_CLASS: Record<SetupItem['state'], string> = {
  ready: 'badge badge-ok',
  demo: 'badge',
  unverified: 'badge',
  'not-set-up': 'badge badge-warn',
  problem: 'badge badge-warn',
};

export function StateBadge({ state }: { state: SetupItem['state'] }): React.JSX.Element {
  return (
    <span className={BADGE_CLASS[state]} data-state={state}>
      {ITEM_STATE_LABEL[state]}
    </span>
  );
}

/** One line of the status: what it is, its state, and the sentence the main process wrote about it. */
export function ItemStatus({ item }: { item: SetupItem }): React.JSX.Element {
  return (
    <p className="setup-status" data-testid={`setup-item-${item.id}`} data-state={item.state} role="status">
      <StateBadge state={item.state} /> <span>{item.text}</span>
    </p>
  );
}

function Loading(): React.JSX.Element {
  return <p className="muted">Checking…</p>;
}

/* ---------------------------------------------------------------- welcome */

/** PRD 7, in plain words: where audio and text go, what stays here, and who may need to be told. */
export const PRIVACY_POINTS: readonly string[] = [
  'While you listen to a meeting, its audio is sent to the speech service you choose, which turns it into text.',
  'When you ask for a translation, a summary, an explanation or notes, the text of the meeting is sent to Claude.',
  'Transcripts and notes are stored on this Mac only. You can delete a meeting and everything that belongs to it in one step.',
  'The audio itself is not kept. It is saved on this Mac only if you turn on "Keep raw audio" in Settings.',
  "Depending on your company's policy and the law where you are, you may need to tell the other people that the meeting is being transcribed.",
];

export function WelcomeStep(): React.JSX.Element {
  return (
    <>
      <h2>Welcome</h2>
      <p className="onboarding-lead">
        Note Taker shows live captions of a meeting, translates them into your language when you ask, and keeps notes. Setting it up takes about two
        minutes. You can skip any step and come back to it later from Settings.
      </p>
      <h3>What happens to what is said</h3>
      <ul className="onboarding-list" data-testid="privacy-statement">
        {PRIVACY_POINTS.map((point) => (
          <li key={point}>{point}</li>
        ))}
      </ul>
    </>
  );
}

/* --------------------------------------------------------------- language */

export function LanguageStep({ settings, onChange }: { settings: SettingsData | null; onChange: (patch: SettingsPatch) => Promise<void> }): React.JSX.Element {
  const ids = { preferred: useId(), source: useId() };
  if (!settings) return <Loading />;
  const apply = (patch: SettingsPatch): void => void onChange(patch).catch(() => undefined);
  return (
    <>
      <h2>Languages</h2>
      <div className="field">
        <label htmlFor={ids.preferred}>My language</label>
        <select id={ids.preferred} value={settings.settings.preferredLang} onChange={(e) => apply({ preferredLang: e.target.value })}>
          {withCurrent(PREFERRED_LANG_CHOICES, settings.settings.preferredLang).map((code) => (
            <option key={code} value={code} lang={code}>
              {langLabel(code)}
            </option>
          ))}
        </select>
        <p className="field-help">The language you read most easily. Translations, summaries and notes are written in it.</p>
      </div>
      <div className="field">
        <label htmlFor={ids.source}>Meeting language</label>
        <select id={ids.source} value={settings.settings.meetingSourceLang} onChange={(e) => apply({ meetingSourceLang: e.target.value })}>
          {withCurrent(SOURCE_LANG_CHOICES, settings.settings.meetingSourceLang).map((code) => (
            <option key={code} value={code}>
              {langLabel(code)}
            </option>
          ))}
        </select>
        <p className="field-help">The language spoken in your meetings. More languages will be added later.</p>
      </div>
    </>
  );
}

/* ------------------------------------------------------------ permissions */

type PermissionsProps = {
  status: SetupStatus | null;
  capture: OnboardingUi['capture'];
  /** Levels of the running test; null otherwise. */
  levels: ChannelLevel[] | null;
  sessionActive: boolean;
  onTest: (what: 'microphone' | 'system-audio') => void;
  onRecheck: () => void;
};

export function PermissionsStep({ status, capture, levels, sessionActive, onTest, onRecheck }: PermissionsProps): React.JSX.Element {
  const api = useApi();
  const [settingsError, setSettingsError] = useState<string | null>(null);
  if (!status) return <Loading />;
  const openPane = (pane: PrivacyPaneId): void => {
    setSettingsError(null);
    api.system.openPrivacySettings(pane).catch(() => setSettingsError('System Settings could not be opened from here. Open it yourself and go to Privacy & Security.'));
  };
  const captureItem = itemOf(status, 'capture');
  const mic = itemOf(status, 'microphone');
  const system = itemOf(status, 'system-audio');
  const result = capture.result;
  const micCopy = result ? captureCopy('microphone', result.microphone.outcome, status.microphone, result.error?.message) : null;
  const systemCopy = result?.systemAudio ? captureCopy('system-audio', result.systemAudio.outcome, status.systemAudio.permission, result.error?.message) : null;
  const cannotTest = capture.running !== null || sessionActive || captureItem.state === 'problem';
  const testLabel = (state: SetupItem['state'], running: boolean, tone: boolean): string =>
    running ? (tone ? 'Testing… a short tone plays' : 'Testing…') : state === 'not-set-up' ? 'Allow and test' : 'Test';

  return (
    <>
      <h2>Microphone and sound</h2>
      <p className="onboarding-lead">
        Note Taker needs to hear the meeting. Your Mac asks for permission the first time; choose Allow. Each test below listens for a moment and shows
        what actually arrived.
      </p>
      {captureItem.state !== 'ready' && <ItemStatus item={captureItem} />}
      {sessionActive && <p className="muted">A meeting is running, so the tests are switched off until it is stopped.</p>}

      <section className="setup-card" data-item="microphone" data-state={mic.state}>
        <h3>Microphone</h3>
        <p>Captions of what you say, and of everyone in the room with you, come from the microphone.</p>
        <ItemStatus item={mic} />
        {micCopy && (
          <p className="setup-result" data-tone={micCopy.tone} data-testid="capture-result-microphone" role="status">
            {micCopy.text}
          </p>
        )}
        <div className="setup-actions">
          <button type="button" className="button" data-testid="test-microphone" disabled={cannotTest} onClick={() => onTest('microphone')}>
            {testLabel(mic.state, capture.running === 'microphone', false)}
          </button>
          {(mic.state === 'problem' || micCopy?.openSettings) && (
            <button type="button" className="button" onClick={() => openPane('microphone')}>
              Open System Settings
            </button>
          )}
        </div>
      </section>

      <section className="setup-card" data-item="system-audio" data-state={system.state}>
        <h3>Sound from this Mac</h3>
        <p>
          In an online meeting the other people's voices come out of this Mac. Note Taker listens to that sound directly, so it also works when you wear
          headphones. Your Mac calls this "System Audio Recording"; your screen is not recorded.
        </p>
        <ItemStatus item={system} />
        {systemCopy && (
          <p className="setup-result" data-tone={systemCopy.tone} data-testid="capture-result-system-audio" role="status">
            {systemCopy.text}
          </p>
        )}
        <div className="setup-actions">
          <button type="button" className="button" data-testid="test-system-audio" disabled={cannotTest} onClick={() => onTest('system-audio')}>
            {testLabel(system.state, capture.running === 'system-audio', true)}
          </button>
          {(system.state === 'problem' || systemCopy?.openSettings) && (
            <button type="button" className="button" onClick={() => openPane('system-audio')}>
              Open System Settings
            </button>
          )}
        </div>
        <p className="field-help">The test plays a short tone through your speakers or headphones and checks that it arrives.</p>
      </section>

      {/* Reserved height: the meter appearing during a test moves nothing. */}
      <div className="setup-meter" aria-live="off">
        {capture.running !== null && <LevelMeter channels={levels} variant="labelled" />}
      </div>
      {capture.error && (
        <p className="form-error" role="alert">
          {capture.error}
        </p>
      )}
      {settingsError && (
        <p className="form-error" role="alert">
          {settingsError}
        </p>
      )}
      <p className="field-help">
        Changed something in System Settings?{' '}
        <button type="button" className="link-button" onClick={onRecheck}>
          Check again
        </button>
      </p>
    </>
  );
}

/* ------------------------------------------------------------- key input */

/** Write-only, like the key fields in Settings: the input starts empty and is cleared after saving. */
function KeyForm(props: { label: string; isSet: boolean; disabled: boolean; submitLabel: string; onSave: (value: string) => Promise<void>; testId: string }): React.JSX.Element {
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputId = useId();
  return (
    <form
      className="field key-field"
      data-testid={props.testId}
      onSubmit={(e) => {
        e.preventDefault();
        const value = draft.trim();
        if (value === '') return;
        setBusy(true);
        setError(null);
        props
          .onSave(value)
          .then(
            () => setDraft(''),
            () => setError('The key could not be saved.'),
          )
          .finally(() => setBusy(false));
      }}
    >
      <label htmlFor={inputId}>{props.label}</label>
      <div className="key-row">
        <input
          id={inputId}
          className="text-input"
          type="password"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder={props.isSet ? 'Paste a new key to replace the saved one' : 'Paste the key'}
          autoComplete="off"
          spellCheck={false}
          disabled={props.disabled || busy}
        />
        <button type="submit" className="button button-primary" disabled={props.disabled || busy || draft.trim() === ''}>
          {props.submitLabel}
        </button>
      </div>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <p className="field-help">Stored encrypted on this Mac. A saved key is never shown again.</p>
    </form>
  );
}

/* ----------------------------------------------------------------- speech */

type SpeechProps = {
  status: SetupStatus | null;
  settings: SettingsData | null;
  speech: OnboardingUi['speech'];
  onChange: (patch: SettingsPatch) => Promise<void>;
  onVerify: () => void;
};

export function SpeechStep({ status, settings, speech, onChange, onVerify }: SpeechProps): React.JSX.Element {
  if (!status || !settings) return <Loading />;
  const current = settings.settings.sttProvider;
  // A development override can make the app use another service than the one chosen here; the status names the real one.
  const overridden = status.speech.provider !== current;
  const item = itemOf(status, 'speech');
  const info = STT_PROVIDERS[status.speech.provider];
  const keyId: ProviderKeyId = sttProviderKeyId(status.speech.provider);
  return (
    <>
      <h2>Speech service</h2>
      <p className="onboarding-lead">
        A speech service turns the meeting's audio into captions. It needs an account with that service and its API key. To look around first, choose
        "Try without an account".
      </p>
      <fieldset className="choice-list" aria-label="Speech service">
        {STT_PROVIDER_IDS.map((id) => {
          const provider = STT_PROVIDERS[id];
          return (
            <label key={id} className="choice" data-testid={`speech-choice-${id}`}>
              <input type="radio" name="stt-provider" value={id} checked={current === id} onChange={() => void onChange({ sttProvider: id }).catch(() => undefined)} />
              <span className="choice-text">
                <strong>{provider.needsKey ? provider.label : 'Try without an account'}</strong>
                <span className="field-help">
                  {provider.needsKey ? provider.description : 'Shows scripted sample captions instead of what is really said. Sends no audio anywhere. Good for a first look; not for a real meeting.'}
                </span>
              </span>
            </label>
          );
        })}
      </fieldset>
      {overridden && <p className="muted">This run uses {info.label} whatever is chosen here (development setting).</p>}

      {info.needsKey && (
        <KeyForm
          testId="speech-key"
          label={`${info.label} API key`}
          isSet={status.speech.keyStored}
          disabled={!settings.secureStorageAvailable || speech.checking}
          submitLabel="Save and check"
          onSave={async (value) => {
            await onChange({ providerKeys: { [keyId]: value } });
            onVerify();
          }}
        />
      )}
      {!settings.secureStorageAvailable && (
        <p className="form-error" role="alert">
          This system offers no secure storage, so keys cannot be saved.
        </p>
      )}
      <div className="setup-line">
        {speech.checking ? (
          <p className="setup-status" role="status" data-testid="setup-item-speech" data-state="checking">
            <span className="badge">Checking…</span> <span>Connecting to {info.label} with the saved key.</span>
          </p>
        ) : (
          <ItemStatus item={item} />
        )}
        {info.needsKey && status.speech.keyStored && (
          <button type="button" className="button" data-testid="verify-speech" disabled={speech.checking} onClick={onVerify}>
            Check the key
          </button>
        )}
      </div>
      {speech.error && (
        <p className="form-error" role="alert">
          {speech.error}
        </p>
      )}
    </>
  );
}

/* ----------------------------------------------------------------- claude */

type ClaudeProps = {
  view: SetupView | null;
  settings: SettingsData | null;
  claude: OnboardingUi['claude'];
  onChange: (patch: SettingsPatch) => Promise<void>;
  onTest: () => void;
  onCopy: () => void;
};

export function ClaudeStep({ view, settings, claude, onChange, onTest, onCopy }: ClaudeProps): React.JSX.Element {
  const status = view?.status ?? null;
  const backend = settings?.settings.llmBackend ?? null;
  const state = status?.claude.status.state ?? null;
  const fake = status?.claude.fake ?? false;
  // The status is only "live" after a request: make one tiny one the first time this step shows an unchecked connection.
  const autoTested = useRef<string | null>(null);
  useEffect(() => {
    if (!backend || state !== 'unknown' || fake || claude.testing) return;
    if (autoTested.current === backend) return;
    autoTested.current = backend;
    onTest();
  }, [backend, state, fake, claude.testing, onTest]);

  if (!view || !status || !settings || !backend) return <Loading />;
  const item = itemOf(status, 'claude');
  const errorCode = status.claude.status.error?.code ?? null;
  const keySaved = settings.providerKeys[PROVIDER_KEY_ANTHROPIC]?.isSet === true;
  const tested = claude.result?.ok ? `First text after ${(claude.result.firstTextMs / 1000).toFixed(1)} s.` : null;
  return (
    <>
      <h2>Claude</h2>
      <p className="onboarding-lead">
        Claude translates captions and writes summaries, explanations and notes. Captions themselves work without it, so this step can wait.
      </p>
      <fieldset className="choice-list" aria-label="Claude connection">
        {LLM_BACKEND_IDS.map((id) => (
          <label key={id} className="choice" data-testid={`claude-choice-${id}`}>
            <input type="radio" name="llm-backend" value={id} checked={backend === id} onChange={() => void onChange({ llmBackend: id }).catch(() => undefined)} />
            <span className="choice-text">
              <strong>{LLM_BACKENDS[id].label}</strong>
              <span className="field-help">{LLM_BACKENDS[id].description}</span>
            </span>
          </label>
        ))}
      </fieldset>

      <div className="setup-line">
        {claude.testing ? (
          <p className="setup-status" role="status" data-testid="setup-item-claude" data-state="checking">
            <span className="badge">Checking…</span> <span>Asking Claude for a one-word answer.</span>
          </p>
        ) : (
          <ItemStatus item={tested && item.state === 'ready' ? { ...item, text: `${item.text} ${tested}` } : item} />
        )}
        <button type="button" className="button" data-testid="test-claude" disabled={claude.testing} onClick={onTest}>
          Check again
        </button>
      </div>

      {backend === 'claude-subscription' && !fake && errorCode === 'not-logged-in' && !claude.testing && (
        <section className="setup-card" data-testid="claude-sign-in">
          <h3>Sign in once</h3>
          <p>
            Note Taker uses the Claude sign-in of this Mac and never sees your password. Signing in is done once, in the Terminal app, with the command
            below. It opens your browser; choose your Claude subscription there.
          </p>
          <ol className="onboarding-list">
            <li>Open the Terminal app (press ⌘ Space, type Terminal, press Return).</li>
            <li>Paste this command and press Return:</li>
          </ol>
          <div className="command-row">
            <code className="command" data-testid="claude-command">
              {view.claudeSignInCommand}
            </code>
            <button type="button" className="button" data-testid="copy-claude-command" onClick={onCopy}>
              {claude.copied ? 'Copied' : 'Copy'}
            </button>
          </div>
          <p className="field-help">When the Terminal says you are signed in, come back here and press Check again.</p>
        </section>
      )}

      {backend === 'anthropic-api' && (
        <KeyForm
          testId="claude-key"
          label="Claude API key"
          isSet={keySaved}
          disabled={!settings.secureStorageAvailable || claude.testing}
          submitLabel="Save and test"
          onSave={async (value) => {
            await onChange({ providerKeys: { [PROVIDER_KEY_ANTHROPIC]: value } });
            onTest();
          }}
        />
      )}
    </>
  );
}

/* ------------------------------------------------------------ sound check */

type SoundCheckProps = {
  status: SetupStatus | null;
  settings: SettingsData | null;
  soundCheck: OnboardingUi['soundCheck'];
  /** Captions of the check's own meeting. */
  turns: TurnView[];
  speakers: Record<SpeakerKey, Speaker>;
  levels: ChannelLevel[] | null;
  sessionActive: boolean;
  onStart: () => void;
  onGoto: (step: OnboardingStepId) => void;
};

export function SoundCheckStep({ status, settings, soundCheck, turns, speakers, levels, sessionActive, onStart, onGoto }: SoundCheckProps): React.JSX.Element {
  const api = useApi();
  const [translateError, setTranslateError] = useState<string | null>(null);
  if (!status || !settings) return <Loading />;
  const preferredLang = settings.settings.preferredLang;
  const { phase, check } = soundCheck;
  const speech = itemOf(status, 'speech');
  const claude = itemOf(status, 'claude');
  const translatable = turns.filter((view) => view.utterances.length > 0 && !sameLang(view.turn.sourceLang, preferredLang));
  const translated = translatable.length > 0 && translatable.every((view) => view.turn.displayLang === 'preferred');
  const systemFlat = levels?.find((level) => level.channel === 1)?.flat === true;
  const setDisplay = (displayLang: 'preferred' | 'source'): void => {
    if (!check?.meetingId || translatable.length === 0) return;
    setTranslateError(null);
    api.translation
      .setDisplayLang({ meetingId: check.meetingId, turnIds: translatable.map((view) => view.turn.id), displayLang, targetLang: preferredLang })
      .catch(() => setTranslateError('The translation could not be started.'));
  };
  const blocked = sessionActive && phase !== 'running' && phase !== 'starting';

  return (
    <>
      <h2>Sound check</h2>
      <p className="onboarding-lead">
        This plays a short English sentence through your speakers or headphones and shows it arriving as captions, the same way a meeting will. Nothing
        of it is kept.
      </p>
      {speech.state === 'demo' && (
        <p className="setup-result" data-tone="warn" data-testid="sound-check-mock">
          Captions come from the stand-in speech service: they are sample text, not the sentence you hear. The check still shows that sound arrives and
          captions appear.
        </p>
      )}
      {speech.state !== 'demo' && speech.state !== 'ready' && <ItemStatus item={speech} />}
      {claude.state === 'demo' && <p className="muted">Translation comes from a stand-in for Claude (development run).</p>}
      {claude.state !== 'demo' && claude.state !== 'ready' && (
        <p className="muted">Claude is not set up or not checked yet, so translating the captions may not work. The captions themselves do not need it.</p>
      )}

      <div className="setup-actions">
        <button type="button" className="button button-primary" data-testid="sound-check-start" disabled={phase === 'starting' || phase === 'running' || blocked} onClick={onStart}>
          {phase === 'starting' ? 'Starting…' : phase === 'running' ? 'Playing…' : phase === 'finished' ? 'Play it again' : 'Play the sample'}
        </button>
        {blocked && <span className="muted">A meeting is running. Stop it first.</span>}
      </div>
      {soundCheck.error && (
        <div className="form-error" role="alert" data-testid="sound-check-error">
          <p>{soundCheck.error}</p>
          {check?.error && (check.error.code === 'mic-permission' || check.error.code === 'system-audio-permission') && (
            <button type="button" className="button" onClick={() => onGoto('permissions')}>
              Go to Microphone and sound
            </button>
          )}
          {check?.error?.code === 'stt-auth' && (
            <button type="button" className="button" onClick={() => onGoto('speech')}>
              Go to Speech service
            </button>
          )}
        </div>
      )}

      {/* Reserved height, so the captions below do not move when the meter comes and goes. */}
      <div className="setup-meter">{phase === 'running' && <LevelMeter channels={levels} variant="labelled" />}</div>
      {check?.sampleText && (phase === 'running' || phase === 'finished') && (
        <p className="field-help">
          The sample says: <q>{check.sampleText}</q>
        </p>
      )}
      {check?.sample === 'tone' && (phase === 'running' || phase === 'finished') && speech.state !== 'demo' && (
        <p className="field-help">This Mac has no English voice to speak a sentence, so a few tones are played instead. A speech service writes no captions for tones.</p>
      )}

      {(phase === 'running' || phase === 'finished') && (
        <section className="sound-check-captions" aria-label="Captions of the sample" data-testid="sound-check-captions" data-count={turns.length}>
          {turns.length === 0 ? (
            <p className="muted">{phase === 'running' ? 'Listening. Captions appear here.' : 'No captions arrived.'}</p>
          ) : (
            // No "explain on click" here: this is a test, not a meeting.
            <AssistantContext.Provider value={null}>
              {turns.map((view) => (
                <TurnRow key={view.turn.id} view={view} speaker={speakers[view.turn.speakerKey]} meetingStartedAt={null} preferredLang={preferredLang} />
              ))}
            </AssistantContext.Provider>
          )}
        </section>
      )}

      {turns.length > 0 && translatable.length > 0 && (
        <div className="setup-actions">
          <button type="button" className="button" data-testid="sound-check-translate" onClick={() => setDisplay(translated ? 'source' : 'preferred')}>
            {translated ? 'Show the original' : `Translate into ${langName(preferredLang)}`}
          </button>
          <span className="field-help">In a meeting, each caption has its own button for this.</span>
        </div>
      )}
      {translateError && (
        <p className="form-error" role="alert">
          {translateError}
        </p>
      )}

      {phase === 'finished' && (
        <p className="setup-result" data-tone={turns.length > 0 ? 'ok' : 'warn'} data-testid="sound-check-result" role="status">
          {turns.length > 0
            ? speech.state === 'demo'
              ? 'Captions appear. With a real speech service they will be the words that are spoken.'
              : 'Captions are working.'
            : 'No captions arrived. Check the two steps before this one: whether sound from this Mac is captured, and whether the speech service accepted the key.'}
        </p>
      )}
      {phase === 'running' && systemFlat && (
        <p className="setup-result" data-tone="warn" role="status">
          No sound from this Mac is arriving.{' '}
          <button type="button" className="link-button" onClick={() => onGoto('permissions')}>
            Check the microphone and sound step
          </button>
        </p>
      )}
    </>
  );
}

/* ------------------------------------------------------------------- done */

export function DoneStep({
  status,
  onGoto,
  onFinish,
  onOpenGlossary,
}: {
  status: SetupStatus | null;
  onGoto: (step: OnboardingStepId) => void;
  onFinish: (start: boolean) => void;
  /** Finishes setup and opens Settings, where the glossary is. Without it the glossary is not mentioned. */
  onOpenGlossary?: () => void;
}): React.JSX.Element {
  if (!status) return <Loading />;
  const { ready, standIns, notReady } = splitReady(status);
  const group = (title: string, items: SetupItem[], testId: string, fix: string | null): React.JSX.Element | null =>
    items.length === 0 ? null : (
      <>
        <h3>{title}</h3>
        <ul className="setup-summary-list" data-testid={testId}>
          {items.map((item) => (
            <li key={item.id} data-state={item.state}>
              <strong>{item.label}</strong> <StateBadge state={item.state} />
              <span className="setup-summary-text">{item.text}</span>
              {fix && (
                <button type="button" className="link-button" onClick={() => onGoto(item.step)}>
                  {fix}
                </button>
              )}
            </li>
          ))}
        </ul>
      </>
    );
  return (
    <>
      <h2 data-testid="done-title">{status.complete ? 'Everything is ready' : status.canStart ? 'Ready to start' : 'Almost there'}</h2>
      {group('Ready', ready, 'done-ready', null)}
      {group('Working with a stand-in', standIns, 'done-stand-ins', 'Change')}
      {group('Not ready yet', notReady, 'done-not-ready', 'Set up')}
      <p className="onboarding-lead">
        {status.canStart
          ? 'Press Start when your meeting begins. Captions appear as soon as someone speaks.'
          : 'You can press Start anyway; Note Taker then says what is missing. Setup stays available under Settings.'}
      </p>
      <div className="setup-actions">
        <button type="button" className="button button-primary" data-testid="onboarding-start" onClick={() => onFinish(true)}>
          Start a meeting now
        </button>
        <button type="button" className="button" data-testid="onboarding-finish" onClick={() => onFinish(false)}>
          Finish
        </button>
      </div>
      {/* Not a step: something for later, once the first meetings have shown which words matter. */}
      {onOpenGlossary && (
        <p className="field-help" data-testid="onboarding-glossary">
          Optional, for later: names and special terms your meetings use can be listed in the glossary, so they are recognised and translated the same way
          every time.{' '}
          <button type="button" className="link-button" onClick={onOpenGlossary}>
            Open the glossary in Settings
          </button>
        </p>
      )}
    </>
  );
}
