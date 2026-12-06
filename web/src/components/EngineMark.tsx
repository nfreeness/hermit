import type { AgentBackend } from '@hermit/protocol';
import { backendOf } from '../utils/backend';
import { HarnessLogo, type HarnessLogoVariant } from './HarnessLogo';

interface Props {
  backend: AgentBackend | null | undefined;
  /** Square edge in px; 12–16 is the range the surrounding rows are built for. */
  size?: number;
  className?: string;
  /** `mono` by default; `brand` only where the runtime is the subject. */
  variant?: HarnessLogoVariant;
}

/**
 * A runtime's identity mark. The drawing lives in `HarnessLogo`, shared with
 * the usage pages, so every surface recognises a runtime by the same logo.
 * It stays decorative — the rows that show it also name the runtime in text
 * or a tip.
 */
export function EngineMark({ backend, size = 14, className, variant }: Props) {
  return (
    <HarnessLogo
      source={backendOf(backend)}
      size={size}
      variant={variant}
      className={className ? `engine-mark ${className}` : 'engine-mark'}
    />
  );
}
