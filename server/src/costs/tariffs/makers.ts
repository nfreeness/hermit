/**
 * Maker-price fallback.
 *
 * A reseller often renames a model (`deepseek-v4.1-flash` is DeepSeek's V4.1
 * Flash), so an id-only lookup leaves it unpriced. models.dev carries `family`
 * and `name` on the reseller's row too; matching those against the maker's
 * catalog finds the official list price without guessing a reseller's rate.
 */
import type { PriceEntry } from './types.js';

/** Providers that publish the maker's own list price. */
export const MAKER_PROVIDERS: readonly string[] = [
  'anthropic',
  'openai',
  'google',
  'deepseek',
  'moonshotai',
  'zhipuai',
  'minimax',
  'alibaba',
  'xai',
  'mistral',
  'meta',
  'cohere',
];

export interface ProviderModels {
  models: ReadonlyMap<string, PriceEntry>;
}

export interface MakerHit {
  provider: string;
  key: string;
  entry: PriceEntry;
}

/**
 * A token/coding plan's $0 rows mean "included in the subscription", not
 * "free". Using them would report a paid plan as $0. They also never serve as
 * a maker's catalog.
 */
export function isMembershipProvider(id: string): boolean {
  return (
    /(?:^|-)token-plan(?:-|$)/.test(id) ||
    /(?:^|-)(?:code|coding)-plan(?:-|$)/.test(id) ||
    /(?:^|-)plan(?:-|$)/.test(id)
  );
}

export function isAnthropicModel(model: string): boolean {
  const lower = model.toLowerCase();
  const bare = lower.slice(lower.lastIndexOf('/') + 1);
  return bare.startsWith('claude-');
}

function samePrice(a: PriceEntry, b: PriceEntry): boolean {
  return a.input === b.input && a.output === b.output && a.cacheRead === b.cacheRead && a.cacheWrite === b.cacheWrite;
}

/**
 * Display names differ by deployment suffix across providers: the same model
 * is `DeepSeek V4.1 Flash` at one reseller and `DeepSeek V4.1 Flash 1017` at
 * another. A 3–4 digit snapshot suffix is noise. Parentheticals and the
 * `Fast/Flex/Abliterated/free` words are different SKUs and are preserved:
 * stripping `(free)` would price a free variant at the paid rate.
 */
function normalizeName(name: string): string {
  return name
    .toLowerCase()
    .replace(/\s+\d{3,4}\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function sameName(a: string | undefined, b: string | undefined): boolean {
  return Boolean(a && b) && normalizeName(a as string) === normalizeName(b as string);
}

/**
 * A model family names its maker: `deepseek-flash` is DeepSeek's own row. Only
 * that maker may set the price; another reseller in the same family charges
 * its own rate and must not vote.
 */
const FAMILY_MAKERS: readonly [RegExp, string][] = [
  [/^deepseek/, 'deepseek'],
  [/^claude/, 'anthropic'],
  [/^(?:gpt|o\d|chatgpt|codex)/, 'openai'],
  [/^(?:gemini|gemma)/, 'google'],
  [/^(?:kimi|moonshot)/, 'moonshotai'],
  [/^(?:glm|zhipu)/, 'zhipuai'],
  [/^minimax/, 'minimax'],
  [/^(?:qwen|qwq)/, 'alibaba'],
  [/^grok/, 'xai'],
  [/^(?:mistral|mixtral|codestral|magistral|devstral)/, 'mistral'],
  [/^llama/, 'meta'],
  [/^(?:command|embed)/, 'cohere'],
];

function familyMaker(family: string | null): string | null {
  if (!family) return null;
  for (const [pattern, provider] of FAMILY_MAKERS) {
    if (pattern.test(family)) return provider;
  }
  return null;
}

function firstHit(
  providers: ReadonlyMap<string, ProviderModels>,
  order: readonly string[],
  want: (entry: PriceEntry) => boolean,
): MakerHit | null {
  for (const provider of order) {
    if (isMembershipProvider(provider)) continue;
    const tariff = providers.get(provider);
    if (!tariff) continue;
    for (const [key, entry] of tariff.models) {
      if (want(entry)) return { provider, key, entry };
    }
  }
  return null;
}

/** The family/name/canonical metadata of the id, from any provider that lists it. */
function referenceOf(
  providers: ReadonlyMap<string, ProviderModels>,
  candidates: readonly string[],
  preferred: string | null,
): PriceEntry | null {
  // The event's own provider is the row being priced, so its metadata is the
  // best description of what this id is. Falling back to whichever provider
  // happens to come first in the snapshot picked a reseller's renamed row and
  // lost the maker's exact name.
  if (preferred) {
    for (const candidate of candidates) {
      const entry = providers.get(preferred)?.models.get(candidate);
      if (entry && entry.family && entry.name) return entry;
    }
  }
  let fallback: PriceEntry | null = null;
  for (const candidate of candidates) {
    for (const [provider, tariff] of providers) {
      if (isMembershipProvider(provider)) continue;
      const entry = tariff.models.get(candidate);
      if (!entry) continue;
      // A provider that lists the reseller id often has no family/name; keep
      // looking for one that does, because that is what names the maker row.
      if (entry.family && entry.name) return entry;
      fallback ??= entry;
    }
  }
  return fallback;
}

/**
 * A name that marks a sibling SKU inside the same family. The base model's
 * price cannot describe it, so a family-consensus lookup must not be used.
 */
const VARIANT_WORD = /(?:^|[\s-])(?:fast|flex|lite|mini|nano|ultra|turbo|air)(?:$|[\s-])/i;

function namesVariant(name: string | null): boolean {
  return Boolean(name && VARIANT_WORD.test(name));
}

/** All maker rows of a family; only used when their price is unanimous. */
function uniqueFamilyPrice(
  providers: ReadonlyMap<string, ProviderModels>,
  family: string,
  only: string | null,
): { provider: string; key: string; entry: PriceEntry } | null {
  const order = only ? [only] : MAKER_PROVIDERS;
  let found: MakerHit | null = null;
  for (const provider of order) {
    if (isMembershipProvider(provider)) continue;
    const tariff = providers.get(provider);
    if (!tariff) continue;
    for (const [key, entry] of tariff.models) {
      if (entry.family !== family) continue;
      if (!found) {
        found = { provider, key, entry };
        continue;
      }
      if (!samePrice(found.entry, entry)) return null;
    }
  }
  return found;
}

/**
 * The maker's price for a resold id, in order: the same id inside the maker
 * that the family names, the same family and name, `canonical_id`, a family
 * whose maker rows all agree, then the bundled maker table. Returns null when
 * the makers disagree — an unpriced model is honest; an invented rate is not.
 */
export function findMakerPrice(
  providers: ReadonlyMap<string, ProviderModels>,
  bundled: ReadonlyMap<string, ProviderModels>,
  candidates: readonly string[],
  preferredProvider: string | null = null,
): MakerHit | null {
  const reference = referenceOf(providers, candidates, preferredProvider) ?? referenceOf(bundled, candidates, null);
  const family = reference?.family ?? null;
  const name = reference?.name ?? null;
  const maker = familyMaker(family);

  // A free/thinking variant is its own SKU: the maker's base-model price would
  // charge a free call. Leave it to the exact-id catalogs instead of guessing.
  if (reference?.free === true || candidates.some((candidate) => /:(?:free|thinking)$/.test(candidate))) {
    return null;
  }

  // 1. The maker lists the same id. When the reseller row names a family, the
  //    maker's row must be in that family: a hosting provider that happens to
  //    list the same id is not the maker and must not set the price.
  for (const candidate of candidates) {
    for (const provider of MAKER_PROVIDERS) {
      if (isMembershipProvider(provider)) continue;
      const entry = providers.get(provider)?.models.get(candidate);
      if (entry && (!family || entry.family === family)) return { provider, key: candidate, entry };
    }
  }

  // 2. Same family and display name (a reseller keeps the maker's name, apart
  //    from a deployment suffix). The family's maker is tried first so a
  //    reseller that lists the same name cannot speak for the maker.
  if (family && name) {
    const order = maker ? [maker, ...MAKER_PROVIDERS.filter((p) => p !== maker)] : MAKER_PROVIDERS;
    const hit = firstHit(providers, order, (entry) => entry.family === family && sameName(entry.name, name));
    if (hit) return hit;
    const bundledHit = firstHit(bundled, order, (entry) => entry.family === family && sameName(entry.name, name));
    if (bundledHit) return bundledHit;
  }

  // 3. models.dev's canonical id names the maker's own model id.
  const canonical = reference?.canonicalId ?? null;
  if (canonical) {
    const normalized = canonical.toLowerCase();
    for (const provider of MAKER_PROVIDERS) {
      if (isMembershipProvider(provider)) continue;
      const entry = providers.get(provider)?.models.get(normalized);
      if (entry) return { provider, key: normalized, entry };
    }
    for (const provider of MAKER_PROVIDERS) {
      const entry = bundled.get(provider)?.models.get(normalized);
      if (entry) return { provider, key: normalized, entry };
    }
  }

  // 4. A family whose maker rows all carry one price. A named variant
  //    (`…-lite`, `…-fast`) is a different SKU: the family's one row would
  //    price it as the base model, so it is left unpriced instead.
  if (family && !namesVariant(name)) {
    const hit = uniqueFamilyPrice(providers, family, maker);
    if (hit) return hit;
    const bundledHit = uniqueFamilyPrice(bundled, family, maker);
    if (bundledHit) return bundledHit;
  }

  // 5. The remaining makers' exact ids, for ids that carry no metadata.
  for (const candidate of candidates) {
    for (const provider of MAKER_PROVIDERS) {
      const entry = bundled.get(provider)?.models.get(candidate);
      if (entry) return { provider, key: candidate, entry };
    }
  }

  return null;
}
