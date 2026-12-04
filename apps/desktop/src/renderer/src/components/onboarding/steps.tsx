/**
 * The screens of guided setup (M4-A). Each shows what `SetupStatus` says and
 * offers the one action that moves it forward.
 *
 * The words are written for a reader who is not technical and whose first
 * language is not English: short sentences, everyday words, no product or model
 * names that the reader does not need to act.
 */
import { useEffect, useId, useRef, useState } from 'react';
import {
  LLM_BACKEND_IDS,
  PROVIDER_KEY_ANTHROPIC,
  sameLang,
  STT_PROVIDER_IDS,
  STT_PROVIDERS,
  sttProviderKeyId,
  type ChannelLevel,
  type LlmBackendId,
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
  type SttProviderId,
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
  unverified: 'badge badge-warn',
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

/** One line of the status: its state, and the sentence the main process wrote about it. */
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

/* ------------------------------------------------- welcome and languages */

/** PRD 7, in plain words: where sound and text go, what stays here, and who may need to be told. */
export const PRIVACY_POINTS: readonly string[] = [
  'Meeting sound goes to the speech service you choose, which turns it into text.',
  'When you ask for a translation or a summary, the text goes to Claude.',
  'Your meeting texts and notes stay on this Mac.',
  'The sound itself is not kept, unless you turn that on in Settings.',
  'You may need to tell the other people that the meeting is being written down.',
];

export function WelcomeStep({ settings, onChange }: { settings: SettingsData | null; onChange: (patch: SettingsPatch) => Promise<void> }): React.JSX.Element {
  const ids = { preferred: useId(), source: useId() };
  const apply = (patch: SettingsPatch): void => void onChange(patch).catch(() => undefined);
  return (
    <>
      <h2>Welcome</h2>
      <p className="onboarding-lead">
        Note Taker writes down what is said in a meeting while people speak, and translates it when you ask. Setup takes about two minutes.
      </p>
      {settings && (
        <>
          <div className="field">
            <label htmlFor={ids.preferred}>My language</label>
            <select id={ids.preferred} value={settings.settings.preferredLang} onChange={(e) => apply({ preferredLang: e.target.value })}>
              {withCurrent(PREFERRED_LANG_CHOICES, settings.settings.preferredLang).map((code) => (
                <option key={code} value={code} lang={code}>
                  {langLabel(code)}
                </option>
              ))}
            </select>
            <p className="field-help">Translations and summaries are written in this language.</p>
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
            <p className="field-help">The language spoken in your meetings.</p>
          </div>
        </>
      )}
      <h3>What happens to what is said</h3>
      <ul className="onboarding-list" data-testid="privacy-statement">
        {PRIVACY_POINTS.map((point) => (
          <li key={point}>{point}</li>
        ))}
      </ul>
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
          placeholder={props.isSet ? 'Paste a new key to replace the saved one' : 'Paste the key here'}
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
      <p className="field-help">Kept on this Mac. Never shown again after you save it.</p>
    </form>
  );
}

/* ----------------------------------------------------------------- speech */

/** The one service setup recommends: the app's default, and the only one used in real meetings so far. */
export const RECOMMENDED_PROVIDER: SttProviderId = 'deepgram';
/** Where a new user gets an account and a key, and where the current prices are. Opened in the browser. */
export const RECOMMENDED_LINKS = { signUp: 'https://console.deepgram.com/signup', pricing: 'https://deepgram.com/pricing' } as const;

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
  const used = status.speech.provider;
  const item = itemOf(status, 'speech');
  const info = STT_PROVIDERS[used];
  const keyId: ProviderKeyId = sttProviderKeyId(used);
  const others = STT_PROVIDER_IDS.filter((id) => STT_PROVIDERS[id].needsKey && id !== RECOMMENDED_PROVIDER);
  const demo = STT_PROVIDER_IDS.find((id) => !STT_PROVIDERS[id].needsKey);
  const choose = (id: SttProviderId): void => void onChange({ sttProvider: id }).catch(() => undefined);
  const radio = (id: SttProviderId, title: string, help: string): React.JSX.Element => (
    <label key={id} className="choice" data-testid={`speech-choice-${id}`}>
      <input type="radio" name="stt-provider" value={id} checked={current === id} onChange={() => choose(id)} />
      <span className="choice-text">
        <strong>{title}</strong>
        <span className="field-help">{help}</span>
      </span>
    </label>
  );
  const recommended = STT_PROVIDERS[RECOMMENDED_PROVIDER];

  return (
    <>
      <h2>Speech service</h2>
      <p className="onboarding-lead">
        A speech service turns the sound of the meeting into captions. It is a separate company, and you need your own account with it.
      </p>
      <fieldset className="choice-list" aria-label="Speech service">
        {radio(RECOMMENDED_PROVIDER, `${recommended.label} (recommended)`, 'The service Note Taker has been used with in real meetings.')}
        {demo && radio(demo, 'Try without an account (demo)', 'Shows prepared sample text, not what is really said. For a first look only.')}
        <details className="choice-more" open={others.includes(current)} data-testid="speech-other-services">
          <summary>Other services</summary>
          {others.map((id) => radio(id, STT_PROVIDERS[id].label, 'Not yet used with Note Taker in a real meeting. Needs an API key from this service.'))}
        </details>
      </fieldset>
      {used !== current && <p className="muted">This run uses {info.label} whatever is chosen here (development setting).</p>}

      {used === RECOMMENDED_PROVIDER && (
        <section className="setup-card" data-testid="speech-recommended">
          <h3>Get your {recommended.label} key</h3>
          <ol className="onboarding-list">
            <li>
              Create an account:{' '}
              <a className="button" href={RECOMMENDED_LINKS.signUp} target="_blank" rel="noreferrer" data-testid="speech-sign-up">
                Open the {recommended.label} sign-up page
              </a>
            </li>
            <li>
              There, create an "API key": a long code, like a password, that lets Note Taker use your account. Copy it.
            </li>
            <li>Paste it below and press "Save and check".</li>
          </ol>
          <p className="field-help" data-testid="speech-cost">
            Cost: {recommended.label} offers free starting credit. After that you pay {recommended.label} for what you use.{' '}
            <a href={RECOMMENDED_LINKS.pricing} target="_blank" rel="noreferrer">
              See their pricing page
            </a>
            .
          </p>
        </section>
      )}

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
          This Mac offers no safe place to keep keys, so a key cannot be saved.
        </p>
      )}
      <div className="setup-line">
        {speech.checking ? (
          <p className="setup-status" role="status" data-testid="setup-item-speech" data-state="checking">
            <span className="badge">Checking…</span> <span>Asking {info.label} whether the key works.</span>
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

/* ------------------------------------------------------------------ sound */

/** Where the one "Test sound" action is: asking for a few words, playing the sentence, or done. */
export type SoundPhase = 'idle' | 'speak' | 'starting' | 'playing' | 'finished';

type SoundProps = {
  status: SetupStatus | null;
  settings: SettingsData | null;
  phase: SoundPhase;
  capture: OnboardingUi['capture'];
  soundCheck: OnboardingUi['soundCheck'];
  /** Captions of the played sentence. */
  turns: TurnView[];
  speakers: Record<SpeakerKey, Speaker>;
  /** Levels of whatever is being captured for the test right now; null otherwise. */
  levels: ChannelLevel[] | null;
  /** A meeting is running: the test waits. */
  sessionActive: boolean;
  onTest: () => void;
  onRecheck: () => void;
  onGoto: (step: OnboardingStepId) => void;
};

const TEST_LABEL: Record<SoundPhase, string> = {
  idle: 'Test sound',
  speak: 'Say a few words now…',
  starting: 'Starting…',
  playing: 'Playing a sentence…',
  finished: 'Test again',
};

export function SoundStep({ status, settings, phase, capture, soundCheck, turns, speakers, levels, sessionActive, onTest, onRecheck, onGoto }: SoundProps): React.JSX.Element {
  const api = useApi();
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [translateError, setTranslateError] = useState<string | null>(null);
  if (!status || !settings) return <Loading />;
  const openPane = (pane: PrivacyPaneId): void => {
    setSettingsError(null);
    api.system.openPrivacySettings(pane).catch(() => setSettingsError('System Settings could not be opened from here. Open it yourself and go to Privacy & Security.'));
  };
  const captureItem = itemOf(status, 'capture');
  const mic = itemOf(status, 'microphone');
  const system = itemOf(status, 'system-audio');
  const speech = itemOf(status, 'speech');
  const claude = itemOf(status, 'claude');
  const demo = speech.state === 'demo';
  const preferredLang = settings.settings.preferredLang;
  const check = soundCheck.check;
  const running = phase !== 'idle' && phase !== 'finished';
  const micResult = capture.result ? captureCopy('microphone', capture.result.microphone.outcome, status.microphone, capture.result.error?.message) : null;
  // "Sound from this Mac" is proven by the status (sound was captured), never by the test having run.
  const systemHeard = system.state === 'ready' || system.state === 'demo';
  const systemResult = phase !== 'finished' ? null : systemHeard ? captureCopy('system-audio', 'captured', status.systemAudio.permission) : captureCopy('system-audio', 'silent', status.systemAudio.permission);
  const startError = check?.error ?? null;

  const translatable = turns.filter((view) => view.utterances.length > 0 && !sameLang(view.turn.sourceLang, preferredLang));
  const translated = translatable.length > 0 && translatable.every((view) => view.turn.displayLang === 'preferred');
  const canTranslate = claude.state === 'ready' || claude.state === 'demo';
  const setDisplay = (displayLang: 'preferred' | 'source'): void => {
    if (!check?.meetingId || translatable.length === 0) return;
    setTranslateError(null);
    api.translation
      .setDisplayLang({ meetingId: check.meetingId, turnIds: translatable.map((view) => view.turn.id), displayLang, targetLang: preferredLang })
      .catch(() => setTranslateError('The translation could not be started.'));
  };

  return (
    <>
      <h2>Sound</h2>
      <p className="onboarding-lead">
        Note Taker needs to hear you (the microphone) and the other people in an online meeting (the sound of this Mac). Your Mac asks for permission
        the first time: choose Allow.
      </p>
      {captureItem.state === 'problem' && <ItemStatus item={captureItem} />}

      <div className="setup-actions">
        <button type="button" className="button button-primary" data-testid="test-sound" data-phase={phase} disabled={running || sessionActive || captureItem.state === 'problem'} onClick={onTest}>
          {TEST_LABEL[phase]}
        </button>
        <span className="field-help">Say a few words, then listen: a sentence is played and should appear below as text.</span>
      </div>
      {sessionActive && !running && <p className="muted">A meeting is running. Stop it first, then test.</p>}
      {phase === 'speak' && (
        <p className="setup-result" data-tone="warn" role="status" data-testid="speak-now">
          Please say a few words now, in your normal voice. For example: "Hello, can you hear me?"
        </p>
      )}
      {/* Reserved height: the meter coming and going moves nothing below it. */}
      <div className="setup-meter" aria-live="off">
        {running && <LevelMeter channels={levels} variant="labelled" />}
      </div>
      {capture.error && (
        <p className="form-error" role="alert">
          {capture.error}
        </p>
      )}

      <section className="setup-card" data-item="microphone" data-state={mic.state}>
        <h3>Microphone</h3>
        <p>For what you and the people in the room say.</p>
        <ItemStatus item={mic} />
        {micResult && (
          <p className="setup-result" data-tone={micResult.tone} data-testid="capture-result-microphone" role="status">
            {micResult.text}
          </p>
        )}
        {(mic.state === 'problem' || micResult?.openSettings) && (
          <div className="setup-actions">
            <button type="button" className="button" onClick={() => openPane('microphone')}>
              Open System Settings
            </button>
          </div>
        )}
      </section>

      <section className="setup-card" data-item="system-audio" data-state={system.state}>
        <h3>Sound from this Mac</h3>
        <p>
          For the other people in an online meeting, also when you wear headphones. Your Mac calls this "System Audio Recording"; your screen is not
          recorded.
        </p>
        <ItemStatus item={system} />
        {demo && (
          <p className="setup-result" data-tone="warn" data-testid="sound-check-mock">
            Demo mode: the text below is prepared in advance, not written from the sound.
          </p>
        )}
        {startError && (
          <div className="form-error" role="alert" data-testid="sound-check-error">
            {startError.code === 'stt-auth' ? (
              <>
                <p>The sentence can only appear as text when a speech service is set up. Choose one, or the demo, in the step before this one.</p>
                <button type="button" className="button" onClick={() => onGoto('speech')}>
                  Go to Speech service
                </button>
              </>
            ) : startError.code === 'system-audio-permission' ? (
              <>
                <p>{captureCopy('system-audio', 'denied', 'denied').text}</p>
                <button type="button" className="button" onClick={() => openPane('system-audio')}>
                  Open System Settings
                </button>
              </>
            ) : startError.code === 'mic-permission' ? (
              <>
                <p>{captureCopy('microphone', 'denied', 'denied').text}</p>
                <button type="button" className="button" onClick={() => openPane('microphone')}>
                  Open System Settings
                </button>
              </>
            ) : (
              <p>The sentence could not be played. {soundCheck.error}</p>
            )}
          </div>
        )}
        {soundCheck.error && !startError && (
          <p className="form-error" role="alert" data-testid="sound-check-error">
            {soundCheck.error}
          </p>
        )}
        {check?.sampleText && (phase === 'playing' || phase === 'finished') && (
          <p className="field-help">
            The sentence that is played: <q>{check.sampleText}</q>
          </p>
        )}
        {check?.sample === 'tone' && (phase === 'playing' || phase === 'finished') && !demo && (
          <p className="field-help">This Mac has no English voice, so a few tones are played instead of a sentence. Tones do not become text.</p>
        )}
        {(phase === 'playing' || phase === 'finished') && check?.meetingId && (
          <div className="sound-check-captions" role="region" aria-label="Captions of the played sentence" data-testid="sound-check-captions" data-count={turns.length}>
            {turns.length === 0 ? (
              <p className="muted">{phase === 'playing' ? 'Listening. The text appears here.' : 'No text appeared.'}</p>
            ) : (
              // No "explain on click" here: this is a test, not a meeting.
              <AssistantContext.Provider value={null}>
                {turns.map((view) => (
                  <TurnRow key={view.turn.id} view={view} speaker={speakers[view.turn.speakerKey]} meetingStartedAt={null} preferredLang={preferredLang} />
                ))}
              </AssistantContext.Provider>
            )}
          </div>
        )}
        {turns.length > 0 && translatable.length > 0 && canTranslate && (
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
        {phase === 'finished' && check?.meetingId && (
          <p className="setup-result" data-tone={turns.length > 0 && (demo || systemHeard) ? 'ok' : 'warn'} data-testid="sound-check-result" role="status">
            {turns.length === 0
              ? 'No text appeared. Check the speech service in the step before this one, and that sound from this Mac arrives (see above).'
              : demo
                ? 'The sound of this Mac arrives, and text appears. In a real meeting, a speech service writes the text from the sound.'
                : 'Captions are working: the sentence was heard and written as text.'}
          </p>
        )}
        {systemResult && systemResult.tone !== 'ok' && !startError && (
          <>
            <p className="setup-result" data-tone={systemResult.tone} data-testid="capture-result-system-audio" role="status">
              {systemResult.text}
            </p>
            <div className="setup-actions">
              <button type="button" className="button" onClick={() => openPane('system-audio')}>
                Open System Settings
              </button>
            </div>
          </>
        )}
        {system.state === 'problem' && !systemResult && !startError && (
          <div className="setup-actions">
            <button type="button" className="button" onClick={() => openPane('system-audio')}>
              Open System Settings
            </button>
          </div>
        )}
      </section>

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

/* ----------------------------------------------- translation and summaries */

/** How each connection is offered, in the reader's words (the Settings screen keeps its own, more technical wording). */
const CLAUDE_CHOICES: Record<LlmBackendId, { title: string; help: string }> = {
  'claude-subscription': {
    title: 'Use my Claude subscription',
    help: 'For people who pay for a Claude plan. You sign in once on this Mac. What Note Taker uses counts toward the limits of your plan.',
  },
  'anthropic-api': {
    title: 'Use an API key',
    help: 'For people who have an API key from Anthropic, the company that makes Claude. You pay Anthropic for what Note Taker uses.',
  },
};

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
  // The status is only known after a request: make one tiny one the first time this screen shows an unchecked connection.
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
  const tested = claude.result?.ok ? `It answered after ${(claude.result.firstTextMs / 1000).toFixed(1)} s.` : null;
  return (
    <>
      <h2>Translation and summaries</h2>
      <p className="onboarding-lead">
        Note Taker uses Claude, an AI assistant, to translate captions into your language and to write summaries, explanations and meeting notes. Captions
        work without it, so you can also do this later.
      </p>
      <p className="onboarding-lead">You need one of two things: a paid Claude plan, or an API key for Claude.</p>
      <fieldset className="choice-list" aria-label="How Note Taker reaches Claude">
        {LLM_BACKEND_IDS.map((id) => (
          <label key={id} className="choice" data-testid={`claude-choice-${id}`}>
            <input type="radio" name="llm-backend" value={id} checked={backend === id} onChange={() => void onChange({ llmBackend: id }).catch(() => undefined)} />
            <span className="choice-text">
              <strong>{CLAUDE_CHOICES[id].title}</strong>
              <span className="field-help">{CLAUDE_CHOICES[id].help}</span>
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
          <h3>Sign in once on this Mac</h3>
          <p>
            Signing in happens in two other apps: Terminal, an app that is already on every Mac, and your web browser. Note Taker never sees your
            password. You do this only once.
          </p>
          <ol className="onboarding-list">
            <li>Press "Copy" below. It copies one line of text.</li>
            <li>Open the Terminal app: press ⌘ and the space bar together, type Terminal, press Return.</li>
            <li>Paste the line into the Terminal window (⌘ V) and press Return.</li>
            <li>Your browser opens. Sign in to Claude there and allow the connection.</li>
            <li>Come back here and press "Check again".</li>
          </ol>
          <div className="command-row">
            <code className="command" data-testid="claude-command">
              {view.claudeSignInCommand}
            </code>
            <button type="button" className="button button-primary" data-testid="copy-claude-command" onClick={onCopy}>
              {claude.copied ? 'Copied' : 'Copy'}
            </button>
          </div>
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

/* ------------------------------------------------------------------ ready */

type DoneProps = {
  status: SetupStatus | null;
  onGoto: (step: OnboardingStepId) => void;
  onFinish: (start: boolean) => void;
  /** Finishes setup and opens Settings, where the glossary is. Without it the glossary is not mentioned. */
  onOpenGlossary?: () => void;
};

export function DoneStep({ status, onGoto, onFinish, onOpenGlossary }: DoneProps): React.JSX.Element {
  if (!status) return <Loading />;
  // Translation is not needed for a first caption: it is offered on its own line, not listed as missing.
  const split = splitReady(status);
  const claude = itemOf(status, 'claude');
  const without = (items: SetupItem[]): SetupItem[] => items.filter((item) => item.id !== 'claude');
  const [ready, demo, todo] = [without(split.ready), without(split.standIns), without(split.notReady)];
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
      <h2 data-testid="done-title">{todo.length === 0 && demo.length === 0 ? 'You are ready' : status.canStart ? 'Ready to start' : 'Almost there'}</h2>
      {group('Ready', ready, 'done-ready', null)}
      {group('Demo mode', demo, 'done-stand-ins', 'Change')}
      {group('Still to do', todo, 'done-not-ready', 'Set up')}
      <p className="onboarding-lead">
        {status.canStart
          ? 'Press Start when your meeting begins. Captions appear as soon as someone speaks.'
          : 'You can press Start anyway. Note Taker then tells you what is missing. Setup stays under Settings.'}
      </p>
      <div className="setup-actions">
        <button type="button" className="button button-primary" data-testid="onboarding-start" onClick={() => onFinish(true)}>
          Start a meeting now
        </button>
        <button type="button" className="button" data-testid="onboarding-finish" onClick={() => onFinish(false)}>
          Finish
        </button>
      </div>

      {/* After the first caption, not before it: captions do not need Claude. */}
      <section className="setup-card" data-testid="done-translation" data-state={claude.state}>
        <h3>Translation and summaries</h3>
        <ItemStatus item={claude} />
        {claude.state !== 'ready' && claude.state !== 'demo' && (
          <div className="setup-actions">
            <button type="button" className="button" data-testid="open-translation" onClick={() => onGoto('claude')}>
              Turn on translation and summaries
            </button>
            <span className="field-help">Takes about a minute. You can also do it after your first meeting, from Settings.</span>
          </div>
        )}
      </section>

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
