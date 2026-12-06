import type { ModelInfo } from '@hermit/protocol';

/** The id a runtime's catalog gives its own "no explicit model" row. */
export const DEFAULT_MODEL_VALUE = 'default';

/** Whether a catalog row stands for the runtime's own default. */
export function isDefaultModelEntry(model: ModelInfo): boolean {
  return model.value === DEFAULT_MODEL_VALUE;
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
