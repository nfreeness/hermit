/**
 * Cost pricing façade. The provider-aware implementation lives in
 * `costs/tariffs/`; this module keeps the import path the rest of the cost
 * service and its tests already use.
 */
export {
  resolvePrice,
  resolveTariff,
  costOf,
  pricingInfo,
  pricingOverrides,
  pricingRoutes,
  savePricingOverrides,
  savePricingRoutes,
  refreshPricing,
  reloadPricingIfChanged,
  startPricingWatch,
  stopPricingWatchForTests,
  pricingFilePath,
  getPricingFingerprint,
  __setRemotePricesForTests,
  __resetPricingForTests,
} from './tariffs/index.js';
