import type { ReactNode, Ref } from 'react';

/**
 * One row for both composer palettes: `@` candidates and `/` commands.
 *
 * The name leads, then an optional alias, then a right-hand seat holding the
 * hint, the detail column and the trailing control. Everything in the seat is
 * laid out on every row — the hint only changes visibility — so highlighting a
 * row never moves its name or its detail.
 */
export function PaletteRow({
  active,
  icon,
  name,
  alias,
  detail,
  hint,
  action,
  mono = false,
  onPick,
  onHover,
  ref,
}: {
  active: boolean;
  icon?: ReactNode;
  name: ReactNode;
  alias?: ReactNode;
  /** Secondary text pinned to the row's right edge: a location or a summary. */
  detail?: ReactNode;
  /** Caption revealed on the highlighted row; its seat is always reserved. */
  hint?: ReactNode;
  /** Trailing control with its own hit area (the folder drill chevron). */
  action?: ReactNode;
  /** Paths are code; a conversation title or a command name is prose. */
  mono?: boolean;
  accent?: boolean;
  onPick: () => void;
  onHover?: () => void;
  /** The palette holds this to keep the highlighted row in view. */
  ref?: Ref<HTMLButtonElement>;
}) {
  return (
    <button
      ref={ref}
      type="button"
      role="option"
      aria-selected={active}
      className={`menu-row${active ? ' active' : ''}`}
      onMouseMove={onHover}
      onMouseDown={(event) => {
        event.preventDefault();
        onPick();
      }}
    >
      {icon ? <span className="menu-row-icon">{icon}</span> : null}
      <span className={`menu-row-name${mono ? ' is-mono' : ''}`}>{name}</span>
      {alias ? <span className="menu-row-alias">{alias}</span> : null}
      <span className="menu-row-seat">
        {hint ? (
          <span className="menu-row-hint" aria-hidden="true">
            {hint}
          </span>
        ) : null}
        {detail ? <span className="menu-row-detail">{detail}</span> : null}
        {action}
      </span>
    </button>
  );
}
