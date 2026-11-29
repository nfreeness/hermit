import type { KeyboardEvent, PointerEvent } from 'react';

interface Props {
  orientation: 'vertical' | 'horizontal';
  label: string;
  value: number;
  min: number;
  max: number;
  dragging: boolean;
  onPointerDown: (event: PointerEvent<HTMLElement>) => void;
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
  onDoubleClick: () => void;
  className?: string;
}

export function ResizeHandle({
  orientation,
  label,
  value,
  min,
  max,
  dragging,
  onPointerDown,
  onKeyDown,
  onDoubleClick,
  className = '',
}: Props) {
  return (
    <div
      className={`resizer resizer-${orientation} ${dragging ? 'dragging' : ''} ${className}`}
      role="separator"
      aria-label={label}
      aria-orientation={orientation}
      aria-valuenow={Math.round(value)}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onKeyDown={onKeyDown}
      onDoubleClick={onDoubleClick}
    >
      <span className="resizer-grip" aria-hidden="true" />
    </div>
  );
}
