import type { UtteranceId } from '@shared/index';
import type { CatchUpView } from '../state/insights';

type ButtonProps = {
  /** False when there is no meeting with text to summarize. */
  enabled: boolean;
  minutes: number;
  /** "Again": the label once a summary is on screen. */
  label?: string;
  /** The global shortcut as the user reads it ("⌃⌥C"), when one is set. */
  shortcut?: string | null;
  onClick: () => void;
  className?: string;
  testId?: string;
};

/** "Catch me up" (PRD 6.3): one press for a short summary of the last minutes, in the reader's language. */
export function CatchUpButton({ enabled, minutes, shortcut, onClick, className = 'button', label = 'Catch me up', testId = 'catch-up-button' }: ButtonProps): React.JSX.Element {
  const what = `A short summary of the last ${minutes === 1 ? 'minute' : `${minutes} minutes`}, in your language`;
  return (
    <button
      type="button"
      className={className}
      disabled={!enabled}
      onClick={onClick}
      title={enabled ? `${what}${shortcut ? ` (${shortcut})` : ''}` : 'Available once a meeting has captions'}
      data-testid={testId}
    >
      {label}
    </button>
  );
}

type CardProps = {
  catchUp: CatchUpView;
  onDismiss: () => void;
  onRetry: () => void;
  /** Full window: a bullet leads to the sentence it is based on. Omitted in the overlay. */
  onShowSource?: (utteranceId: UtteranceId) => void;
};

const span = (minutes: number): string => (minutes === 1 ? 'the last minute' : `the last ${minutes} minutes`);

/**
 * The catch-up summary: a card in the side region (full window) or in the room
 * the overlay grows for it, never in or over the captions. It stays until it is
 * dismissed or replaced by a new one, and says up to when it reads, so an old
 * one is not taken for the last minutes. Bullets appear as they are written.
 */
const CLOCK = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });

export function CatchUpCard({ catchUp, onDismiss, onRetry, onShowSource }: CardProps): React.JSX.Element {
  const { bullets, status, minutes, error } = catchUp;
  return (
    <section className="catch-up-card" aria-label="Catch me up" data-testid="catch-up-card" data-status={status}>
      <header className="catch-up-head">
        <strong>Catch me up</strong>
        {minutes > 0 && (
          <span className="muted">
            {span(minutes)}
            {catchUp.startedAt ? <span data-testid="catch-up-time"> up to {CLOCK.format(catchUp.startedAt)}</span> : null}
          </span>
        )}
        <button type="button" className="catch-up-close" aria-label="Dismiss the summary" title="Dismiss" onClick={onDismiss}>
          <span aria-hidden="true">✕</span>
        </button>
      </header>
      <div className="catch-up-body" role="status" aria-live="polite" aria-busy={status === 'streaming'}>
        {bullets.length > 0 && (
          <ul className="catch-up-list" lang={catchUp.lang || undefined}>
            {bullets.map((bullet, index) => {
              const source = bullet.sourceUtteranceIds[0];
              return (
                <li key={index}>
                  {onShowSource && source !== undefined ? (
                    <button type="button" className="kp-link" title="Show where this was said" onClick={() => onShowSource(source)}>
                      {bullet.text}
                    </button>
                  ) : (
                    bullet.text
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {status === 'streaming' && bullets.length === 0 && <p className="muted">Reading {span(minutes)}…</p>}
        {status === 'done' && bullets.length === 0 && <p className="muted">Nothing was said in {span(minutes)}.</p>}
        {status === 'failed' && (
          <p className="catch-up-error" role="alert" data-error-code={error?.code}>
            {error?.message ?? 'The summary could not be made.'}{' '}
            <button type="button" className="button" onClick={onRetry}>
              Try again
            </button>
          </p>
        )}
      </div>
    </section>
  );
}
