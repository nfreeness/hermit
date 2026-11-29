import { EFFORT_LEVELS, type EffortLevel, type ModelInfo } from '@hermit/protocol';

/**
 * Levels the picker can offer for a model. A model that explicitly says it has
 * no effort hides the row; an unknown/default model keeps all five so the user
 * can still make a choice, and the CLI reports what actually happened.
 */
export function effortOptions(model?: ModelInfo | null): EffortLevel[] {
  if (!model) return [...EFFORT_LEVELS];
  if (model.supportsEffort === false) return [];
  if (model.supportedEffortLevels?.length) return [...model.supportedEffortLevels];
  return [...EFFORT_LEVELS];
}

/**
 * Preview a preferred level against the model's available levels. This is for
 * display when no applied value is known; the send path always passes the
 * user's choice through so a later model can restore it. Ties go to the higher
 * level, matching the CLI's own nearest-level behavior.
 */
export function resolveEffort(preferred: EffortLevel | null | undefined, levels: EffortLevel[]): EffortLevel | null {
  if (!preferred || levels.length === 0) return null;
  if (levels.includes(preferred)) return preferred;
  const target = EFFORT_LEVELS.indexOf(preferred);
  let best = levels[0];
  let bestIndex = EFFORT_LEVELS.indexOf(best);
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const level of levels) {
    const index = EFFORT_LEVELS.indexOf(level);
    const distance = Math.abs(index - target);
    if (distance < bestDistance || (distance === bestDistance && index > bestIndex)) {
      best = level;
      bestIndex = index;
      bestDistance = distance;
    }
  }
  return best;
}
