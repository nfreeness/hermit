import { useMemo, useRef } from 'react';
import type { NumberShortcutTarget, ShortcutOverrides } from '@hermit/protocol';
import { Dialog } from './ui/Dialog';
import { Kbd } from './ui/Kbd';
import { Button } from './ui/Button';
import { Tip } from './ui/Tooltip';
import { XIcon } from './Icons';
import {
  SHORTCUT_DEFINITIONS,
  SESSION_SLOT_IDS,
  effectiveShortcuts,
  formatCombo,
  secondaryNumberLabel,
  shortcutGroups,
  type ShortcutId,
  type ShortcutPlatform,
} from '../shortcuts/registry';
import { t } from '@lingui/core/macro';

interface Props {
  open: boolean;
  overrides: ShortcutOverrides;
  platform: ShortcutPlatform;
  primaryNumberTarget: NumberShortcutTarget;
  onClose: () => void;
  onOpenSettings: () => void;
}

/**
 * `⌘/` cheat sheet. It reads the same registry and overrides as the settings
 * page, so a rebound key is shown here immediately.
 */
export function ShortcutHelpDialog({ open, overrides, platform, primaryNumberTarget, onClose, onOpenSettings }: Props) {
  const closeRef = useRef<HTMLButtonElement>(null);
  // One table for the whole sheet: `formatShortcut` would rebuild it per row.
  const effective = useMemo(() => effectiveShortcuts(overrides, platform), [overrides, platform]);
  if (!open) return null;

  const labelFor = (id: ShortcutId): string => {
    const combo = effective.get(id);
    return combo ? formatCombo(combo, platform) : '';
  };

  const helpLabel = labelFor('shortcut-help');
  const slotLabels = SESSION_SLOT_IDS.map(labelFor).filter(Boolean);
  const secondaryRow = secondaryNumberLabel(platform);
  const chatsLabel = t`切换会话`;
  const tabsLabel = t`切换标签页`;

  return (
    <Dialog label={t`键盘快捷键`} className="shortcut-dialog" onClose={onClose} initialFocus={closeRef}>
      <header className="shortcut-dialog-head">
        <div>
          <h2>{t`键盘快捷键`}</h2>
        </div>
        <div className="shortcut-dialog-tools">
          {helpLabel && <Kbd>{helpLabel}</Kbd>}
          <Tip text={t`关闭`} side="bottom">
            <Button ref={closeRef} variant="icon" onClick={onClose} aria-label={t`关闭`}>
              <XIcon size={17} />
            </Button>
          </Tip>
        </div>
      </header>

      <div className="shortcut-dialog-body hm-scroll-auto">
        {shortcutGroups().map((group) => {
          const rows = SHORTCUT_DEFINITIONS.filter(
            (definition) => definition.group === group.id && !definition.hiddenInSettings,
          );
          if (rows.length === 0) return null;
          return (
            <section key={group.id} className="shortcut-dialog-group">
              <h3>{group.label}</h3>
              <dl>
                {rows.map((definition) => {
                  const label = labelFor(definition.id);
                  return (
                    <div key={definition.id} className="shortcut-dialog-row">
                      <dt>{definition.label}</dt>
                      <dd>
                        {label ? <Kbd>{label}</Kbd> : <span className="shortcut-dialog-unbound">{t`未绑定`}</span>}
                      </dd>
                    </div>
                  );
                })}
                {group.id === 'conversation' && (
                  <>
                    <div className="shortcut-dialog-row">
                      <dt>{primaryNumberTarget === 'chats' ? chatsLabel : tabsLabel}</dt>
                      <dd>
                        {slotLabels.length === 0 ? (
                          <span className="shortcut-dialog-unbound">{t`未绑定`}</span>
                        ) : (
                          <>
                            <Kbd>{slotLabels[0]}</Kbd>
                            {slotLabels.length > 1 && (
                              <>
                                <span className="shortcut-dialog-range">…</span>
                                <Kbd>{slotLabels[slotLabels.length - 1]}</Kbd>
                              </>
                            )}
                            {slotLabels.length < SESSION_SLOT_IDS.length && (
                              <span className="shortcut-dialog-range">{t`（部分已改绑）`}</span>
                            )}
                          </>
                        )}
                      </dd>
                    </div>
                    <div className="shortcut-dialog-row">
                      <dt>{primaryNumberTarget === 'chats' ? tabsLabel : chatsLabel}</dt>
                      <dd>
                        <Kbd>{secondaryRow}</Kbd>
                      </dd>
                    </div>
                  </>
                )}
              </dl>
            </section>
          );
        })}
      </div>

      <footer className="shortcut-dialog-foot">
        <Button variant="ghost" size="sm" onClick={onOpenSettings}>
          {t`改快捷键`}
        </Button>
      </footer>
    </Dialog>
  );
}
