import { useEffect, useId, useRef, useState } from 'react';

export type MenuItem = {
  id: string;
  label: string;
  /** Shown after the label, muted (a count, a shortcut). */
  detail?: string;
  disabled?: boolean;
  /** The item's view is the one showing. */
  checked?: boolean;
  onSelect: () => void;
};

/**
 * The bottom bar's "More" menu: what does not fit in the bar as a button of its
 * own. It opens upward from its button, closes on a choice, on Escape and on a
 * press anywhere else, and is never left open over the captions.
 */
export function OverflowMenu({ items, label = 'More' }: { items: readonly MenuItem[]; label?: string }): React.JSX.Element | null {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLSpanElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();

  useEffect(() => {
    if (!open) return;
    const onPointer = (e: PointerEvent): void => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('pointerdown', onPointer);
    return () => window.removeEventListener('pointerdown', onPointer);
  }, [open]);
  // Opened from the keyboard or the mouse, the first item has the focus: arrows and Enter work at once.
  useEffect(() => {
    if (open) rootRef.current?.querySelector<HTMLButtonElement>('[role=menuitem]:not(:disabled)')?.focus({ preventScroll: true });
  }, [open]);

  if (items.length === 0) return null;
  const close = (refocus: boolean): void => {
    setOpen(false);
    if (refocus) buttonRef.current?.focus({ preventScroll: true });
  };
  return (
    <span
      ref={rootRef}
      className="bar-menu"
      onKeyDown={(e) => {
        if (!open) return;
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          close(true);
        } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          const all = [...(rootRef.current?.querySelectorAll<HTMLButtonElement>('[role=menuitem]:not(:disabled)') ?? [])];
          const at = all.indexOf(document.activeElement as HTMLButtonElement);
          all[(at + (e.key === 'ArrowDown' ? 1 : all.length - 1)) % all.length]?.focus({ preventScroll: true });
        }
      }}
    >
      <button
        ref={buttonRef}
        type="button"
        className="button bar-menu-button"
        data-testid="bar-menu-button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={menuId}
        aria-label={label}
        title={label}
        onClick={() => setOpen((value) => !value)}
      >
        <span aria-hidden="true">⋯</span>
      </button>
      <div id={menuId} className="bar-menu-list" role="menu" aria-label={label} hidden={!open} data-testid="bar-menu">
        {items.map((item) => (
          <button
            key={item.id}
            type="button"
            role="menuitem"
            className="bar-menu-item"
            data-testid={`bar-menu-${item.id}`}
            aria-checked={item.checked}
            disabled={item.disabled}
            onClick={() => {
              close(false);
              item.onSelect();
            }}
          >
            <span>{item.label}</span>
            {item.detail && <span className="bar-menu-detail">{item.detail}</span>}
          </button>
        ))}
      </div>
    </span>
  );
}
