/**
 * Editing primitives for one settings field. Each keeps a local draft and
 * commits on blur or Enter, so a re-render never rewrites what is being typed.
 */

import { useEffect, useMemo, useState } from 'react';
import { t } from '@lingui/core/macro';
import { Input } from '../../ui/Input';
import { Select } from '../../ui/Select';
import { Textarea } from '../../ui/Textarea';
import { MANAGED_KEYS, type Field } from './schema';

export function TextField({
  value,
  placeholder,
  ariaLabel,
  mono,
  onCommit,
}: {
  value: string;
  placeholder?: string;
  ariaLabel: string;
  mono?: boolean;
  onCommit: (next: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  return (
    <Input
      className={`settings-field${mono ? ' mono' : ''}`}
      value={draft}
      placeholder={placeholder}
      aria-label={ariaLabel}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => {
        if (draft !== value) onCommit(draft.trim());
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          if (draft !== value) onCommit(draft.trim());
          else event.currentTarget.blur();
        }
      }}
    />
  );
}

export function NumberField({
  value,
  field,
  onCommit,
}: {
  value: number | undefined;
  field: Field;
  onCommit: (next: number | null) => void;
}) {
  const [draft, setDraft] = useState(value === undefined ? '' : String(value));
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setDraft(value === undefined ? '' : String(value));
    setError(null);
  }, [value]);
  const commit = () => {
    const trimmed = draft.trim();
    if (!trimmed) {
      setError(null);
      if (value !== undefined) onCommit(null);
      return;
    }
    const number = Number(trimmed);
    if (!Number.isFinite(number)) {
      setError(t`请输入数字`);
      return;
    }
    // Integer fields round like Claude Code's own inputs; fractional ones keep
    // the precision the step allows.
    const decimals = field.step && field.step < 1 ? (String(field.step).split('.')[1]?.length ?? 0) : 0;
    const factor = 10 ** decimals;
    const next = Math.round(number * factor) / factor;
    // Out-of-range input is reported instead of rewritten: silently clamping a
    // value the user typed would persist a number they never chose.
    if (field.min !== undefined && next < field.min) {
      setError(t`不能小于 ${field.min}`);
      return;
    }
    if (field.max !== undefined && next > field.max) {
      setError(t`不能大于 ${field.max}`);
      return;
    }
    setError(null);
    setDraft(String(next));
    if (next !== value) onCommit(next);
  };
  return (
    <div className="settings-number">
      <Input
        className={`settings-field${error ? ' invalid' : ''}`}
        type="number"
        inputMode={field.step && field.step < 1 ? 'decimal' : 'numeric'}
        value={draft}
        min={field.min}
        max={field.max}
        step={field.step}
        aria-label={field.label}
        aria-invalid={error ? true : undefined}
        placeholder={field.placeholder}
        onChange={(event) => {
          setDraft(event.target.value);
          if (error) setError(null);
        }}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            commit();
          }
        }}
      />
      {error ? (
        <span className="cs-field-error" role="alert">
          {error}
        </span>
      ) : (
        field.unit && <span className="settings-unit">{field.unit}</span>
      )}
    </div>
  );
}

export function SelectField({
  value,
  field,
  onCommit,
}: {
  value: string | undefined;
  field: Field;
  onCommit: (next: string | null) => void;
}) {
  const options = useMemo(
    () => [
      { value: '', label: MANAGED_KEYS.has(field.key) ? t`未设置` : t`未设置（沿用其他范围）` },
      ...(field.options ?? []),
    ],
    [field.key, field.options],
  );
  return (
    <Select value={value ?? ''} options={options} label={field.label} onChange={(next) => onCommit(next || null)} />
  );
}

export function LinesField({
  value,
  field,
  onCommit,
}: {
  value: string;
  field: Field;
  onCommit: (next: string[] | null) => void;
}) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const commit = () => {
    const lines = draft
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    const joined = lines.join('\n');
    if (joined === value.split('\n').filter(Boolean).join('\n')) return;
    onCommit(lines.length > 0 ? lines : null);
  };
  // The field grows with its line count (2–6 rows) up to a 300px cap. That
  // initial height is also the floor, so the drag handle can only enlarge it:
  // 12px is 2 × 6px padding, the border term follows `--line-width`, and `1.5em`
  // is the line box that `line-height: 1.5` sets.
  const rows = Math.min(6, Math.max(2, draft.split('\n').length));
  const minHeight = `calc(${rows} * 1.5em + 12px + 2 * var(--line-width))`;
  return (
    <Textarea
      className="settings-lines mono"
      rows={rows}
      style={{ minHeight }}
      value={draft}
      placeholder={field.placeholder}
      aria-label={field.label}
      spellCheck={false}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          commit();
        }
      }}
    />
  );
}
