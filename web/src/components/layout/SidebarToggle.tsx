import { t } from '@lingui/core/macro';
import { useShortcutLabel } from '../../shortcuts/useShortcut';
import { Kbd } from '../ui/Kbd';
import { TipItem } from '../ui/TooltipGroup';
import { PanelLeftIcon } from '../Icons';

interface Props {
  collapsed: boolean;
  onToggle: () => void;
  onPeekEnter?: () => void;
  onPeekLeave?: () => void;
}

/**
 * The main sidebar's collapse/expand toggle. It lives in the sidebar's own
 * top bar while the column is docked, and moves into the conversation or page
 * header while the column is collapsed.
 */
export function SidebarToggle({ collapsed, onToggle, onPeekEnter, onPeekLeave }: Props) {
  const shortcut = useShortcutLabel('toggle-sidebar');
  return (
    <TipItem
      text={
        collapsed ? (
          shortcut ? (
            <>
              {t`展开主侧栏`} <Kbd>{shortcut}</Kbd>
            </>
          ) : (
            t`展开主侧栏`
          )
        ) : shortcut ? (
          <>
            {t`收起主侧栏`} <Kbd>{shortcut}</Kbd>
          </>
        ) : (
          t`收起主侧栏`
        )
      }
      side="bottom"
    >
      <button
        className="btn-icon sidebar-toggle"
        onClick={onToggle}
        onPointerEnter={(event) => {
          if (event.pointerType === 'mouse') onPeekEnter?.();
        }}
        onPointerLeave={(event) => {
          if (event.pointerType === 'mouse') onPeekLeave?.();
        }}
        aria-label={collapsed ? t`展开主侧栏` : t`收起主侧栏`}
      >
        <PanelLeftIcon size={17} />
      </button>
    </TipItem>
  );
}
