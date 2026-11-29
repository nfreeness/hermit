/**
 * Provider-aware tariff data.
 *
 * A model id alone is not a price: the same DeepSeek model is listed at three
 * different rates by DeepSeek, OpenCode Go and OpenCode Zen, and some of those
 * rates are off-peak halves. The store keeps each provider's own catalog, so a
 * reseller can never overwrite a maker's price (or another reseller's).
 */

export type PeakBasis = 'off-peak' | 'peak' | 'flat';

/** Where an entry came from; only models.dev entries may drive provider identity. */
export type PriceSource = 'models.dev' | 'litellm' | 'openrouter' | 'bundled' | 'legacy' | 'user';

export interface PriceFields {
  input: number;
  output: number;
  cacheRead: number;
  /** 5-minute cache writes. */
  cacheWrite: number;
  /** 1-hour cache writes, when the provider prices them separately. */
  cacheWrite1h?: number;
}

export interface PriceTier extends PriceFields {
  /** The tier applies when the request's context tokens are greater than this. */
  above: number;
}

export interface PriceEntry extends PriceFields {
  tiers?: PriceTier[];
  /**
   * Whether the listed numbers are the off-peak half, the peak rate, or a flat
   * rate. Only an off-peak entry may be multiplied by a peak rule; applying a
   * rule to a peak entry would charge 4×.
   */
  peakBasis: PeakBasis;
  source: PriceSource;
  /** models.dev metadata, used to find the maker's price for a resold id. */
  family?: string;
  name?: string;
  canonicalId?: string;
  /** A listed zero price that is a real free model, not a membership catalog. */
  free?: boolean;
}

export interface ProviderTariff {
  models: Record<string, PriceEntry>;
}

export interface ProviderMeta {
  id: string;
  name: string;
  api?: string;
  kind: 'vendor' | 'relay' | 'plan' | 'gateway' | 'unknown';
  /** A subscription/token plan whose $0 rows are included usage, not free. */
  membership: boolean;
}

export interface PeakRule {
  id: string;
  factor: number;
  /** UTC half-open hour windows, on weekdays only. */
  windows: { startHour: number; endHour: number }[];
  /** Exclude Chinese public holidays (DeepSeek's own API only). */
  holidays: boolean;
}

export interface TariffRule {
  id: string;
  providers: string[];
  /** Model ids the rule bills by the hour; null = every model of the provider. */
  models: string[] | null;
  /** A colon-tagged model (`model:1017`) is the same model for matching. */
  tagged?: boolean;
  peak: PeakRule;
}

export interface ProviderRoute {
  /** Glob over the raw or provider-stripped model id, e.g. `qbisbadw-*`. */
  pattern: string;
  /** A models.dev provider id. */
  provider: string;
}

export interface PricingExtras {
  litellm?: Record<string, PriceEntry>;
  openrouter?: Record<string, PriceEntry>;
  /** The flattened pre-v2 snapshot, kept as an exact-id last resort. */
  legacy?: Record<string, PriceEntry>;
}

export interface PricingStoreV2 {
  version: 2;
  fetchedAt: string | null;
  providers: Record<string, ProviderTariff>;
  extras: PricingExtras;
  meta: Record<string, ProviderMeta>;
  overrides: import('@hermit/protocol').CostPricingOverride[];
  routes: ProviderRoute[];
  warning?: string;
}

export interface ResolvedTariff {
  entry: PriceEntry;
  /** The tariff provider; null when only an ambiguous snapshot could price it. */
  provider: string | null;
  providerName: string | null;
  /** The key that actually matched, for tests and display. */
  key: string;
  basis: PriceSource;
  peak: PeakRule | null;
  /** 1 or the peak rule's factor for this call's time. */
  factor: number;
}
