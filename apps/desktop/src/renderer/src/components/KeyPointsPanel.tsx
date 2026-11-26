type Props = {
  open: boolean;
  onToggle: () => void;
};

/**
 * Reserved region for the M3 rolling key points (PRD 6.3, right-hand panel).
 * Only the collapsible shell exists; it is rendered when
 * `FEATURES.keyPointsPanel` is on. The captions column gives up width to it
 * and nothing else on the screen moves.
 */
export function KeyPointsPanel({ open, onToggle }: Props): React.JSX.Element {
  return (
    <aside className="side-panel" data-open={open} aria-label="Key points">
      <button
        type="button"
        className="side-panel-toggle"
        aria-expanded={open}
        aria-controls="key-points-body"
        onClick={onToggle}
        title={open ? 'Hide key points' : 'Show key points'}
      >
        <span aria-hidden="true">{open ? '›' : '‹'}</span>
        <span className={open ? '' : 'visually-hidden'}>Key points</span>
      </button>
      <div id="key-points-body" className="side-panel-body" hidden={!open}>
        <p className="muted">Key points, decisions and action items will appear here in a later version.</p>
      </div>
    </aside>
  );
}
