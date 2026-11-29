/**
 * Price resolution for one model id at one instant.
 *
 * The order follows the common resolver stack, minus a live provider list: a
 * user override, the event's own provider catalog, the maker's price for a
 * resold id, the bundled list, then the demoted flat snapshot. A provider is
 * only adopted when it is explicit (a known `provider/` prefix or a stored
 * route); an unknown prefix is a harness namespace and does not get a tariff.
 */
import { findMakerPrice, isAnthropicModel, isMembershipProvider } from './makers.js';
import { matchGlob, modelCandidates, splitModelRef, usageContext } from './normalize.js';
import { isPeak, peakRuleFor } from './rules.js';
import { getPricingState, getPricingVersion, type PricingState } from './store.js';
import type { PriceEntry, PriceFields, ResolvedTariff } from './types.js';

export interface CostTokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h?: number;
}

interface Hit {
  key: string;
  entry: PriceEntry;
}

const priceMemo = new Map<string, ResolvedTariff | null>();
const PRICE_MEMO_LIMIT = 4096;

function lookup(
  index: ReadonlyMap<string, PriceEntry>,
  candidates: readonly string[],
  accept?: (entry: PriceEntry) => boolean,
): Hit | null {
  for (const candidate of candidates) {
    const entry = index.get(candidate);
    if (entry && (!accept || accept(entry))) return { key: candidate, entry };
  }
  return null;
}

function lookupOverride(
  state: PricingState,
  provider: string | null,
  candidates: readonly string[],
): (Hit & { provider: string | null }) | null {
  for (const candidate of candidates) {
    if (provider) {
      const scoped = state.overrides.get(`${provider}\u0000${candidate}`);
      if (scoped) return { key: candidate, entry: scoped, provider };
    }
    const generic = state.overrides.get(`*\u0000${candidate}`);
    if (generic) return { key: candidate, entry: generic, provider: null };
  }
  return null;
}

function make(
  state: PricingState,
  entry: PriceEntry,
  provider: string | null,
  key: string,
  atMs: number | undefined,
): ResolvedTariff {
  const peak = provider && entry.peakBasis === 'off-peak' ? peakRuleFor(provider, key) : null;
  return {
    entry,
    provider,
    providerName: provider ? (state.meta.get(provider)?.name ?? provider) : null,
    key,
    basis: entry.source,
    peak,
    factor: peak && isPeak(peak, atMs) ? peak.factor : 1,
  };
}

const ZERO_ENTRY: PriceEntry = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  peakBasis: 'flat',
  source: 'bundled',
};

function zero(raw: string): ResolvedTariff {
  return {
    entry: ZERO_ENTRY,
    provider: null,
    providerName: null,
    key: raw,
    basis: 'bundled',
    peak: null,
    factor: 1,
  };
}

export function resolveTariff(rawModel: string, atMs?: number): ResolvedTariff | null {
  if (!rawModel || rawModel === '<synthetic>') return zero(rawModel);
  const state = getPricingState();
  const version = getPricingVersion();
  const at = Number.isFinite(atMs) ? (atMs as number) : undefined;
  const bucket = at === undefined ? 0 : Math.floor(at / 3_600_000);

  const ref = splitModelRef(rawModel, state.knownProviders);
  if (!ref.model) return null;

  let provider = ref.provider;
  if (!provider) {
    for (const route of state.routes) {
      if (matchGlob(route.pattern, ref.full) || matchGlob(route.pattern, ref.model)) {
        provider = route.provider;
        break;
      }
    }
  }

  const memoKey = `${version}\u0000${ref.full}\u0000${provider ?? ''}\u0000${bucket}`;
  const cached = priceMemo.get(memoKey);
  if (cached !== undefined) return cached;

  const candidates = modelCandidates(ref.model);
  let resolved: ResolvedTariff | null = null;

  // 1. The user's price wins over every catalog.
  const override = lookupOverride(state, provider, candidates);
  if (override) resolved = make(state, override.entry, override.provider, override.key, at);

  // 2. The event's own provider. A membership catalog's $0 row means
  //    "included in the subscription", not free, so those rows are skipped;
  //    a non-zero row in the same catalog is a real pay-per-use price.
  if (!resolved && provider) {
    const tariff = state.providers.get(provider);
    const membership = isMembershipProvider(provider);
    const hit = tariff
      ? lookup(
          tariff.models,
          candidates,
          membership
            ? (entry) => entry.input > 0 || entry.output > 0 || entry.cacheRead > 0 || entry.cacheWrite > 0
            : undefined,
        )
      : null;
    if (hit) resolved = make(state, hit.entry, provider, hit.key, at);
  }

  // 3. The maker's official price for a resold id.
  if (!resolved) {
    const maker = findMakerPrice(state.providers, state.bundled, candidates, provider);
    if (maker) resolved = make(state, maker.entry, maker.provider, maker.key, at);
  }

  // 4. Bundled provider catalog, then the demoted flat snapshot.
  if (!resolved && provider) {
    const bundled = state.bundled.get(provider);
    const hit = bundled ? lookup(bundled.models, candidates) : null;
    if (hit) resolved = make(state, hit.entry, provider, hit.key, at);
  }
  if (!resolved) {
    const legacy = lookup(state.extras.legacy, candidates);
    if (legacy) resolved = make(state, legacy.entry, null, legacy.key, at);
  }
  // A flat snapshot is an exact-id last resort only: it never becomes a
  // provider's tariff and never receives a peak rule.
  if (!resolved) {
    const extra = lookup(state.extras.litellm, candidates) ?? lookup(state.extras.openrouter, candidates);
    if (extra) resolved = make(state, extra.entry, null, extra.key, at);
  }

  if (priceMemo.size >= PRICE_MEMO_LIMIT) priceMemo.clear();
  priceMemo.set(memoKey, resolved);
  return resolved;
}

/** The tier whose threshold the request's context exceeds, else the base row. */
export function pickTier(entry: PriceEntry, usage: CostTokens): PriceFields {
  const context = usageContext(usage);
  let picked: PriceFields = entry;
  if (entry.tiers) {
    for (const tier of entry.tiers) {
      if (context > tier.above) picked = tier;
      else break;
    }
  }
  return picked;
}

/**
 * USD for one call. `cacheWrite` is the 5-minute write and `cacheWrite1h` is
 * the 1-hour write, which Anthropic bills at twice the input rate when the
 * catalog does not name it.
 */
export function costOf(resolved: ResolvedTariff, usage: CostTokens): number {
  const tier = pickTier(resolved.entry, usage);
  const factor = resolved.factor;
  const price = (value: number): number => value * factor;
  const oneHour =
    tier.cacheWrite1h ??
    (resolved.provider === 'anthropic' || isAnthropicModel(resolved.key) ? tier.input * 2 : tier.cacheWrite);
  return (
    (usage.input * price(tier.input) +
      usage.output * price(tier.output) +
      usage.cacheRead * price(tier.cacheRead) +
      usage.cacheWrite * price(tier.cacheWrite) +
      (usage.cacheWrite1h ?? 0) * price(oneHour)) /
    1_000_000
  );
}

/** Compatibility shape for callers that only need a provider's list price. */
export interface LegacyPriceMatch extends PriceFields {
  key: string;
  source: 'user' | 'remote' | 'bundled';
  provider?: string;
}

export function resolvePrice(model: string): LegacyPriceMatch | null {
  const resolved = resolveTariff(model);
  if (!resolved) return null;
  return {
    input: resolved.entry.input,
    output: resolved.entry.output,
    cacheRead: resolved.entry.cacheRead,
    cacheWrite: resolved.entry.cacheWrite,
    ...(resolved.entry.cacheWrite1h === undefined ? {} : { cacheWrite1h: resolved.entry.cacheWrite1h }),
    key: resolved.key,
    source: resolved.entry.source === 'bundled' ? 'bundled' : resolved.entry.source === 'user' ? 'user' : 'remote',
    ...(resolved.provider ? { provider: resolved.provider } : {}),
  };
}
