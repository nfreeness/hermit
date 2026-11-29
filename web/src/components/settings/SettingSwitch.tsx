import { Switch } from '../ui/Switch';

/** One label/description row with a switch, shared by the settings tabs. */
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
  return (
    <div className="settings-row">
      <div className="settings-row-label">
        <div>{label}</div>
        {description && <p>{description}</p>}
      </div>
      <Switch checked={checked} label={label} onChange={onChange} disabled={disabled} />
    </div>
  );
}
