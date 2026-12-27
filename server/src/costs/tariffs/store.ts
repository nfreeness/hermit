/**
 * The persisted price store, version 2.
 *
 * v1 was a flat `model -> price` map: models.dev, LiteLLM and OpenRouter were
 * merged into one key space, so the last source to mention a model set its
 * price and no caller could tell which provider that price belonged to. v2
 * keeps models.dev's provider structure, files the other snapshots under
 * `extras` where they can only be an exact-id last resort, and carries the
 * metadata (name, api, family) that maker and route resolution need.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync, watch, type FSWatcher } from 'node:fs';
import { stat as statAsync } from 'node:fs/promises';
import path from 'node:path';
import type { CostPricingInfo, CostPricingOverride, CostProviderRoute } from '@hermit/protocol';
import { STATE_DIR, writeJsonAtomic } from '../../config.js';
import { BUNDLED_PROVIDERS, type BundledPrice } from './bundled.js';
import { isMembershipProvider } from './makers.js';
import { normalizeModelId } from './normalize.js';
import { peakBasisFor } from './rules.js';
import type {
  PriceEntry,
  PriceSource,
  PriceTier,
  PricingExtras,
  PricingStoreV2,
  ProviderMeta,
  ProviderRoute,
  ProviderTariff,
} from './types.js';
import { errorMessage } from '../../coded-error.js';

/**
 * The price cache belongs to the instance, not to user data: each instance
 * must refresh its own prices. Keeping it in `DATA_DIR` let an older build
 * pointed at the same data directory rewrite the file in the v1 shape and
 * silently downgrade the newer instance.
 */
const PRICING_FILE = path.join(STATE_DIR, 'pricing.json');
const CACHE_TTL_MS = 12 * 60 * 60 * 1000;
/** A failed refresh retries sooner than a successful one. */
const FAILURE_RETRY_MS = 5 * 60 * 1000;
const MAX_OVERRIDES = 500;
const MAX_ROUTES = 200;

export interface ProviderIndex {
  models: Map<string, PriceEntry>;
}

export interface PricingState {
  providers: Map<string, ProviderIndex>;
  bundled: Map<string, ProviderIndex>;
  extras: {
    litellm: Map<string, PriceEntry>;
    openrouter: Map<string, PriceEntry>;
    legacy: Map<string, PriceEntry>;
  };
  /** `${provider ?? '*'}\u0000${normalized model}` -> entry. */
  overrides: Map<string, PriceEntry>;
  routes: ProviderRoute[];
  knownProviders: Set<string>;
  meta: Map<string, ProviderMeta>;
}

const emptyStore = (): PricingStoreV2 => ({
  version: 2,
  fetchedAt: null,
  providers: {},
  extras: {},
  meta: {},
  overrides: [],
  routes: [],
});

let store: PricingStoreV2 = loadStore();
let state: PricingState = buildState(store);
/** Bumped on every snapshot change so resolver memos cannot outlive the data. */
let stateVersion = 0;

/** 1/0.99/0.5 style numbers are user input; negative or NaN is not a price. */
function finite(value: unknown): number | null {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function sanitizeTiers(value: unknown): PriceTier[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: PriceTier[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const input = finite(item.input);
    const output = finite(item.output);
    const above = finite(item.above);
    if (input === null || output === null || above === null) continue;
    out.push({
      above,
      input,
      output,
      cacheRead: finite(item.cacheRead) ?? input,
      cacheWrite: finite(item.cacheWrite) ?? input,
      ...(finite(item.cacheWrite1h) === null ? {} : { cacheWrite1h: finite(item.cacheWrite1h) as number }),
    });
  }
  return out.length > 0 ? out.sort((a, b) => a.above - b.above) : undefined;
}

/**
 * One entry from a persisted or test snapshot. `provider` is the provider it
 * was listed under; it decides the default peak basis and the source label.
 */
function sanitizeEntry(
  raw: unknown,
  provider: string,
  source: PriceSource,
  fallbackBasis = peakBasisFor(provider),
): PriceEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  const input = finite(item.input);
  const output = finite(item.output);
  if (input === null || output === null) return null;
  const peakBasis =
    item.peakBasis === 'off-peak' || item.peakBasis === 'peak' || item.peakBasis === 'flat'
      ? item.peakBasis
      : fallbackBasis;
  const tiers = sanitizeTiers(item.tiers);
  return {
    input,
    output,
    cacheRead: finite(item.cacheRead) ?? input,
    cacheWrite: finite(item.cacheWrite) ?? input,
    ...(finite(item.cacheWrite1h) === null ? {} : { cacheWrite1h: finite(item.cacheWrite1h) as number }),
    ...(tiers ? { tiers } : {}),
    peakBasis,
    source,
    ...(typeof item.family === 'string' ? { family: item.family } : {}),
    ...(typeof item.name === 'string' ? { name: item.name } : {}),
    ...(typeof item.canonicalId === 'string' ? { canonicalId: item.canonicalId } : {}),
    ...(item.free === true ? { free: true } : {}),
  };
}

function sanitizeFlat(value: unknown, source: PriceSource): Record<string, PriceEntry> {
  const out: Record<string, PriceEntry> = {};
  if (!value || typeof value !== 'object') return out;
  for (const [rawKey, raw] of Object.entries(value as Record<string, unknown>)) {
    const key = normalizeModelId(rawKey);
    if (!key) continue;
    // Extras are flat id spaces; no provider owns them.
    const entry = sanitizeEntry(raw, '', source, 'peak');
    if (entry) out[key] = entry;
  }
  return out;
}

function sanitizeProviders(value: unknown): Record<string, ProviderTariff> {
  const out: Record<string, ProviderTariff> = {};
  if (!value || typeof value !== 'object') return out;
  for (const [rawProvider, rawTariff] of Object.entries(value as Record<string, unknown>)) {
    const provider = rawProvider.trim().toLowerCase();
    if (!provider || !rawTariff || typeof rawTariff !== 'object') continue;
    const models = (rawTariff as { models?: unknown }).models;
    if (!models || typeof models !== 'object') continue;
    const tariff: ProviderTariff = { models: {} };
    for (const [rawModel, rawEntry] of Object.entries(models as Record<string, unknown>)) {
      const model = normalizeModelId(rawModel);
      if (!model) continue;
      const entry = sanitizeEntry(rawEntry, provider, 'models.dev');
      if (entry && !tariff.models[model]) tariff.models[model] = entry;
    }
    if (Object.keys(tariff.models).length > 0) out[provider] = tariff;
  }
  return out;
}

function sanitizeMeta(value: unknown): Record<string, ProviderMeta> {
  const out: Record<string, ProviderMeta> = {};
  if (!value || typeof value !== 'object') return out;
  for (const [rawId, raw] of Object.entries(value as Record<string, unknown>)) {
    const id = rawId.trim().toLowerCase();
    if (!id || !raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const kind =
      item.kind === 'vendor' || item.kind === 'relay' || item.kind === 'plan' || item.kind === 'gateway'
        ? item.kind
        : 'unknown';
    out[id] = {
      id,
      name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : id,
      ...(typeof item.api === 'string' && item.api.trim() ? { api: item.api.trim() } : {}),
      kind,
      membership: item.membership === true || isMembershipProvider(id),
    };
  }
  return out;
}

function sanitizeRoutes(value: unknown): ProviderRoute[] {
  if (!Array.isArray(value)) return [];
  const out: ProviderRoute[] = [];
  const seen = new Set<string>();
  for (const raw of value.slice(0, MAX_ROUTES)) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    if (typeof item.pattern !== 'string' || typeof item.provider !== 'string') continue;
    const pattern = item.pattern.trim().toLowerCase().slice(0, 200);
    const provider = item.provider.trim().toLowerCase().slice(0, 100);
    if (!pattern || !provider) continue;
    const key = `${pattern}\u0000${provider}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ pattern, provider });
  }
  return out;
}

function sanitizeOverrides(value: unknown): CostPricingOverride[] {
  // v1 stored an object keyed by model; v2 stores the list the API accepts.
  const items: unknown[] = Array.isArray(value)
    ? value
    : value && typeof value === 'object'
      ? Object.entries(value as Record<string, unknown>).map(([key, raw]) =>
          raw && typeof raw === 'object'
            ? { ...(raw as object), model: (raw as { model?: unknown }).model ?? key }
            : raw,
        )
      : [];
  const out: CostPricingOverride[] = [];
  for (const raw of items.slice(0, MAX_OVERRIDES)) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Partial<CostPricingOverride>;
    if (typeof item.model !== 'string' || !item.model.trim()) continue;
    const input = finite(item.inputPerMillion);
    const output = finite(item.outputPerMillion);
    if (input === null || output === null) continue;
    out.push({
      ...(typeof item.provider === 'string' && item.provider.trim()
        ? { provider: item.provider.trim().toLowerCase() }
        : {}),
      model: item.model.trim().slice(0, 200),
      inputPerMillion: input,
      outputPerMillion: output,
      cacheReadPerMillion: finite(item.cacheReadPerMillion) ?? input,
      cacheWritePerMillion: finite(item.cacheWritePerMillion) ?? input,
    });
  }
  return out;
}

function loadStore(): PricingStoreV2 {
  if (!existsSync(PRICING_FILE)) return emptyStore();
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(PRICING_FILE, 'utf8'));
  } catch {
    return emptyStore();
  }
  if (!value || typeof value !== 'object') return emptyStore();
  const raw = value as Record<string, unknown>;
  if (raw.version === 2) {
    const extras = raw.extras && typeof raw.extras === 'object' ? (raw.extras as Record<string, unknown>) : {};
    return {
      version: 2,
      fetchedAt: typeof raw.fetchedAt === 'string' ? raw.fetchedAt : null,
      providers: sanitizeProviders(raw.providers),
      extras: {
        ...(extras.litellm ? { litellm: sanitizeFlat(extras.litellm, 'litellm') } : {}),
        ...(extras.openrouter ? { openrouter: sanitizeFlat(extras.openrouter, 'openrouter') } : {}),
        ...(extras.legacy ? { legacy: sanitizeFlat(extras.legacy, 'legacy') } : {}),
      },
      meta: sanitizeMeta(raw.meta),
      overrides: sanitizeOverrides(raw.overrides),
      routes: sanitizeRoutes(raw.routes),
      ...(typeof raw.warning === 'string' ? { warning: raw.warning } : {}),
    };
  }
  // v1: keep the user's overrides, demote the flat snapshot to an exact-id
  // last resort, and let the first refresh rebuild real provider tariffs.
  const legacy = sanitizeFlat(raw.remote, 'legacy');
  return {
    ...emptyStore(),
    ...(Object.keys(legacy).length > 0 ? { extras: { legacy } } : {}),
    overrides: sanitizeOverrides(raw.overrides),
    warning: '价格表已升级到按供应商存储；下次联网刷新会补全供应商价格。',
  };
}

function indexTariff(tariff: ProviderTariff): ProviderIndex {
  const models = new Map<string, PriceEntry>();
  for (const [key, entry] of Object.entries(tariff.models)) models.set(normalizeModelId(key), entry);
  return { models };
}

function bundledIndex(): Map<string, ProviderIndex> {
  const out = new Map<string, ProviderIndex>();
  for (const [provider, models] of Object.entries(BUNDLED_PROVIDERS)) {
    const index: ProviderIndex = { models: new Map() };
    for (const [key, price] of Object.entries(models)) {
      const entry = bundleEntry(provider, price);
      index.models.set(normalizeModelId(key), entry);
    }
    out.set(provider, index);
  }
  return out;
}

function bundleEntry(provider: string, price: BundledPrice): PriceEntry {
  return {
    input: price.input,
    output: price.output,
    cacheRead: price.cacheRead,
    cacheWrite: price.cacheWrite,
    ...(price.cacheWrite1h === undefined ? {} : { cacheWrite1h: price.cacheWrite1h }),
    peakBasis: price.peakBasis ?? peakBasisFor(provider),
    source: 'bundled',
    ...(price.family ? { family: price.family } : {}),
    ...(price.name ? { name: price.name } : {}),
  };
}

function overrideKey(provider: string | null | undefined, model: string): string {
  return `${provider ?? '*'}\u0000${normalizeModelId(model)}`;
}

function buildState(next: PricingStoreV2): PricingState {
  const providers = new Map<string, ProviderIndex>();
  for (const [provider, tariff] of Object.entries(next.providers)) {
    providers.set(provider, indexTariff(tariff));
  }
  const extras = {
    litellm: new Map(Object.entries(next.extras.litellm ?? {})),
    openrouter: new Map(Object.entries(next.extras.openrouter ?? {})),
    legacy: new Map(Object.entries(next.extras.legacy ?? {})),
  };
  const overrides = new Map<string, PriceEntry>();
  for (const item of next.overrides) {
    overrides.set(overrideKey(item.provider ?? null, item.model), {
      input: item.inputPerMillion,
      output: item.outputPerMillion,
      cacheRead: item.cacheReadPerMillion,
      cacheWrite: item.cacheWritePerMillion,
      peakBasis: 'flat',
      source: 'user',
    });
  }
  const meta = new Map(Object.entries(next.meta));
  const knownProviders = new Set<string>([...providers.keys(), ...meta.keys(), ...Object.keys(BUNDLED_PROVIDERS)]);
  return {
    providers,
    bundled: bundledIndex(),
    extras,
    overrides,
    routes: next.routes,
    knownProviders,
    meta,
  };
}

function persist(): void {
  try {
    writeJsonAtomic(PRICING_FILE, store);
    loadedMtimeMs = pricingMtimeMs();
  } catch {
    /* pricing is best effort */
  }
}

function applyStore(next: PricingStoreV2): void {
  store = next;
  state = buildState(next);
  stateVersion += 1;
}

export function getPricingState(): PricingState {
  return state;
}

export function getPricingVersion(): number {
  return stateVersion;
}

/**
 * Bumped by hand when bundled prices or cost rules change. It is part of the
 * fingerprint so a code update can invalidate persisted rollups.
 */
export const PRICING_RULES_VERSION = 1;

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stable(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * Hash the effective price data, not the file bytes: `fetchedAt` and `warning`
 * change on every successful remote refresh even when no price did, and a
 * fingerprint over them would trigger a full recost after every restart.
 */
export function getPricingFingerprint(): string {
  const payload = {
    rules: PRICING_RULES_VERSION,
    providers: store.providers,
    extras: store.extras,
    meta: store.meta,
    overrides: store.overrides,
    routes: store.routes,
  };
  return createHash('sha256').update(stable(payload)).digest('hex').slice(0, 24);
}

export function pricingFilePath(): string {
  return PRICING_FILE;
}

export function pricingInfo(): CostPricingInfo {
  const models = new Set<string>();
  for (const tariff of state.providers.values()) for (const key of tariff.models.keys()) models.add(key);
  for (const key of state.overrides.keys()) models.add(key.slice(key.indexOf('\u0000') + 1));
  for (const tariff of state.bundled.values()) for (const key of tariff.models.keys()) models.add(key);
  return {
    source: store.overrides.length > 0 ? 'user' : state.providers.size > 0 ? 'remote' : 'bundled',
    updatedAt: store.fetchedAt,
    models: models.size,
    providers: state.providers.size,
    routes: store.routes.length,
    ...(store.warning ? { warning: store.warning } : {}),
  };
}

export function pricingOverrides(): CostPricingOverride[] {
  return store.overrides.map((override) => ({ ...override }));
}

export function pricingRoutes(): ProviderRoute[] {
  return store.routes.map((route) => ({ ...route }));
}

export function savePricingOverrides(overrides: CostPricingOverride[]): CostPricingInfo {
  applyStore({ ...store, overrides: sanitizeOverrides(overrides) });
  persist();
  return pricingInfo();
}

export function savePricingRoutes(routes: CostProviderRoute[]): CostPricingInfo {
  applyStore({ ...store, routes: sanitizeRoutes(routes) });
  persist();
  return pricingInfo();
}

const pricingMtimeMs = (): number => {
  try {
    return statSync(PRICING_FILE).mtimeMs;
  } catch {
    return 0;
  }
};

let loadedMtimeMs = pricingMtimeMs();

/** Pick up edits to `pricing.json` made outside the app. */
export function reloadPricingIfChanged(): boolean {
  const mtime = pricingMtimeMs();
  if (mtime === loadedMtimeMs) return false;
  loadedMtimeMs = mtime;
  applyStore(loadStore());
  return true;
}

const PRICING_WATCH_DEBOUNCE_MS = 100;
/**
 * `fs.watch` can delay or drop an event (heavy load, network mount, editor
 * save). The cheap async mtime probe is a fallback so an external edit is
 * still noticed without waiting forever.
 */
const PRICING_POLL_MS = 1_000;
let pricingWatcher: FSWatcher | null = null;
let pricingWatchTimer: NodeJS.Timeout | null = null;
let pricingPollTimer: NodeJS.Timeout | null = null;
let pricingPollRunning = false;

async function pollPricingChange(onChanged: () => void): Promise<void> {
  if (pricingPollRunning) return;
  pricingPollRunning = true;
  try {
    let mtime = 0;
    try {
      mtime = (await statAsync(PRICING_FILE)).mtimeMs;
    } catch {
      mtime = 0;
    }
    if (pricingPollTimer && mtime !== loadedMtimeMs && reloadPricingIfChanged()) onChanged();
  } finally {
    pricingPollRunning = false;
  }
}

/**
 * Watch `pricing.json` outside the request path. The summary request reads
 * only the in-memory store; external edits are detected here, reloaded on a
 * short debounce, and announced so the indexer recosts and the main cache key
 * moves to the new fingerprint.
 */
export function startPricingWatch(onChanged: () => void): void {
  if (!pricingWatcher) {
    try {
      const file = path.basename(PRICING_FILE);
      const watcher = watch(path.dirname(PRICING_FILE), { persistent: false }, (_event, filename) => {
        if (filename && filename.toString() !== file) return;
        if (pricingWatchTimer) clearTimeout(pricingWatchTimer);
        pricingWatchTimer = setTimeout(() => {
          pricingWatchTimer = null;
          if (reloadPricingIfChanged()) onChanged();
        }, PRICING_WATCH_DEBOUNCE_MS);
        pricingWatchTimer.unref?.();
      });
      watcher.on('error', () => {
        watcher.close();
        if (pricingWatcher === watcher) pricingWatcher = null;
      });
      watcher.unref?.();
      pricingWatcher = watcher;
    } catch {
      pricingWatcher = null;
    }
  }
  if (!pricingPollTimer) {
    pricingPollTimer = setInterval(() => {
      void pollPricingChange(onChanged);
    }, PRICING_POLL_MS);
    pricingPollTimer.unref?.();
  }
}

/** Stop watching and clear the pending debounce (server shutdown / tests). */
export function stopPricingWatch(): void {
  if (pricingWatchTimer) clearTimeout(pricingWatchTimer);
  pricingWatchTimer = null;
  if (pricingPollTimer) clearInterval(pricingPollTimer);
  pricingPollTimer = null;
  pricingWatcher?.close();
  pricingWatcher = null;
}

const MODELS_DEV = 'https://models.dev/api.json';
const LITELLM = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
const OPENROUTER = 'https://openrouter.ai/api/v1/models';

async function fetchJson(url: string, timeoutMs = 6000): Promise<unknown> {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: { 'user-agent': 'Hermit cost pricing' },
  });
  if (!response.ok) throw new Error(`${url} -> HTTP ${response.status}`);
  return response.json();
}

function parseModelsDev(value: unknown): {
  providers: Record<string, ProviderTariff>;
  meta: Record<string, ProviderMeta>;
} {
  const providers: Record<string, ProviderTariff> = {};
  const meta: Record<string, ProviderMeta> = {};
  if (!value || typeof value !== 'object') return { providers, meta };
  for (const [rawProvider, raw] of Object.entries(value as Record<string, unknown>)) {
    const provider = rawProvider.trim().toLowerCase();
    if (!provider || !raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const models = item.models;
    if (!models || typeof models !== 'object') continue;
    const membership = isMembershipProvider(provider);
    const tariff: ProviderTariff = { models: {} };
    for (const [rawModel, rawModelValue] of Object.entries(models as Record<string, unknown>)) {
      if (!rawModelValue || typeof rawModelValue !== 'object') continue;
      const model = rawModelValue as Record<string, unknown>;
      const cost = model.cost;
      if (!cost || typeof cost !== 'object') continue;
      const rawCost = cost as Record<string, unknown>;
      const input = finite(rawCost.input);
      const output = finite(rawCost.output);
      if (input === null || output === null) continue;
      const key = normalizeModelId(rawModel);
      if (!key || tariff.models[key]) continue;
      const tiers = parseModelsDevTiers(rawCost.tiers);
      tariff.models[key] = {
        input,
        output,
        cacheRead: finite(rawCost.cache_read) ?? input,
        cacheWrite: finite(rawCost.cache_write) ?? input,
        ...(finite(rawCost.cache_write_1h) === null ? {} : { cacheWrite1h: finite(rawCost.cache_write_1h) as number }),
        ...(tiers ? { tiers } : {}),
        peakBasis: peakBasisFor(provider),
        source: 'models.dev',
        ...(typeof model.family === 'string' ? { family: model.family } : {}),
        ...(typeof model.name === 'string' ? { name: model.name } : {}),
        ...(typeof model.canonical_id === 'string' ? { canonicalId: model.canonical_id } : {}),
        ...(input === 0 && output === 0 && !membership ? { free: true } : {}),
      };
    }
    if (Object.keys(tariff.models).length > 0) providers[provider] = tariff;
    const kind = membership ? 'plan' : item.npm ? 'vendor' : 'unknown';
    meta[provider] = {
      id: provider,
      name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : provider,
      ...(typeof item.api === 'string' && item.api.trim() ? { api: item.api.trim() } : {}),
      kind,
      membership,
    };
  }
  return { providers, meta };
}

function parseModelsDevTiers(value: unknown): PriceTier[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: PriceTier[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const tier = item.tier;
    if (!tier || typeof tier !== 'object') continue;
    const size = finite((tier as Record<string, unknown>).size);
    if (size === null) continue;
    const input = finite(item.input);
    const output = finite(item.output);
    if (input === null || output === null) continue;
    out.push({
      above: size,
      input,
      output,
      cacheRead: finite(item.cache_read) ?? input,
      cacheWrite: finite(item.cache_write) ?? input,
    });
  }
  return out.length > 0 ? out.sort((a, b) => a.above - b.above) : undefined;
}

function parseLiteLlm(value: unknown): Record<string, PriceEntry> {
  const out: Record<string, PriceEntry> = {};
  if (!value || typeof value !== 'object') return out;
  for (const [rawModel, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const perToken = (key: string): number | null => {
      const number = finite(item[key]);
      return number === null ? null : number * 1_000_000;
    };
    const input = perToken('input_cost_per_token');
    const output = perToken('output_cost_per_token');
    if (input === null || output === null) continue;
    const key = normalizeModelId(rawModel);
    if (!key || out[key]) continue;
    out[key] = {
      input,
      output,
      cacheRead: perToken('cache_read_input_token_cost') ?? input,
      cacheWrite: perToken('cache_creation_input_token_cost') ?? input,
      peakBasis: 'peak',
      source: 'litellm',
    };
  }
  return out;
}

function parseOpenRouter(value: unknown): Record<string, PriceEntry> {
  const out: Record<string, PriceEntry> = {};
  if (!value || typeof value !== 'object') return out;
  const data = (value as { data?: unknown }).data;
  if (!Array.isArray(data)) return out;
  for (const raw of data) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as { id?: unknown; pricing?: unknown };
    if (typeof item.id !== 'string' || !item.pricing || typeof item.pricing !== 'object') continue;
    const pricing = item.pricing as Record<string, unknown>;
    const perToken = (key: string): number | null => {
      const number = finite(pricing[key]);
      return number === null ? null : number * 1_000_000;
    };
    const input = perToken('prompt');
    const output = perToken('completion');
    if (input === null || output === null) continue;
    const key = normalizeModelId(item.id);
    if (!key || out[key]) continue;
    out[key] = {
      input,
      output,
      cacheRead: perToken('input_cache_read') ?? input,
      cacheWrite: perToken('input_cache_write') ?? input,
      peakBasis: 'peak',
      source: 'openrouter',
    };
  }
  return out;
}

let refreshInFlight: Promise<boolean> | null = null;
let lastAttemptMs = 0;

/**
 * Refresh the remote snapshots. models.dev is the only source of provider
 * identity; LiteLLM and OpenRouter go to `extras` and can never become a
 * provider or a maker's price.
 */
export function refreshPricing(force = false): Promise<boolean> {
  if (refreshInFlight) return refreshInFlight;
  const fetchedAt = store.fetchedAt ? Date.parse(store.fetchedAt) : 0;
  const retryAfter = state.providers.size > 0 ? CACHE_TTL_MS : FAILURE_RETRY_MS;
  const last = Math.max(Number.isFinite(fetchedAt) ? fetchedAt : 0, lastAttemptMs);
  if (!force && Date.now() - last < retryAfter) return Promise.resolve(false);

  refreshInFlight = (async () => {
    lastAttemptMs = Date.now();
    const problems: string[] = [];
    const [modelsDev, liteLlm, openRouter] = await Promise.allSettled([
      fetchJson(MODELS_DEV),
      fetchJson(LITELLM),
      fetchJson(OPENROUTER),
    ]);

    let changed = false;
    const next: PricingStoreV2 = { ...store };

    if (modelsDev.status === 'fulfilled') {
      try {
        const parsed = parseModelsDev(modelsDev.value);
        if (Object.keys(parsed.providers).length > 0) {
          next.providers = parsed.providers;
          next.meta = parsed.meta;
          next.fetchedAt = new Date().toISOString();
          changed = true;
        } else {
          problems.push('models.dev 返回了空目录');
        }
      } catch (error) {
        problems.push(errorMessage(error));
      }
    } else {
      problems.push(errorMessage(modelsDev.reason));
    }

    const extraSources = [
      { key: 'litellm' as const, result: liteLlm, parse: parseLiteLlm },
      { key: 'openrouter' as const, result: openRouter, parse: parseOpenRouter },
    ];
    for (const source of extraSources) {
      if (source.result.status !== 'fulfilled') {
        problems.push(errorMessage(source.result.reason));
        continue;
      }
      try {
        const parsed = source.parse(source.result.value);
        if (Object.keys(parsed).length > 0) {
          next.extras = { ...next.extras, [source.key]: parsed };
          changed = true;
        }
      } catch (error) {
        problems.push(errorMessage(error));
      }
    }

    if (changed) {
      // The network awaits above can overlap a user save. `next` was copied
      // before them, so its overrides/routes may be stale; take the latest.
      applyStore({
        ...next,
        overrides: store.overrides,
        routes: store.routes,
        warning: problems.length > 0 ? problems[0] : undefined,
      });
      persist();
    } else if (!store.warning && problems.length > 0) {
      applyStore({ ...store, warning: problems[0] });
      persist();
    }
    return changed;
  })().finally(() => {
    refreshInFlight = null;
  });
  return refreshInFlight;
}

/* ------------------------------------------------------------------ tests */

/** Replace the whole snapshot without touching disk. */
export function __setPricingSnapshotForTests(snapshot: {
  providers?: Record<string, ProviderTariff>;
  extras?: PricingExtras;
  meta?: Record<string, ProviderMeta>;
  overrides?: CostPricingOverride[];
  routes?: ProviderRoute[];
  fetchedAt?: string | null;
}): void {
  applyStore({
    version: 2,
    fetchedAt: snapshot.fetchedAt ?? new Date().toISOString(),
    providers: sanitizeProviders(snapshot.providers ?? {}),
    extras: {
      ...(snapshot.extras?.litellm ? { litellm: sanitizeFlat(snapshot.extras.litellm, 'litellm') } : {}),
      ...(snapshot.extras?.openrouter ? { openrouter: sanitizeFlat(snapshot.extras.openrouter, 'openrouter') } : {}),
      ...(snapshot.extras?.legacy ? { legacy: sanitizeFlat(snapshot.extras.legacy, 'legacy') } : {}),
    },
    meta: sanitizeMeta(snapshot.meta ?? {}),
    overrides: sanitizeOverrides(snapshot.overrides ?? []),
    routes: sanitizeRoutes(snapshot.routes ?? []),
  });
}

/** v1-compatible test hook: a provider-less flat table. */
export function __setRemotePricesForTests(
  prices: Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number; provider?: string }>,
): void {
  applyStore({
    ...store,
    fetchedAt: new Date().toISOString(),
    extras: { ...store.extras, legacy: sanitizeFlat(prices, 'legacy') },
  });
}

export function __resetPricingForTests(): void {
  applyStore(emptyStore());
}

/** Re-read `pricing.json` as the app does, for migration tests. */
export function __reloadPricingForTests(): void {
  loadedMtimeMs = pricingMtimeMs();
  applyStore(loadStore());
}
