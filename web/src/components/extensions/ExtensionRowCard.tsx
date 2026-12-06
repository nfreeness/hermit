import type { ReactNode } from 'react';
import { Switch } from '../ui/Switch';
import { Tip } from '../ui/Tooltip';
import { t } from '@lingui/core/macro';

/**
 * One row in the extensions pages: glyph, name with its badges, a one-line
 * description, and a single control on the right. Plugins and skills differ
 * only in what they pass in, so the row's geometry lives here once.
 */
export function ExtensionRowCard({
  title,
  description,
  titleExtra,
  glyph,
  control,
  openable = false,
  onOpen,
  ariaLabel,
}: {
  title: string;
  description?: string | null;
  /** Version, scope or kind, shown beside the name. */
  titleExtra?: ReactNode;
  /** The module's icon; omitted for modules that have none. */
  glyph?: ReactNode;
  /** A switch or a state label; omitted when the row is read-only. */
  control?: ReactNode;
  openable?: boolean;
  onOpen?: () => void;
  ariaLabel?: string;
}) {
  return (
    <article className="ext-row-card">
      {openable && (
        <button
          type="button"
          className="ext-row-card-open"
          aria-label={ariaLabel ?? t`查看 ${title} 详情`}
          onClick={onOpen}
        />
      )}
      {glyph !== undefined && (
        <span className="ext-row-glyph" aria-hidden="true">
          {glyph}
        </span>
      )}
      <div className="ext-row-main">
        <div className="ext-row-title">
          <h4>
            <span className="ext-row-name">{title}</span>
          </h4>
          {titleExtra}
        </div>
        {description && <p className="ext-row-desc">{description}</p>}
      </div>
      {control !== undefined && <div className="ext-row-side">{control}</div>}
    </article>
  );
}

/** The switch every writable extension row shares. */
export function ExtensionRowToggle({
  title,
  enabled,
  busy,
  onToggle,
}: {
  title: string;
  enabled: boolean;
  busy: boolean;
  onToggle: (next: boolean) => void;
}) {
  return (
    <Tip text={enabled ? t`停用` : t`启用`}>
      <span className="ext-toggle-tip">
        <Switch
          checked={enabled}
          disabled={busy}
          label={t`${enabled ? t`停用` : t`启用`} ${title}`}
          onChange={onToggle}
        />
      </span>
    </Tip>
  );
}
