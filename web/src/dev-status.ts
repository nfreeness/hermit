import { api, type DevStatus } from './api';

/**
 * The server's dev-only data-directory status. Read once at boot and cached
 * here, because the settings page renders its dev card from this value: if the
 * read started when that page mounted, the card (and its last hint) would pop
 * in after first paint.
 *
 * A production server answers 404; the cached `null` is the "no dev section"
 * answer, not a failure to report.
 */
let cached: DevStatus | null | undefined;
let inflight: Promise<DevStatus | null> | null = null;

function fetchDevStatus(): Promise<DevStatus | null> {
  const promise = api.dev().then(
    (status) => {
      cached = status;
      return status;
    },
    () => {
      cached = null;
      return null;
    },
  );
  inflight = promise;
  void promise.finally(() => {
    if (inflight === promise) inflight = null;
  });
  return promise;
}

/**
 * Read the status, sharing a request that is already in flight. The boot call
 * may reuse the cache; the settings page asks for a refresh so a write made in
 * another window (or while this one was closed) is picked up.
 */
export function loadDevStatus({ refresh = false } = {}): Promise<DevStatus | null> {
  if (inflight) return inflight;
  if (!refresh && cached !== undefined) return Promise.resolve(cached);
  return fetchDevStatus();
}

/** Keep the cache in step with a write made from the settings page. */
export function rememberDevStatus(status: DevStatus): void {
  cached = status;
}

/** The answer already known to this page, or null before the read lands. */
export function cachedDevStatus(): DevStatus | null {
  return cached ?? null;
}
