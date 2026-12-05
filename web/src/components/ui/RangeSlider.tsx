import type { CSSProperties } from 'react';

interface Props {
  value: number;
  min: number;
  max: number;
  step?: number;
  onChange: (value: number) => void;
  /** Accessible name; the visible value is rendered by the caller. */
  label: string;
}

/**
 * The one range control. Styling lives in controls.css and consumes semantic
 * tokens; the filled track is driven by `--range-fill`, which follows the
 * thumb even between ticks.
 */
export function RangeSlider({ value, min, max, step = 1, onChange, label }: Props) {
  const span = Math.max(1, max - min);
  const fill = `${((value - min) / span) * 100}%`;
  return (
    <input
      type="range"
      className="hm-range"
      value={value}
      min={min}
      max={max}
      step={step}
      aria-label={label}
      style={{ '--range-fill': fill } as CSSProperties}
      onChange={(event) => onChange(Number(event.target.value))}
    />
  );
}
