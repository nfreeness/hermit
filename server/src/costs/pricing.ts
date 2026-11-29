/**
 * Cost pricing façade. The provider-aware implementation lives in
 * `costs/tariffs/`; this module keeps the import path the rest of the cost
 * service and its tests already use.
 */
export {
  resolvePrice,
  resolveTariff,
  costOf,
  pickTier,
  pricingInfo,
  pricingOverrides,
  pricingRoutes,
  savePricingOverrides,
  savePricingRoutes,
  refreshPricing,
  reloadPricingIfChanged,
  pricingFilePath,
  getPricingState,
  getPricingVersion,
  getPricingFingerprint,
  PRICING_RULES_VERSION,
  __setPricingSnapshotForTests,
  __setRemotePricesForTests,
  __resetPricingForTests,
  __reloadPricingForTests,
} from './tariffs/index.js';
export type { LegacyPriceMatch, CostTokens } from './tariffs/resolve.js';
export type {
  PeakBasis,
  PriceEntry,
  PriceSource,
  PriceTier,
  ProviderMeta,
  ProviderRoute,
  ProviderTariff,
  ResolvedTariff,
} from './tariffs/types.js';
