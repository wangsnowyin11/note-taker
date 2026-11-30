import type { OnboardingStepId, PrivacyPaneId, SessionError } from '@shared/index';
import { errorCopy, type ErrorAction } from '../lib/errors';
import { stripTransport } from '../lib/failures';

type Props = {
  error: SessionError;
  onRetry: () => void;
  onOpenSettings: () => void;
  /** Opens the macOS privacy pane where the missing permission is granted. */
  onOpenPrivacy: (pane: PrivacyPaneId) => void;
  onDismiss: () => void;
  /** M4-A: the step of guided setup that deals with this error (from the setup status), and the way there. */
  setupStep?: OnboardingStepId | null;
  onOpenSetup?: (step: OnboardingStepId) => void;
};

const ACTION_LABEL: Record<ErrorAction, string> = {
  retry: 'Try again',
  'open-settings': 'Open Settings',
  'open-microphone-privacy': 'Open System Settings',
  'open-system-audio-privacy': 'Open System Settings',
};

/** Explains a failed session and offers the next step. Sits above the captions without covering them. */
export function ErrorBanner({ error, onRetry, onOpenSettings, onOpenPrivacy, onDismiss, setupStep, onOpenSetup }: Props): React.JSX.Element {
  const copy = errorCopy(error);
  const run: Record<ErrorAction, () => void> = {
    retry: onRetry,
    'open-settings': onOpenSettings,
    'open-microphone-privacy': () => onOpenPrivacy('microphone'),
    'open-system-audio-privacy': () => onOpenPrivacy('system-audio'),
  };
  const detail = stripTransport(error.message);
  return (
    <section className="error-banner" role="alert" data-testid="session-error" data-error-code={error.code}>
      <div className="error-body">
        <h2 className="error-title">{copy.title}</h2>
        <p>{copy.body}</p>
        {copy.steps && (
          <ol className="error-steps">
            {copy.steps.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ol>
        )}
        {detail && (
          <p className="error-detail">
            Detail: {detail} <span className="error-code">({error.code})</span>
          </p>
        )}
      </div>
      <div className="error-actions">
        {copy.actions.map((action, i) => (
          <button key={action} type="button" className={`button ${i === 0 ? 'button-primary' : ''}`} onClick={run[action]}>
            {ACTION_LABEL[action]}
          </button>
        ))}
        {/* M4-A: guided setup shows what is missing and tests it. */}
        {setupStep && onOpenSetup && (
          <button type="button" className="button" data-testid="error-open-setup" onClick={() => onOpenSetup(setupStep)}>
            Check setup
          </button>
        )}
        <button type="button" className="button" onClick={onDismiss}>
          Dismiss
        </button>
      </div>
    </section>
  );
}
