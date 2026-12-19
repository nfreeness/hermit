import { useSwitchMotion } from './useSwitchMotion';

/**
 * Binary switch. The visual contract lives in `styles/controls.css`
 * (`.hm-switch`); callers own layout only. Settings rows whose whole row is
 * the control use `components/settings/SettingSwitch.tsx`, which draws the
 * same `.hm-switch` track as a passive indicator instead of mounting this
 * button inside the row button.
 *
 * A switch is strictly on/off: ARIA treats `aria-checked="mixed"` on
 * `role="switch"` as `false`, so a value the CLI picks per account is shown as
 * off and described in words beside the control instead.
 */
export function Switch({
  checked,
  label,
  onChange,
  className,
  disabled = false,
}: {
  checked: boolean;
  label: string;
  onChange: (next: boolean) => void;
  className?: string;
  disabled?: boolean;
}) {
  const motion = useSwitchMotion(checked);
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className={`hm-switch ${checked ? 'on' : ''}${motion.animating ? ' is-motion' : ''}${className ? ` ${className}` : ''}`}
      disabled={disabled}
      onClick={() => motion.toggle(onChange)}
    >
      <span className="hm-switch-thumb" />
    </button>
  );
}
