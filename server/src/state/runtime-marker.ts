import { readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Runtime identity reported by a server started from a copied runtime layout.
 *
 * The desktop shell writes `<buildDir>/.hermit-runtime.json` when it publishes a
 * runtime (marker is authoritative). Stage overrides and older shells have no
 * marker, so the shell may pass the same values through environment variables;
 * the marker always wins over inherited environment values.
 *
 * Only identity keys and optional build time are exposed: never a path or
 * token.
 */
export const RUNTIME_MARKER_FILE = '.hermit-runtime.json';
export const RUNTIME_MARKER_FORMAT = 1;
const KEY_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

export type RuntimeLauncher = 'node' | 'electron';

export interface ParsedRuntimeMarker {
  format: 1;
  buildKey: string;
  builtAt?: string;
  buildId?: string;
  platform?: string;
  arch?: string;
  launcher?: RuntimeLauncher;
  nodeKey?: string;
  nodeVersion?: string;
}

export interface ServerRuntimeIdentity {
  runtimeBuildKey?: string;
  runtimeBuiltAt?: string;
  /** Marker buildId first; `HERMIT_BUILD_ID` falls back. */
  buildId?: string;
  runtimePlatform?: string;
  runtimeArch?: string;
  runtimeLauncher?: RuntimeLauncher;
  runtimeNodeKey?: string;
  runtimeNodeVersion?: string;
}

function validTimestamp(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !Number.isNaN(Date.parse(value));
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

export function parseRuntimeMarker(raw: unknown): ParsedRuntimeMarker | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (record.format !== RUNTIME_MARKER_FORMAT) return null;
  if (typeof record.buildKey !== 'string' || !KEY_PATTERN.test(record.buildKey)) return null;
  if (record.builtAt !== undefined && !validTimestamp(record.builtAt)) return null;
  for (const field of ['buildId', 'platform', 'arch', 'nodeKey', 'nodeVersion'] as const) {
    if (record[field] !== undefined && !nonEmptyString(record[field])) return null;
  }
  if (record.launcher !== undefined && record.launcher !== 'node' && record.launcher !== 'electron') return null;
  return {
    format: RUNTIME_MARKER_FORMAT,
    buildKey: record.buildKey,
    ...(typeof record.builtAt === 'string' ? { builtAt: record.builtAt } : {}),
    ...(typeof record.buildId === 'string' ? { buildId: record.buildId } : {}),
    ...(typeof record.platform === 'string' ? { platform: record.platform } : {}),
    ...(typeof record.arch === 'string' ? { arch: record.arch } : {}),
    ...(record.launcher === 'node' || record.launcher === 'electron' ? { launcher: record.launcher } : {}),
    ...(typeof record.nodeKey === 'string' ? { nodeKey: record.nodeKey } : {}),
    ...(typeof record.nodeVersion === 'string' ? { nodeVersion: record.nodeVersion } : {}),
  };
}

/** Read the marker two levels above `server/src/index.ts`. */
export function readRuntimeMarkerForEntry(entryPath: string): ParsedRuntimeMarker | null {
  const buildDir = path.resolve(path.dirname(entryPath), '../..');
  let text: string;
  try {
    text = readFileSync(path.join(buildDir, RUNTIME_MARKER_FILE), 'utf8');
  } catch {
    return null;
  }
  try {
    return parseRuntimeMarker(JSON.parse(text));
  } catch {
    return null;
  }
}

export function resolveServerRuntimeIdentity(options: {
  entryPath: string;
  env?: NodeJS.ProcessEnv;
}): ServerRuntimeIdentity {
  const env = options.env ?? process.env;
  const envBuildId = nonEmptyString(env.HERMIT_BUILD_ID) ? env.HERMIT_BUILD_ID : undefined;
  const marker = readRuntimeMarkerForEntry(options.entryPath);
  if (marker) {
    // Marker wins wholesale: a stale inherited env value must never replace a
    // marker that simply predates the optional fields. `HERMIT_BUILD_ID` is
    // the only environment fallback for a marker without its own buildId.
    const buildId = marker.buildId ?? envBuildId;
    return {
      runtimeBuildKey: marker.buildKey,
      ...(marker.builtAt ? { runtimeBuiltAt: marker.builtAt } : {}),
      ...(buildId ? { buildId } : {}),
      ...(marker.platform ? { runtimePlatform: marker.platform } : {}),
      ...(marker.arch ? { runtimeArch: marker.arch } : {}),
      ...(marker.launcher ? { runtimeLauncher: marker.launcher } : {}),
      ...(marker.nodeKey ? { runtimeNodeKey: marker.nodeKey } : {}),
      ...(marker.nodeVersion ? { runtimeNodeVersion: marker.nodeVersion } : {}),
    };
  }
  const key =
    typeof env.HERMIT_RUNTIME_BUILD_KEY === 'string' && KEY_PATTERN.test(env.HERMIT_RUNTIME_BUILD_KEY)
      ? env.HERMIT_RUNTIME_BUILD_KEY
      : undefined;
  const builtAt = validTimestamp(env.HERMIT_RUNTIME_BUILT_AT) ? env.HERMIT_RUNTIME_BUILT_AT : undefined;
  return {
    ...(key ? { runtimeBuildKey: key } : {}),
    ...(builtAt ? { runtimeBuiltAt: builtAt } : {}),
    ...(envBuildId ? { buildId: envBuildId } : {}),
  };
}
