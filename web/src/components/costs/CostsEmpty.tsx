import type { ReactNode } from 'react';
import { ChartColumnIcon } from '../Icons';

/** One icon and one sentence; chart empty states have no action to offer. */
export function CostsEmpty({ children }: { children: ReactNode }) {
  return (
    <div className="costs-empty">
      <ChartColumnIcon size={18} aria-hidden="true" />
      <span>{children}</span>
    </div>
  );
}
