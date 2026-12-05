import { EFFORT_LEVELS, EFFORT_LEVEL_ORDER, type EffortLevel, type ModelInfo } from '@hermit/protocol';

/** The id a runtime's catalog gives its own "no explicit model" row. */
export const DEFAULT_MODEL_VALUE = 'default';

/** Whether a catalog row stands for the runtime's own default. */
export function isDefaultModelEntry(model: ModelInfo): boolean {
  return model.value === DEFAULT_MODEL_VALUE;
}

/** The highest level offered, regardless of the catalog's list order. */
function highestLevel(levels: EffortLevel[]): EffortLevel {
  let best = levels[levels.length - 1];
  let bestRank = -1;
  for (const level of levels) {
    const rank = EFFORT_LEVEL_ORDER.indexOf(level as (typeof EFFORT_LEVEL_ORDER)[number]);
    if (rank > bestRank) {
      best = level;
      bestRank = rank;
    }
  }
  return best;
}

/**
 * Ids the picker can offer for a model. `efforts` is authoritative when the
 * runtime reports it: an empty list means no levels, and its ids are returned
 * as declared because a harness may name its own. A model that predates the
 * field falls back to `supportsEffort` / `supportedEffortLevels`, and a model
 * that reports nothing keeps every known level so the user can still choose.
 *
 * Sibling models are deliberately not consulted: a runtime's catalog is not a
 * declaration about this model, and the picker treats an absent list as
 * unreported instead of inventing a union.
 */
export function effortOptions(model?: ModelInfo | null): string[] {
  if (!model) return [...EFFORT_LEVELS];
  if (model.efforts !== undefined) return model.efforts.map((option) => option.id);
  if (model.supportsEffort === false) return [];
  if (model.supportedEffortLevels?.length) return [...model.supportedEffortLevels];
  return [...EFFORT_LEVELS];
}

type EffortControlKind = 'unsupported' | 'unreported' | 'single' | 'segments' | 'slider' | 'select';

/**
 * What the picker should render for a model.
 *
 * `efforts` is authoritative when reported: an empty list means the model has
 * no levels, one level offers 「默认」 and that level, two a segmented choice,
 * three to six a slider and more a dropdown. A model that predates the field
 * falls back to the deprecated pair, and one that reports neither is
 * *unreported*: the footer shows only the current value (「默认」 when none) and
 * omits the control.
 */
export function effortControl(model?: ModelInfo | null): { kind: EffortControlKind; levels: string[] } {
  if (!model) return { kind: 'unreported', levels: [] };
  let levels: string[];
  if (model.efforts !== undefined) {
    levels = [...new Set(model.efforts.map((option) => option.id).filter((id) => id !== ''))];
  } else if (model.supportsEffort === false) {
    levels = [];
  } else if (model.supportedEffortLevels?.length) {
    levels = [...new Set(model.supportedEffortLevels)];
  } else {
    return { kind: 'unreported', levels: [] };
  }
  if (levels.length === 0) return { kind: 'unsupported', levels: [] };
  const kind: EffortControlKind =
    levels.length === 1 ? 'single' : levels.length === 2 ? 'segments' : levels.length <= 6 ? 'slider' : 'select';
  return { kind, levels };
}

/** The model's own default, only when it is one of the levels it declares. */
export function modelDefaultEffort(model: ModelInfo | null | undefined, levels: readonly string[]): string | null {
  const value = model?.defaultEffort;
  return value && levels.includes(value) ? value : null;
}

/**
 * Values an effort control offers, with `null` as the leftmost 「默认」.
 *
 * A current value the model no longer declares is appended rather than
 * dropped: the footer must show the level the next run will actually send, and
 * the control must keep it selectable until the user changes it.
 */
export function effortControlValues(levels: readonly string[], current: string | null): (string | null)[] {
  const choices = current && !levels.includes(current) ? [...levels, current] : [...levels];
  return [null, ...choices];
}

/**
 * Preview a preferred level against the model's available levels. This is for
 * display when no applied value is known; the send path always passes the
 * user's choice through so a later model can restore it. Ties go to the higher
 * level, matching the CLI's own nearest-level behavior. A custom id has no
 * position in the display order; the highest available level is the safe
 * preview.
 */
export function resolveEffort(preferred: string | null | undefined, levels: string[]): string | null {
  if (!preferred || levels.length === 0) return null;
  if (levels.includes(preferred)) return preferred;
  const target = EFFORT_LEVEL_ORDER.indexOf(preferred as (typeof EFFORT_LEVEL_ORDER)[number]);
  // A level outside the display order has no distance to compare; the highest
  // available level is the safe preview.
  if (target < 0) return highestLevel(levels);
  let best: EffortLevel | null = null;
  let bestIndex = -1;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const level of levels) {
    const index = EFFORT_LEVEL_ORDER.indexOf(level as (typeof EFFORT_LEVEL_ORDER)[number]);
    if (index < 0) continue;
    const distance = Math.abs(index - target);
    if (distance < bestDistance || (distance === bestDistance && index > bestIndex)) {
      best = level;
      bestIndex = index;
      bestDistance = distance;
    }
  }
  return best ?? highestLevel(levels);
}
