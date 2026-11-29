import { t } from '@lingui/core/macro';
import { ChevronLeftIcon, ChevronRight } from '../Icons';
import { Kbd } from '../ui/Kbd';
import { TipItem } from '../ui/TooltipGroup';
import { useShortcutLabel } from '../../shortcuts/useShortcut';
import { moveNavigation } from '../../state/navigation';
import { useNavigationStatus } from '../../state/useNavigationHistory';

/**
 * Back and forward for the 会话 tab, in the title bar. Expanded, the pair sits
 * at the end of the conversation column so it lines up with the sidebar
 * header's activity and search buttons; collapsed, it follows the sidebar
 * toggle. The buttons join the lead's `TipGroup`, so the tip slides between
 * them instead of popping a second bubble.
 */
export function HistoryControls() {
  const { canBack, canForward } = useNavigationStatus('chat');
  const backShortcut = useShortcutLabel('history-back');
  const forwardShortcut = useShortcutLabel('history-forward');

  return (
    <div className="titlebar-history">
      <TipItem
        text={
          backShortcut ? (
            <>
              {t`后退`} <Kbd>{backShortcut}</Kbd>
            </>
          ) : (
            t`后退`
          )
        }
        side="bottom"
      >
        <button
          className="btn-icon"
          disabled={!canBack}
          onClick={() => moveNavigation('chat', 'back')}
          aria-label={t`后退`}
        >
          <ChevronLeftIcon size={17} />
        </button>
      </TipItem>
      <TipItem
        text={
          forwardShortcut ? (
            <>
              {t`前进`} <Kbd>{forwardShortcut}</Kbd>
            </>
          ) : (
            t`前进`
          )
        }
        side="bottom"
      >
        <button
          className="btn-icon"
          disabled={!canForward}
          onClick={() => moveNavigation('chat', 'forward')}
          aria-label={t`前进`}
        >
          <ChevronRight size={17} />
        </button>
      </TipItem>
    </div>
  );
}
