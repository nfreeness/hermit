import type { ModelInfo } from '@hermit/protocol';

/** Whether the model declares fast mode in the runtime's own catalog. */
export function supportsFastMode(model?: ModelInfo | null): boolean {
  return model?.supportsFastMode === true;
}

/** Whether the model's cached runtime capability says Ultracode can take effect. */
export function supportsUltracode(model?: ModelInfo | null): boolean {
  return model?.supportsUltracode === true;
}

/**
 * A live runtime report wins over the cached capability; the cached probe is
 * the fallback when no run has reported yet.
 */
export function resolveUltracodeAvailability(model: ModelInfo | null | undefined, liveAvailable?: boolean): boolean {
  return liveAvailable ?? supportsUltracode(model);
}

/**
 * Hermit's choice wins, then the value observed in this session, then the
 * CLI's own default learned by the warm probe. A bare `false` fallback would
 * label a null override as standard while the CLI may resolve fast mode from
 * its settings file.
 */
export function resolveFastMode(
  model: ModelInfo | null | undefined,
  preferred: boolean | null | undefined,
  observed?: boolean,
): boolean {
  if (!supportsFastMode(model)) return false;
  return preferred ?? observed ?? model?.defaultFastMode ?? false;
}

/** Hermit's choice wins; otherwise the runtime's observed value decides. */
export function resolveUltracode(
  model: ModelInfo | null | undefined,
  preferred: boolean | null | undefined,
  observed?: boolean,
  available = supportsUltracode(model),
): boolean {
  if (!available) return false;
  return preferred ?? observed ?? false;
}
