import type { AgentBackend, AgentBackendInfo } from '@hermit/protocol';

/** The account remembers at most two pinned runtimes. */
export const MAX_PINNED_BACKENDS = 2;

/** Runtimes this machine can actually start. */
function availableBackends(backends: readonly AgentBackendInfo[] | null | undefined): AgentBackend[] {
  return (backends ?? []).filter((info) => info.available).map((info) => info.backend);
}

/**
 * Whether the server reported this runtime as startable here. Unknown (the
 * list has not loaded, or the runtime is not registered) reads as unavailable
 * so an entry never appears before the fact is known.
 */
export function hasAvailableBackend(
  backends: readonly AgentBackendInfo[] | null | undefined,
  backend: AgentBackend,
): boolean {
  return (backends ?? []).some((info) => info.backend === backend && info.available);
}

/**
 * The harness tabs the root panel shows.
 *
 * Up to four available runtimes are listed in full. Beyond that, the account's
 * pinned pair is the shortcut, falling back to the first two when nothing is
 * pinned. The current runtime is always present: a draft whose runtime is not
 * pinned must still show where it is, without silently changing the pins.
 */
export function visibleBackendTabs(
  backends: readonly AgentBackendInfo[] | null | undefined,
  pinned: readonly AgentBackend[] | null | undefined,
  current: AgentBackend | null | undefined,
): AgentBackend[] {
  const available = availableBackends(backends);
  let shown: AgentBackend[];
  if (available.length <= 4) {
    shown = [...available];
  } else {
    const pinnedAvailable = (pinned ?? []).filter(
      (backend, index, list) => available.includes(backend) && list.indexOf(backend) === index,
    );
    shown =
      pinnedAvailable.length > 0
        ? pinnedAvailable.slice(0, MAX_PINNED_BACKENDS)
        : available.slice(0, MAX_PINNED_BACKENDS);
  }
  if (current && !shown.includes(current)) shown.push(current);
  return shown;
}

/**
 * A pin toggle from the harness page. Pinning a third runtime replaces the
 * earliest pin; toggling an existing pin removes it.
 */
export function pinnedAfterToggle(
  pinned: readonly AgentBackend[] | null | undefined,
  backend: AgentBackend,
): AgentBackend[] {
  const next = [...new Set(pinned ?? [])];
  if (next.includes(backend)) return next.filter((item) => item !== backend);
  next.push(backend);
  while (next.length > MAX_PINNED_BACKENDS) next.shift();
  return next;
}
