import type { ExtensionsSnapshot } from '@hermit/protocol';

/** How long a scan is reused before the next visit asks the server again. */
export const EXTENSION_SNAPSHOT_TTL_MS = 30_000;

/** Scans kept at once: one for each runtime and project the page visited. */
export const EXTENSION_SNAPSHOT_LIMIT = 8;

interface CachedExtensionsSnapshot {
  snapshot: ExtensionsSnapshot;
  /** When it was read. A stale entry still paints while a refresh runs. */
  at: number;
}

/**
 * The page's identity for a scan. The extension page is machine-wide (runtime
 * + its fingerprint + the project set), so switching the selected project must
 * not throw away the scan or refetch it.
 */
export function extensionSnapshotKey(backend: string): string {
  return backend;
}

/**
 * Whether the response carries rows kept from an earlier scan. Both a
 * background refresh that has not landed and a failed scan can be recovered
 * by reading again, so the page rechecks either within a bounded window.
 */
export function snapshotIsStale(snapshot: ExtensionsSnapshot): boolean {
  return snapshot.stale === true || (snapshot.moduleViews ?? []).some((view) => view.stale === true);
}

/**
 * The extension page's per-window scan cache.
 *
 * Switching runtime or project used to throw the previous scan away, so every
 * switch re-asked the server and showed the loading state again. A scan is
 * keyed by `(backend, cwd)` and stays usable for a short window; the oldest
 * key makes room once the cache is full.
 */
export class ExtensionSnapshotCache {
  private readonly entries = new Map<string, CachedExtensionsSnapshot>();
  private readonly ttlMs: number;
  private readonly limit: number;

  constructor(ttlMs: number = EXTENSION_SNAPSHOT_TTL_MS, limit: number = EXTENSION_SNAPSHOT_LIMIT) {
    this.ttlMs = ttlMs;
    this.limit = limit;
  }

  get(key: string): CachedExtensionsSnapshot | undefined {
    return this.entries.get(key);
  }

  isFresh(key: string, now: number = Date.now()): boolean {
    const entry = this.entries.get(key);
    return entry !== undefined && now - entry.at < this.ttlMs;
  }

  /** Store the newest read; re-setting a key makes it the most recent one. */
  set(key: string, snapshot: ExtensionsSnapshot, now: number = Date.now()): void {
    this.entries.delete(key);
    this.entries.set(key, { snapshot, at: now });
    while (this.entries.size > this.limit) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }
}
