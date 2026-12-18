import type { AgentBackend, ExtensionsSnapshot } from '@hermit/protocol';
import { EXTENSIONS_FILE, readJson, writeJsonAtomic } from '../config.js';
import type { ExtensionListContext } from './provider.js';

/**
 * The extension page's persisted projection.
 *
 * A cold start paints the previous container before the runtime or the file
 * scan answers; the refresh runs behind it. Entries carry the runtime's
 * identity fingerprint and the source version they were scanned from, so a
 * changed binary/home/config or an edited source file is never painted as
 * current. The projection is disposable: a read or write failure only costs
 * first-paint speed.
 *
 * The file is bounded: each write drops entries for a superseded identity and
 * keeps only the newest few scopes. Each entry is the whole snapshot, including
 * the legacy `claude` / `codex` payload, so a client from the compatibility
 * window paints the same page from a seed as from a fresh scan.
 */

const PROJECTION_VERSION = 3;

/** Newest scopes kept across runtimes; each scope is one extension page. */
export const MAX_PROJECTION_ENTRIES = 8;

interface PersistedEntry {
  fingerprint: string;
  /** Source version the scan was taken from; a changed version is not painted. */
  version?: string;
  /** Write order for eviction; older files lack it and sort first. */
  savedAt?: number;
  snapshot: ExtensionsSnapshot;
}

interface PersistedFile {
  version: number;
  entries: Record<string, PersistedEntry>;
}

interface ExtensionProjectionOptions {
  /** Persistence path; tests use a temp file instead of the shared state. */
  file?: string;
}

function projectionKey(backend: AgentBackend, context: ExtensionListContext): string {
  const cwds = context.overview === true ? [...(context.cwds ?? [])].sort().join('\u0001') : '';
  return [backend, context.overview === true ? 'overview' : 'plain', context.cwd ?? '', cwds].join('\u0000');
}

/**
 * The machine-wide overview ignores the conversation's cwd. Its projects are
 * the canonical ones the scan walks, so a merge alias appearing or leaving
 * does not churn the key and lose the cold-start paint.
 */
export function overviewProjectionContext(
  context: ExtensionListContext,
  canonicalCwds: readonly string[],
): ExtensionListContext {
  if (context.overview !== true) return context;
  return { ...context, cwd: null, cwds: [...new Set(canonicalCwds)].sort() };
}

function isSnapshot(value: unknown, backend: AgentBackend): value is ExtensionsSnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return record.backend === backend && Array.isArray(record.moduleViews) && typeof record.generatedAt === 'string';
}

function readFile(file: string): PersistedFile | null {
  const raw = readJson<unknown>(file, null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (record.version !== PROJECTION_VERSION || !record.entries || typeof record.entries !== 'object') return null;
  return raw as PersistedFile;
}

function readEntry(
  file: string,
  backend: AgentBackend,
  key: string,
  fingerprint: string,
  version?: string,
): ExtensionsSnapshot | null {
  const parsed = readFile(file);
  const entry = parsed?.entries[key];
  if (!entry || entry.fingerprint !== fingerprint || !isSnapshot(entry.snapshot, backend)) return null;
  if (version !== undefined && entry.version !== version) return null;
  return entry.snapshot;
}

/** The last container for this runtime and scope, or null when absent/stale. */
export function readExtensionProjection<T extends ExtensionsSnapshot>(
  backend: AgentBackend,
  context: ExtensionListContext,
  fingerprint: string,
  options?: ExtensionProjectionOptions,
): T | null {
  return readEntry(
    options?.file ?? EXTENSIONS_FILE,
    backend,
    projectionKey(backend, context),
    fingerprint,
    context.version,
  ) as T | null;
}

/** A changed config root or home replaces that runtime's older projections. */
function prune(file: PersistedFile, backend: AgentBackend, fingerprint: string): void {
  for (const [key, entry] of Object.entries(file.entries)) {
    if (key.split('\u0000')[0] === backend && entry.fingerprint !== fingerprint) delete file.entries[key];
  }
  const entries = Object.entries(file.entries);
  if (entries.length <= MAX_PROJECTION_ENTRIES) return;
  entries.sort((left, right) => (left[1].savedAt ?? 0) - (right[1].savedAt ?? 0));
  for (const [key] of entries.slice(0, entries.length - MAX_PROJECTION_ENTRIES)) delete file.entries[key];
}

/**
 * Keep the newest successful container; a failed scan never overwrites it.
 * The full snapshot goes to disk: old clients still read its legacy payload
 * during the compatibility window, and the entry cap bounds the cost.
 */
export function writeExtensionProjection(
  backend: AgentBackend,
  context: ExtensionListContext,
  fingerprint: string,
  snapshot: ExtensionsSnapshot,
  options?: ExtensionProjectionOptions,
): void {
  const filePath = options?.file ?? EXTENSIONS_FILE;
  const key = projectionKey(backend, context);
  const parsed = readFile(filePath) ?? { version: PROJECTION_VERSION, entries: {} };
  parsed.entries[key] = {
    fingerprint,
    ...(context.version !== undefined ? { version: context.version } : {}),
    savedAt: Date.now(),
    snapshot,
  };
  prune(parsed, backend, fingerprint);
  try {
    writeJsonAtomic(filePath, parsed satisfies PersistedFile);
  } catch {
    // The projection is disposable; a failing disk must not fail the read.
  }
}
