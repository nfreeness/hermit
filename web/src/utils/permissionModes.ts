import type { AgentBackend, AgentBackendInfo, PermissionMode } from '@hermit/protocol';
import { backendOf } from './backend';

/**
 * The modes a runtime can actually run, or null while the backend list has not
 * arrived. Null is "unknown", not "none": callers keep the current value
 * instead of narrowing the UI on a guess. A backend missing from an answered
 * list declares nothing.
 */
export function permissionModesFor(
  backends: readonly AgentBackendInfo[] | null | undefined,
  backend: AgentBackend | null | undefined,
): readonly PermissionMode[] | null {
  if (!backends) return null;
  return backends.find((item) => item.backend === backendOf(backend))?.permissionModes ?? [];
}

/**
 * A mode this backend accepts. A session can carry a mode recorded by another
 * runtime (a merged or stale record); showing it would offer a pick the server
 * rejects, so fall back to `default`, then to whatever the backend lists first.
 */
export function resolvePermissionMode(
  backends: readonly AgentBackendInfo[] | null | undefined,
  backend: AgentBackend | null | undefined,
  mode: PermissionMode,
): PermissionMode {
  const modes = permissionModesFor(backends, backend);
  if (!modes || modes.includes(mode)) return mode;
  if (modes.includes('default')) return 'default';
  return modes[0] ?? mode;
}

/** Keep only the permission rows this runtime declares. */
export function filterPermissionOptions<T extends { value: PermissionMode }>(
  backends: readonly AgentBackendInfo[] | null | undefined,
  backend: AgentBackend | null | undefined,
  options: readonly T[],
): T[] {
  const modes = permissionModesFor(backends, backend);
  if (!modes) return [...options];
  const allowed = new Set(modes);
  return options.filter((option) => allowed.has(option.value));
}
