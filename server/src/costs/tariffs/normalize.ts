/**
 * Model-id normalization.
 *
 * Three kinds of suffix mean different things and are handled differently:
 *
 * - routing: `[1m]`, a provider prefix, and the strike-through markers a CLI
 *   adds. They never change the bill, so they are removed first.
 * - deployment: `-sg`, `@20250929`, `-20251001`, `-1017`. The same model at the
 *   same price, so they are candidates only after the exact id misses.
 * - variants: `:free`, `:thinking`, `-fast`, `-ultra`. These are different SKUs
 *   with different prices and must never collapse into the base model.
 */

const ROUTE_SUFFIX = /\[[^\]]*\]$/;
const AT_SUFFIX = /@[^/]*$/;
const REGION_SUFFIX = /-(sg|us|eu|jp|hk|kr|in|au|ca|uk|global|apac|cn)$/;
const DATE_SUFFIX = /-(?:\d{8}|\d{4}-\d{2}-\d{2})$/;
const SHORT_VERSION = /-(?:\d{3,4})$/;
const LABEL_SUFFIX = /-(?:latest|preview)$/;

/** Provider ids that are really another provider's public name. */
const PROVIDER_ALIASES: Record<string, string> = {
  'opencode-zen': 'opencode',
  'opencode-zen-free': 'opencode',
};

export interface ModelRef {
  /** A tariff provider parsed from a known prefix, else null. */
  provider: string | null;
  /** The model with the provider/agent namespace removed. */
  model: string;
  /** The whole normalized string, for route patterns that name a namespace. */
  full: string;
}

export function stripRouteSuffix(raw: string): string {
  return raw.trim().replace(ROUTE_SUFFIX, '').trim();
}

export function normalizeModelId(raw: string): string {
  return stripRouteSuffix(raw).toLowerCase().replace(/_/g, '-');
}

/**
 * Collapse routing details for the model table. A region (`-sg`) and a snapshot
 * date (`-20251001`, `@20250929`, `-1017`) are the same bill as the base model,
 * so they are one row. `:free` and `-fast` stay separate.
 */
export function canonicalModelId(raw: string | null): string | null {
  if (!raw) return null;
  const base = normalizeModelId(raw);
  if (!base) return null;
  let model = base;
  const slash = model.lastIndexOf('/');
  if (slash >= 0) model = model.slice(slash + 1);
  for (let round = 0; round < 4; round += 1) {
    const next = model
      .replace(AT_SUFFIX, '')
      .replace(REGION_SUFFIX, '')
      .replace(DATE_SUFFIX, '')
      .replace(SHORT_VERSION, '')
      .replace(LABEL_SUFFIX, '');
    if (next === model) break;
    model = next;
  }
  return model || null;
}

/**
 * Candidate ids from most to least specific. Matching never guesses beyond the
 * list: an unknown suffix stays unknown.
 */
export function modelCandidates(raw: string): string[] {
  const base = normalizeModelId(raw);
  const out = new Set<string>();
  const add = (value: string): void => {
    if (value) out.add(value);
  };
  add(base);
  const slash = base.lastIndexOf('/');
  if (slash >= 0) add(base.slice(slash + 1));

  for (const value of [...out]) {
    let candidate = value;
    for (let round = 0; round < 3; round += 1) {
      const next = candidate.replace(AT_SUFFIX, '').replace(REGION_SUFFIX, '').replace(LABEL_SUFFIX, '');
      if (next === candidate) break;
      add(next);
      candidate = next;
    }
  }
  // Snapshot versions are a fallback, after every exact/routing candidate.
  for (const value of [...out]) {
    const stripped = value.replace(DATE_SUFFIX, '');
    if (stripped !== value) add(stripped);
    const short = value.replace(SHORT_VERSION, '');
    if (short !== value) add(short);
  }
  // models.dev writes `gemini-2.5-pro`; CLIs and the bundled table write
  // `gemini-2-5-pro`. Both name the same model, so either spelling also tries
  // the other — only as a last resort, since a reseller may price them apart.
  for (const value of [...out]) {
    if (value.includes('.')) add(value.replace(/\./g, '-'));
    else if (/-\d+-\d+/.test(value)) add(value.replace(/-(\d+)-(\d+)(?=-|$)/g, '-$1.$2'));
  }
  return [...out];
}

/**
 * Split `provider/model` only when the head is a real provider id. Harness and
 * agent namespaces (`workbuddy-ai/`, `mythos-*`) are not providers:
 * pricing them as whatever the head says would invent a tariff.
 */
export function splitModelRef(raw: string, knownProviders: ReadonlySet<string>): ModelRef {
  const full = normalizeModelId(raw);
  const slash = full.indexOf('/');
  if (slash <= 0) return { provider: null, model: full, full };
  const head = full.slice(0, slash);
  const rest = full.slice(slash + 1);
  if (knownProviders.has(head)) return { provider: head, model: rest, full };
  const alias = PROVIDER_ALIASES[head];
  if (alias) return { provider: alias, model: rest, full };
  return { provider: null, model: rest.slice(rest.lastIndexOf('/') + 1), full };
}

/** Small glob matcher for route patterns: `*` and `?`, case-insensitive. */
export function matchGlob(pattern: string, value: string): boolean {
  const source = pattern.trim().toLowerCase();
  if (!source) return false;
  let regex = '^';
  for (const char of source) {
    if (char === '*') regex += '.*';
    else if (char === '?') regex += '.';
    else regex += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  regex += '$';
  return new RegExp(regex).test(value);
}

/** Dollar prices are per million tokens; tier thresholds are token counts. */
export function usageContext(tokens: {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h?: number;
}): number {
  return tokens.input + tokens.cacheRead + tokens.cacheWrite + (tokens.cacheWrite1h ?? 0);
}
