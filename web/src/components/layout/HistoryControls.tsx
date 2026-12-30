import { t } from '@lingui/core/macro';
import { ChevronLeftIcon, ChevronRight } from '../Icons';
import { Kbd } from '../ui/Kbd';
import { TipItem } from '../ui/TooltipGroup';
import { useShortcutLabel } from '../../shortcuts/useShortcut';
import { moveNavigation } from '../../state/navigation';
import { useNavigationStatus } from '../../state/useNavigationHistory';

/**
 * Back and forward for the window's non-settings trail. While the sidebar is
 * docked the pair sits at the right edge of the sidebar's top bar; collapsed,
 * it follows the expand toggle in the conversation or page header. The buttons
 * join the surrounding `TipGroup`, so the tip slides between them instead of
 * popping a second bubble.
 */
export function HistoryControls() {
  const { canBack, canForward } = useNavigationStatus();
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
        <button className="btn-icon" disabled={!canBack} onClick={() => moveNavigation('back')} aria-label={t`后退`}>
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
          onClick={() => moveNavigation('forward')}
          aria-label={t`前进`}
        >
          <ChevronRight size={17} />
        </button>
      </TipItem>
    </div>
  );
}
