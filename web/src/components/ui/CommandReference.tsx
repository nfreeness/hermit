/**
 * One command token: the `/name` the runtime runs, shown like an `@` reference
 * (blue, no chip chrome) with the catalog description on hover.
 *
 * The wrapper supplies `.ref` and its message/composer class; this body is
 * only the label and its tip, so the composer's atomic node and a sent bubble
 * share one look.
 */

import { Tip } from './Tooltip';

export function CommandTokenBody({ token, description }: { token: string; description?: string }) {
  return (
    <Tip
      rich
      side="top"
      text={
        <span className="command-tip">
          <span className="command-tip-name">{token}</span>
          {description && <span className="command-tip-desc">{description}</span>}
        </span>
      }
    >
      <span className="ref-label">{token}</span>
    </Tip>
  );
}
