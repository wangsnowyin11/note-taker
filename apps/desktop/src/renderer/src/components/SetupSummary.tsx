/**
 * "Setup" at the top of Settings (M4-A): the same status onboarding shows, one
 * line per item, with the way back into guided setup.
 */
import type { OnboardingStepId, SetupView } from '@shared/index';
import { visibleItems } from '../state/onboarding';
import { ItemStatus } from './onboarding/steps';

type Props = {
  /** null while loading. */
  view: SetupView | null;
  /** Opens guided setup: at a step, or from the start ("Set up again"). */
  onOpenSetup: (step: OnboardingStepId | 'restart') => void;
};

export function SetupSummary({ view, onOpenSetup }: Props): React.JSX.Element {
  return (
    <section className="setup-summary" aria-labelledby="setup-summary-title" data-testid="setup-summary" data-complete={view?.status.complete ?? false}>
      <h2 id="setup-summary-title">Setup</h2>
      {!view ? (
        <p className="muted">Checking…</p>
      ) : (
        <>
          <ul className="setup-summary-list">
            {visibleItems(view.status).map((item) => (
              <li key={item.id} data-state={item.state}>
                <strong>{item.label}</strong>
                <ItemStatus item={item} />
                {item.state !== 'ready' && (
                  <button type="button" className="link-button" onClick={() => onOpenSetup(item.step)}>
                    {item.state === 'demo' ? 'Change' : item.id === 'claude' ? 'Turn on' : 'Set up'}
                  </button>
                )}
              </li>
            ))}
          </ul>
          <div className="setup-actions">
            <button type="button" className="button" data-testid="setup-again" onClick={() => onOpenSetup('restart')}>
              Set up again
            </button>
            <span className="field-help">Goes through the guided setup from the start. Nothing you have set is lost.</span>
          </div>
        </>
      )}
    </section>
  );
}
