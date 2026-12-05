import type { ExtensionModuleView } from '@hermit/protocol';

/**
 * Lazy modules and the rows read for them, kept apart from React.
 *
 * A snapshot that only declares a lazy module carries a stub, not rows. The
 * rows are read once and cached here. Two rules keep a write from unmounting
 * the page: a complete module in the declaration always wins over the cache,
 * and a stub never replaces rows already read.
 */
export type LazyViews = Readonly<Record<string, ExtensionModuleView | null>>;

/** The in-flight lazy reads per module; a read paints only if its id is current. */
export type LazyReadRequests = Record<string, number>;

/** The views to render: complete declarations first, the cache for lazy ones. */
export function resolveExtensionViews(
  declared: readonly ExtensionModuleView[],
  cached: LazyViews,
): ExtensionModuleView[] {
  return declared.flatMap((view) => {
    if (!view.lazy) return [view];
    if (!(view.id in cached)) return [view];
    const loaded = cached[view.id];
    return loaded ? [loaded] : [];
  });
}

/**
 * Keep a complete declaration of a module we read lazily (for example the list
 * a write answers with) as the cached rows, so the stub of a later scan cannot
 * roll them back. A module never read lazily is left alone.
 *
 * A complete declaration also supersedes any lazy read issued before it: the
 * module's request id is bumped, so an answer already on the wire is dropped
 * when it lands instead of overwriting the fresh rows. Only a module whose
 * cached value actually changes is bumped, which keeps the effect idempotent.
 */
export function adoptCompleteViews(
  cached: LazyViews,
  declared: readonly ExtensionModuleView[],
  requests: LazyReadRequests,
): LazyViews {
  let next = cached;
  for (const view of declared) {
    if (view.lazy) continue;
    if (!(view.id in cached) || cached[view.id] === view) continue;
    next = { ...next, [view.id]: view };
    requests[view.id] = (requests[view.id] ?? 0) + 1;
  }
  return next;
}
