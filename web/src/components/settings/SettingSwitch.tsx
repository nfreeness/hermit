import { useId } from 'react';
import { useSwitchMotion } from '../ui/useSwitchMotion';

/**
 * One label/description row with a switch. The row itself is the switch: a
 * phone-sized row is the target, not the 36×20 track inside it. The track is
 * drawn as a passive indicator, so the whole row owns the ARIA state and the
 * keyboard focus.
 */
export function SettingSwitch({
  checked,
  label,
  description,
  onChange,
  disabled = false,
}: {
  checked: boolean;
  label: string;
  description?: string;
  onChange: (next: boolean) => void;
  disabled?: boolean;
}) {
  const descriptionId = useId();
  const motion = useSwitchMotion(checked);
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      aria-describedby={description ? descriptionId : undefined}
      className={`settings-row settings-switch-row${checked ? ' is-on' : ''}`}
      disabled={disabled}
      onClick={() => motion.toggle(onChange)}
    >
      <span className="settings-row-label">
        <span className="settings-row-title">{label}</span>
        {description && (
          <span className="settings-row-desc" id={descriptionId}>
            {description}
          </span>
        )}
      </span>
      <span className={`hm-switch${checked ? ' on' : ''}${motion.animating ? ' is-motion' : ''}`} aria-hidden="true">
        <span className="hm-switch-thumb" />
      </span>
    </button>
  );
}
