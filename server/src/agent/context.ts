import type { ContextUsage } from '@hermit/protocol';

/** Normalize the SDK's `getContextUsage` payload for the UI ring. */
export function normalizeContextUsage(raw: Record<string, unknown>): ContextUsage | null {
  const usedTokens = typeof raw.totalTokens === 'number' ? raw.totalTokens : 0;
  const maxTokens =
    typeof raw.maxTokens === 'number' ? raw.maxTokens : typeof raw.rawMaxTokens === 'number' ? raw.rawMaxTokens : 0;
  if (!maxTokens) return null;
  let percentage = typeof raw.percentage === 'number' ? raw.percentage : (usedTokens / maxTokens) * 100;
  // The CLI has shipped both 0–1 and 0–100 here. Anything at or below 1 is
  // treated as a fraction; a real 1% reading is indistinguishable but rare
  // enough that the normalized value is closer to the truth.
  if (percentage > 0 && percentage <= 1) percentage *= 100;
  if (!Number.isFinite(percentage)) percentage = 0;
  const categories = Array.isArray(raw.categories)
    ? raw.categories
        .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
        .map((item) => ({
          name: typeof item.name === 'string' ? item.name : '',
          tokens: typeof item.tokens === 'number' ? item.tokens : 0,
          kind: typeof item.kind === 'string' ? item.kind : 'used',
        }))
        .filter((item) => item.name)
    : undefined;
  const model =
    typeof raw.model === 'string' ? raw.model : typeof raw.modelName === 'string' ? raw.modelName : undefined;
  return {
    usedTokens,
    maxTokens,
    percentage: Math.max(0, Math.min(100, percentage)),
    source: 'sdk',
    estimated: false,
    contextAt: new Date().toISOString(),
    ...(model ? { model } : {}),
    ...(typeof raw.autoCompactThreshold === 'number' ? { autoCompactThreshold: raw.autoCompactThreshold } : {}),
    ...(typeof raw.isAutoCompactEnabled === 'boolean' ? { isAutoCompactEnabled: raw.isAutoCompactEnabled } : {}),
    ...(categories && categories.length > 0 ? { categories } : {}),
  };
}

/**
 * Last-resort estimate from a `result` message. Not authoritative — the ring
 * prefers `getContextUsage`. `usage` is the main loop's single-turn usage;
 * `modelUsage` carries the context window per model.
 */
export function fallbackContextFromResult(usage: unknown, modelUsage: unknown): ContextUsage | null {
  if (!usage || typeof usage !== 'object') return null;
  const u = usage as Record<string, unknown>;
  const num = (key: string) => (typeof u[key] === 'number' ? (u[key] as number) : 0);
  const used =
    num('input_tokens') + num('cache_read_input_tokens') + num('cache_creation_input_tokens') + num('output_tokens');
  let maxTokens = 0;
  if (modelUsage && typeof modelUsage === 'object') {
    for (const value of Object.values(modelUsage as Record<string, unknown>)) {
      if (value && typeof value === 'object') {
        const window = (value as Record<string, unknown>).contextWindow;
        if (typeof window === 'number' && window > maxTokens) maxTokens = window;
      }
    }
  }
  if (!used || !maxTokens) return null;
  return {
    usedTokens: used,
    maxTokens,
    percentage: Math.max(0, Math.min(100, (used / maxTokens) * 100)),
    source: 'sdk',
    estimated: true,
    contextAt: new Date().toISOString(),
  };
}
