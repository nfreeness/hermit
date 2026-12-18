/**
 * Diagnostic version for live runtime state (run registry, external session
 * registry). It is informational only and must never be used as a cached
 * response key: live overlays are applied per request.
 */
let runtimeVersion = 0;

export function getRuntimeVersion(): number {
  return runtimeVersion;
}

export function bumpRuntimeVersion(): void {
  runtimeVersion += 1;
}
