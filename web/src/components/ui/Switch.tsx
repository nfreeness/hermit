/**
 * Binary switch. The visual contract lives in `styles/controls.css`
 * (`.hm-switch`); callers own layout only. Settings rows compose this with
 * their label via `SettingSwitch`.
 *
 * `indeterminate` is for a value Claude Code decides from the account, plan or
 * a server-side flag: the track shows a dash instead of claiming on/off, and
 * clicking it picks "on" explicitly.
 */
export function Switch({
  checked,
  indeterminate = false,
  label,
  onChange,
  className,
  disabled = false,
}: {
  checked: boolean;
  indeterminate?: boolean;
  label: string;
  onChange: (next: boolean) => void;
  className?: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={indeterminate ? 'mixed' : checked}
      aria-label={label}
      className={`hm-switch ${indeterminate ? 'indeterminate' : checked ? 'on' : ''}${
        className ? ` ${className}` : ''
      }`}
      disabled={disabled}
      onClick={() => onChange(indeterminate ? true : !checked)}
    >
      <span className="hm-switch-thumb" />
    </button>
  );
}
