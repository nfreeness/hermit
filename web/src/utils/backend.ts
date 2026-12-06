import type { AgentBackend, AgentBackendInfo, BackendFeature } from '@hermit/protocol';

/** Absent on the wire means Claude Code; keep that rule in one place. */
export function backendOf(backend: AgentBackend | null | undefined): AgentBackend {
  return backend ?? 'claude-code';
}

/** Product names stay untranslated, like model and vendor names. */
export function backendName(backend: AgentBackend | null | undefined): string {
  return backendOf(backend) === 'codex' ? 'Codex' : 'Claude Code';
}

/**
 * Cache key for a backend's capabilities in one directory. A model or slash
 * command belongs to the runtime that listed it, so the same cwd has one
 * entry per backend.
 */
export function capabilityKey(backend: AgentBackend | null | undefined, cwd: string): string {
  return `${backendOf(backend)}|${cwd}`;
}

/**
 * Whose capabilities the composer reads. An open conversation keeps the
 * runtime it was created with; until a just-promoted session's summary lands,
 * the draft's pick is still the only known runtime.
 */
export function capabilitiesBackendFor(
  summary: { backend?: AgentBackend } | null | undefined,
  draftBackend: AgentBackend,
): AgentBackend {
  return summary ? backendOf(summary.backend) : draftBackend;
}

/**
 * Whether a backend declared a product capability. The declaration is the
 * server's, not the UI's.
 *
 * A missing list is "unknown", not "nothing": an old server never answered, or
 * the one request failed. Falling back to "no" there would hide the default
 * runtime's menu, compact and goal entries for the rest of the page's life
 * after a single failure. Unknown therefore means the Claude Code baseline —
 * the runtime every build has — and never an invented second runtime. An
 * answered list is authoritative: a backend missing from it declares nothing.
 */
export function supportsFeature(
  backends: readonly AgentBackendInfo[] | null | undefined,
  backend: AgentBackend | null | undefined,
  feature: BackendFeature,
): boolean {
  if (!backends) return backendOf(backend) === 'claude-code';
  const info = backends.find((item) => item.backend === backendOf(backend));
  return info?.features.includes(feature) ?? false;
}

/**
 * What the shared question card may offer for a runtime.
 *
 * The card itself is the same everywhere; "Chat about this" is not. It declines
 * the question but sends the picks back to the model, which only a runtime that
 * declares `questionChat` reads. Showing the row elsewhere would promise a
 * discussion the runtime never sees, so the card hides it there.
 */
export function questionCardActions(
  backends: readonly AgentBackendInfo[] | null | undefined,
  backend: AgentBackend | null | undefined,
): { chat: boolean } {
  return { chat: supportsFeature(backends, backend, 'questionChat') };
}
