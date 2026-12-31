/**
 * Shared reader for `GET /api/meta`.
 *
 * The capability contract and the sidebar home directory both read `/api/meta`;
 * one cached request per token keeps a first screen from fetching it twice.
 * Forced refreshes (token change, reconnect) start a new request and ignore
 * any slower older response.
 */
import { api, getToken, type MetaInfo } from './api';

let generation = 0;
let pending: { token: string; promise: Promise<MetaInfo> } | null = null;
let cached: { token: string; meta: MetaInfo } | null = null;
const listeners = new Set<(meta: MetaInfo) => void>();

export function loadServerMeta(options: { force?: boolean } = {}): Promise<MetaInfo> {
  const token = getToken();
  if (options.force) {
    generation += 1;
  } else {
    if (pending && pending.token === token) return pending.promise;
    if (cached && cached.token === token) return Promise.resolve(cached.meta);
  }
  const requestGeneration = generation;
  let entry: { token: string; promise: Promise<MetaInfo> } | null = null;
  const promise = api
    .meta()
    .then((meta) => {
      if (requestGeneration === generation && token === getToken()) {
        cached = { token, meta };
        for (const listener of listeners) listener(meta);
      }
      return meta;
    })
    .finally(() => {
      if (pending === entry) pending = null;
    });
  entry = { token, promise };
  pending = entry;
  return promise;
}

/** Latest `/api/meta` snapshot for the active token, if one has loaded. */
export function getCachedServerMeta(): MetaInfo | null {
  const token = getToken();
  return cached && cached.token === token ? cached.meta : null;
}

/** Subscribe to successful `/api/meta` loads; returns the unsubscribe callback. */
export function onServerMeta(listener: (meta: MetaInfo) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function resetServerMetaForTests(): void {
  generation += 1;
  pending = null;
  cached = null;
  listeners.clear();
}
