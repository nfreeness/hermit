import { useMemo, useRef } from 'react';
import type { ShortcutOverrides } from '@hermit/protocol';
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
  type ShortcutDefinition,
  type ShortcutId,
  type ShortcutPlatform,
} from '../shortcuts/registry';
import { t } from '@lingui/core/macro';
import { i18n } from '../i18n/core';

interface Props {
  open: boolean;
  overrides: ShortcutOverrides;
  platform: ShortcutPlatform;
  onClose: () => void;
  onOpenSettings: () => void;
}

function buildGroups(): { id: ShortcutDefinition['group']; label: string }[] {
  return [
    { id: 'conversation', label: t`会话` },
    { id: 'panels', label: t`面板` },
    { id: 'system', label: t`系统` },
    { id: 'input', label: t`输入` },
  ];
}

let GROUPS = buildGroups();
i18n.on('change', () => {
  GROUPS = buildGroups();
});

/**
 * `⌘/` cheat sheet. It reads the same registry and overrides as the settings
 * page, so a rebound key is shown here immediately.
 */
export function ShortcutHelpDialog({ open, overrides, platform, onClose, onOpenSettings }: Props) {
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

  return (
    <Dialog label={t`键盘快捷键`} className="shortcut-dialog" onClose={onClose} initialFocus={closeRef}>
      <header className="shortcut-dialog-head">
        <div>
          <h2>{t`键盘快捷键`}</h2>
          <p>{t`所有绑定都能在设置里改。改动同步到每一台设备。`}</p>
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
        {GROUPS.map((group) => {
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
                  <div className="shortcut-dialog-row">
                    <dt>{t`切换第 1–9 个会话`}</dt>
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
