import { useState, type ReactNode } from 'react';
import { CheckIcon, ChevronRight } from '../Icons';
import { Select } from '../ui/Select';
import { Sheet } from '../ui/Sheet';
import { usePhoneLayout } from '../../utils/media';

interface SettingOption {
  value: string;
  label: string;
}

function RowText({ label, description }: { label: string; description?: string }) {
  return (
    <span className="settings-row-label">
      <span className="settings-row-title">{label}</span>
      {description && <span className="settings-row-desc">{description}</span>}
    </span>
  );
}

/** A row that opens another page: one target, current value and chevron. */
export function SettingNavRow({
  label,
  description,
  value,
  onClick,
  disabled = false,
  icon,
}: {
  label: string;
  description?: string;
  value?: string;
  onClick: () => void;
  disabled?: boolean;
  icon?: ReactNode;
}) {
  return (
    <button type="button" className="settings-row settings-nav-row" disabled={disabled} onClick={onClick}>
      {icon}
      <RowText label={label} description={description} />
      <span className="settings-row-value">
        {value}
        <ChevronRight size={16} />
      </span>
    </button>
  );
}

/** Read-only information, such as a data-directory path. */
export function SettingStaticRow({
  label,
  description,
  value,
  mono = false,
}: {
  label: string;
  description?: string;
  value?: string;
  mono?: boolean;
}) {
  return (
    <div className="settings-row settings-static-row">
      <RowText label={label} description={description} />
      {value && <span className={`settings-row-value${mono ? ' mono' : ''}`}>{value}</span>}
    </div>
  );
}

/** A whole-row command, such as "新建提示词". */
export function SettingActionRow({
  label,
  icon,
  onClick,
  disabled = false,
  danger = false,
}: {
  label: string;
  icon?: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  danger?: boolean;
}) {
  return (
    <button
      type="button"
      className={`settings-row settings-action-row${danger ? ' is-danger' : ''}`}
      disabled={disabled}
      onClick={onClick}
    >
      {icon}
      <span>{label}</span>
    </button>
  );
}

/**
 * An enum value. Desktop keeps the existing dropdown; a phone opens a bottom
 * sheet so the current value stays on the row and the options get 50px rows.
 */
export function SettingPicker({
  label,
  description,
  value,
  options,
  onChange,
  disabled = false,
  placeholder,
}: {
  label: string;
  description?: string;
  value: string;
  options: SettingOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
  placeholder?: string;
}) {
  const phone = usePhoneLayout();
  const [open, setOpen] = useState(false);
  const selected = options.find((option) => option.value === value);

  if (!phone) {
    return (
      <div className="settings-row">
        <div className="settings-row-label">
          <div>{label}</div>
          {description && <p>{description}</p>}
        </div>
        <Select value={value} options={options} onChange={onChange} label={label} disabled={disabled} />
      </div>
    );
  }

  return (
    <>
      <button
        type="button"
        className="settings-row settings-nav-row settings-picker-row"
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
      >
        <RowText label={label} description={description} />
        <span className="settings-row-value">
          <span className="settings-row-value-text">{selected?.label ?? placeholder ?? value}</span>
          <ChevronRight size={16} />
        </span>
      </button>
      {open && (
        <Sheet title={label} label={label} listRole="radiogroup" onClose={() => setOpen(false)}>
          {options.map((option) => {
            const active = option.value === value;
            return (
              <button
                key={option.value || '__unset__'}
                type="button"
                role="radio"
                aria-checked={active}
                className="session-menu-row"
                onClick={() => {
                  onChange(option.value);
                  setOpen(false);
                }}
              >
                <span className="ctx-menu-label">{option.label}</span>
                {active && <CheckIcon size={16} />}
              </button>
            );
          })}
        </Sheet>
      )}
    </>
  );
}
