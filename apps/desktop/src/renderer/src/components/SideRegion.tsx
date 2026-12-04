import { useId } from 'react';

export type SideTab<Id extends string = string> = {
  id: Id;
  label: string;
  /** Tooltip of the tab. */
  hint?: string;
  /** Kept mounted while another tab shows (an answer being written is not lost); it is told through its own props whether it shows. */
  content: React.ReactNode;
};

type Props<Id extends string> = {
  /** Accessible name of the region. */
  label: string;
  tabs: readonly SideTab<Id>[];
  /** The tab that shows, or null when the region is closed. */
  active: Id | null;
  /** A tab was pressed (the one showing: close), or the region was closed (null). */
  onSelect: (id: Id | null) => void;
};

/**
 * The one place for everything that is on demand next to the captions: key
 * points, the catch-up summary, questions and answers. One of them shows at a
 * time.
 *
 * Closed, it is not there at all (M4-D-07): no column, no strip, no tabs. It is
 * opened from outside (the bottom bar, or a saved meeting's page); the tabs
 * inside only switch between the views while it is open. It stays mounted
 * while closed, so an answer being written is kept.
 *
 * Open (styles.css):
 *  - on a wide window it is a column beside the captions. Opening or closing
 *    it re-wraps them once; the caption list keeps the reading position;
 *  - on a narrow window it is a sheet of fixed height under the captions. The
 *    caption list ends above it, so the line being spoken stays visible.
 * Nothing in here is ever drawn over the captions.
 */
export function SideRegion<Id extends string>({ label, tabs, active, onSelect }: Props<Id>): React.JSX.Element {
  const baseId = useId();
  const open = active !== null && tabs.some((tab) => tab.id === active);
  return (
    <aside
      className="side-region"
      aria-label={label}
      data-open={open}
      data-tab={open ? active : ''}
      data-testid="side-region"
      hidden={!open}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && open && !e.defaultPrevented) {
          e.preventDefault();
          e.stopPropagation();
          onSelect(null);
        }
      }}
    >
      <div className="side-region-head">
        <div className="side-tabs" role="tablist" aria-label={label}>
          {tabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              className="side-tab"
              id={`${baseId}-tab-${tab.id}`}
              aria-selected={open && active === tab.id}
              aria-controls={`${baseId}-panel-${tab.id}`}
              title={tab.hint}
              data-testid={`side-tab-${tab.id}`}
              onClick={() => onSelect(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>
        {open && (
          <button type="button" className="side-close" aria-label="Close this panel" title="Close" onClick={() => onSelect(null)}>
            <span aria-hidden="true">✕</span>
          </button>
        )}
      </div>
      {tabs.map((tab) => (
        <div
          key={tab.id}
          role="tabpanel"
          className="side-region-body"
          id={`${baseId}-panel-${tab.id}`}
          aria-labelledby={`${baseId}-tab-${tab.id}`}
          hidden={!(open && active === tab.id)}
        >
          {tab.content}
        </div>
      ))}
    </aside>
  );
}
