import type { AgentBackend, ExtensionsSnapshot } from '@hermit/protocol';
import type { ExtensionListContext } from './provider.js';

/**
 * A short-lived cache in front of a runtime's extension scan.
 *
 * Codex answers from the shared inventory store, which already owns caching,
 * invalidation and background refresh; reading its provider again here would
 * put a second, dumber cache in front of that one. Claude's scan walks the
 * filesystem and settings files instead, and opening the extension page,
 * switching the runtime or the project and the composer's read all ask the
 * same questions, so this keeps one answer for one short window.
 *
 * A persisted projection may seed the first answer (`stale-while-revalidate`):
 * the caller returns the last container at once and the scan refreshes behind
 * it. Values are shared as-is; every caller treats them as read-only. Writes go
 * through `invalidateExtensionCache`, and a manual refresh bypasses the cache
 * without clearing it for everyone else.
 */

export const EXTENSION_CACHE_TTL_MS = 30_000;

interface CacheKey {
  backend: AgentBackend;
  cwd: string | null;
  overview: boolean;
  /**
   * The project directories an overview covers. A changed project list is a
   * different scan, so it gets its own key instead of serving the old groups.
   */
  cwds: string;
}

interface CacheEntry {
  key: CacheKey;
  value: unknown;
  expiresAt: number;
}

interface InflightEntry {
  key: CacheKey;
  promise: Promise<unknown>;
}

interface ExtensionCacheOptions<T> {
  /**
   * A previously persisted answer, read synchronously. It paints first and is
   * replaced by the scan started behind it; errors never pass through here.
   */
  seed?: () => T | null;
}

function directoriesOf(context: ExtensionListContext): string {
  return context.overview === true ? [...(context.cwds ?? [])].sort().join('\u0001') : '';
}

function keyId(key: CacheKey): string {
  return [key.backend, key.overview ? 'overview' : 'plain', key.cwd ?? '', key.cwds].join('\u0000');
}

export class ExtensionCacheStore {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, InflightEntry>();
  /**
   * Bumped by every invalidation. A read that started before a write would
   * otherwise store its pre-write answer after the write has already cleared
   * the map; the epoch makes that late answer a miss instead.
   */
  private epoch = 0;

  constructor(
    private readonly ttlMs: number = EXTENSION_CACHE_TTL_MS,
    private readonly now: () => number = () => Date.now(),
  ) {}

  read<T>(key: CacheKey, force: boolean, load: () => Promise<T>, options?: ExtensionCacheOptions<T>): Promise<T> {
    const id = keyId(key);
    if (!force) {
      const hit = this.entries.get(id);
      if (hit && hit.expiresAt > this.now()) return Promise.resolve(hit.value as T);
    }
    // One read per key at a time: a page that re-renders and a second client
    // asking the same question must not scan twice. A forced read joins the
    // one already running rather than doubling it.
    const pending = this.inflight.get(id);
    if (pending) return pending.promise as Promise<T>;

    let seed: T | null = null;
    if (!force && options?.seed) {
      try {
        seed = options.seed();
      } catch {
        // A broken projection file is a miss, not a failed page.
        seed = null;
      }
    }
    if (seed !== null) {
      // Paint the persisted container now and refresh behind it. The scan is
      // deferred so the first response is not held behind a filesystem walk;
      // a second caller that arrives meanwhile joins the in-flight read.
      this.entries.set(id, { key, value: seed, expiresAt: this.now() + this.ttlMs });
      setImmediate(() => {
        if (this.inflight.has(id)) return;
        void this.start(key, id, load).catch(() => {
          // A refresh behind a seed reports through the next read.
        });
      });
      return Promise.resolve(seed);
    }
    return this.start(key, id, load);
  }

  private start<T>(key: CacheKey, id: string, load: () => Promise<T>): Promise<T> {
    const epoch = this.epoch;
    let source: Promise<T>;
    try {
      source = load();
    } catch (error) {
      return Promise.reject(error);
    }
    let promise: Promise<T>;
    promise = source
      .then((value) => {
        // Errors are not cached: the next request scans again.
        if (this.epoch === epoch) this.entries.set(id, { key, value, expiresAt: this.now() + this.ttlMs });
        return value;
      })
      .then(
        (value) => {
          if (this.inflight.get(id)?.promise === promise) this.inflight.delete(id);
          return value;
        },
        (error: unknown) => {
          if (this.inflight.get(id)?.promise === promise) this.inflight.delete(id);
          throw error;
        },
      );
    this.inflight.set(id, { key, promise });
    return promise;
  }

  /** Drop every entry one runtime's write could have changed. */
  invalidate(backend?: AgentBackend): void {
    this.epoch += 1;
    if (backend === undefined) {
      this.entries.clear();
      this.inflight.clear();
      return;
    }
    for (const [id, entry] of this.entries) {
      if (entry.key.backend === backend) this.entries.delete(id);
    }
    for (const [id, pending] of this.inflight) {
      if (pending.key.backend === backend) this.inflight.delete(id);
    }
  }
}

const store = new ExtensionCacheStore();

/**
 * Answer one extension list read from the short-lived cache. `force` is the
 * manual-refresh path: it skips the entry but still joins an in-flight scan.
 * A `seed` paints the persisted projection until the scan replaces it.
 */
export function cachedExtensionList<T extends ExtensionsSnapshot>(
  backend: AgentBackend,
  context: ExtensionListContext,
  load: () => Promise<T>,
  options?: ExtensionCacheOptions<T>,
): Promise<T> {
  return store.read(
    {
      backend,
      cwd: context.cwd,
      overview: context.overview === true,
      cwds: directoriesOf(context),
    },
    context.force === true,
    load,
    options,
  );
}

export function invalidateExtensionCache(backend?: AgentBackend): void {
  store.invalidate(backend);
}
