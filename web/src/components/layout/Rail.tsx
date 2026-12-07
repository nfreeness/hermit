import type { ReactNode } from 'react';
import { Tip } from '../ui/Tooltip';
import { t } from '@lingui/core/macro';

interface RailItem {
  id: string;
  label: string;
  icon: ReactNode;
  active?: boolean;
  onClick: () => void;
  /** Hover intent for destinations that own a secondary panel. Only a fine
      pointer can peek; touch keeps its click/drawer gesture. */
  onPeekEnter?: () => void;
  onPeekLeave?: () => void;
  /** Start the destination's chunk before the click lands. */
  onPreload?: () => void;
  /** Small attention dot, e.g. an update is available or ready. */
  badge?: 'accent' | 'success' | 'danger';
  /** 0–100 in-place progress ring (the update download). */
  progress?: number;
}

interface Props {
  items: RailItem[];
  footer: RailItem[];
  onDoubleClick?: () => void;
}

function RailButton({ item }: { item: RailItem }) {
  const progress = item.progress === undefined ? null : Math.min(100, Math.max(0, item.progress));
  return (
    <Tip text={item.label} side="right">
      <button
        className={`rail-item${item.active ? ' active' : ''}`}
        aria-label={item.label}
        aria-current={item.active ? 'page' : undefined}
        aria-busy={progress !== null || undefined}
        onClick={item.onClick}
        onFocus={() => item.onPreload?.()}
        onPointerEnter={(event) => {
          if (event.pointerType === 'mouse') {
            item.onPreload?.();
            item.onPeekEnter?.();
          }
        }}
        onPointerLeave={(event) => {
          if (event.pointerType === 'mouse') item.onPeekLeave?.();
        }}
      >
        {progress !== null && (
          <svg className="rail-progress" viewBox="0 0 22 22" aria-hidden="true">
            <circle className="rail-progress-track" cx="11" cy="11" r="9.5" />
            <circle
              className="rail-progress-value"
              cx="11"
              cy="11"
              r="9.5"
              pathLength={100}
              strokeDasharray={`${progress} 100`}
            />
          </svg>
        )}
        <span className="rail-icon">{item.icon}</span>
        {item.badge && <span className="rail-badge" data-tone={item.badge} aria-hidden="true" />}
      </button>
    </Tip>
  );
}

/**
 * The fixed 52px navigation rail: primary destinations on top, settings and
 * remote at the bottom. It sits outside the content card and shares the shell
 * surface with the title bar.
 */
export function Rail({ items, footer, onDoubleClick }: Props) {
  return (
    <nav
      className="app-rail"
      aria-label={t`主菜单`}
      onDoubleClick={(event) => {
        // Only the empty rail toggles the sidebar; a double click that lands on
        // a button is the user's own gesture.
        if (!onDoubleClick) return;
        const target = event.target as Element | null;
        if (target?.closest('button, a, input, [role="button"]')) return;
        onDoubleClick();
      }}
    >
      <div className="rail-scroll hm-scroll-hidden">
        {items.map((item) => (
          <RailButton key={item.id} item={item} />
        ))}
      </div>
      <div className="rail-footer">
        {footer.map((item) => (
          <RailButton key={item.id} item={item} />
        ))}
      </div>
    </nav>
  );
}
