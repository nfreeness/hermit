import type { ModelInfo } from '@hermit/protocol';

/**
 * A runtime lists a large-context variant as `<model>[1m]`, but transcripts
 * and requests carry the bare model id. Match both forms as the same model.
 */
export function canonicalModel(value: string | null | undefined): string {
  return (value ?? '')
    .toLowerCase()
    .replace(/\[[^\]]*\]\s*$/, '')
    .trim();
}

function modelMatchesValue(model: ModelInfo, value: string): boolean {
  if (model.value === value) return true;
  const canonical = canonicalModel(value);
  if (!canonical) return false;
  return [model.value, model.resolvedModel].some(
    (candidate) => typeof candidate === 'string' && canonicalModel(candidate) === canonical,
  );
}

/** Find a model by its exact value, then by the value without a window suffix. */
export function findModel(models: readonly ModelInfo[], value: string | null | undefined): ModelInfo | undefined {
  if (!value) return undefined;
  return models.find((model) => model.value === value) ?? models.find((model) => modelMatchesValue(model, value));
}
