/**
 * Binary switch. The visual contract lives in `styles/controls.css`
 * (`.hm-switch`); callers own layout only. Settings rows compose this with
 * their label via `SettingSwitch`.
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
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className={`hm-switch ${checked ? 'on' : ''}${className ? ` ${className}` : ''}`}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      <span className="hm-switch-thumb" />
    </button>
  );
}
