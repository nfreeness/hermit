import { createHash, type Hash } from 'node:crypto';
import {
  closeSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  readlinkSync,
  type Dirent,
} from 'node:fs';
import path from 'node:path';

/**
 * Single implementation of the stage/runtime manifest schemas and tree hashes.
 *
 * `.hermit-stage.json` lets the desktop shell copy the runtime out of the app
 * bundle without re-hashing the whole dependency tree at launch:
 *   depsKey  is the digest of the staged server/node_modules itself (content,
 *            modes and symlink structure), so any deploy/cleanup/permission
 *            transform that changes the dependency payload invalidates it;
 *   buildKey changes when the staged server code or web build changes; it also
 *            folds in depsKey because node_modules is linked to that copy.
 * A fast rebuild with the same dependency payload therefore reuses the copied
 * deps and only copies the small code/web tree.
 *
 * Without a stage manifest (acceptance fixtures, direct stages) the fallback
 * hashes the small non-dependency tree and the dependency directory metadata;
 * its key formulas are kept exactly as implemented historically (they differ
 * from `stageManifest` in how symlink targets and dependency metadata enter
 * the digest, and the outer hashes wrap the inner hex digests).
 *
 * This module deliberately has no relative imports so build scripts can import
 * it directly with Node's type stripping.
 */
export const STAGE_MANIFEST_FILE = '.hermit-stage.json';
export const RUNTIME_MARKER_FILE = '.hermit-runtime.json';
export const DEPS_MARKER_FILE = '.hermit-deps.json';
export const RUNTIME_FORMAT = 1;

const KEY_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

export type RuntimeLauncher = 'electron' | 'node';

export interface StageManifest {
  format: 1;
  depsKey: string;
  buildKey: string;
  /** ISO stage build time; not part of the content hash (format stays 1). */
  builtAt?: string;
}

export interface RuntimeMarker {
  format: 1;
  buildKey: string;
  depsKey: string;
  buildId?: string;
  platform?: string;
  arch?: string;
  builtAt?: string;
  /** Absent means the legacy Electron launcher. */
  launcher?: RuntimeLauncher;
  nodeKey?: string;
  nodeVersion?: string;
}

type PathApi = Pick<typeof path, 'resolve' | 'relative' | 'dirname' | 'isAbsolute' | 'sep'>;

function hashFileContent(hash: Hash, file: string): void {
  const fd = openSync(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(1 << 20);
    let read = readSync(fd, buffer, 0, buffer.length, null);
    while (read > 0) {
      hash.update(buffer.subarray(0, read));
      read = readSync(fd, buffer, 0, buffer.length, null);
    }
  } finally {
    closeSync(fd);
  }
}

/** Windows readlink/junction paths may carry an extended-length prefix. */
function stripWindowsLongPathPrefix(value: string): string {
  if (value.startsWith('\\\\?\\')) {
    const rest = value.slice(4);
    if (rest.length >= 4 && rest.slice(0, 3).toLowerCase() === 'unc' && rest[3] === '\\') {
      return `\\\\${rest.slice(4)}`;
    }
    return rest;
  }
  if (value.startsWith('//?/')) {
    const rest = value.slice(4);
    if (rest.length >= 4 && rest.slice(0, 3).toLowerCase() === 'unc' && rest[3] === '/') {
      return `//${rest.slice(4)}`;
    }
    return rest;
  }
  return value;
}

function normalizeWin32Paths(pathApi: PathApi, value: string): string {
  return pathApi.sep === '\\' ? stripWindowsLongPathPrefix(value) : value;
}

function insideRoot(pathApi: PathApi, root: string, resolved: string): string | null {
  const relative = pathApi.relative(root, resolved);
  if (relative === '') return '';
  if (relative === '..' || relative.startsWith(`..${pathApi.sep}`) || pathApi.isAbsolute(relative)) return null;
  return relative;
}

export function normalizedLinkTarget(root: string, file: string, linkTarget: string, pathApi: PathApi = path): string {
  const normalizedRoot = normalizeWin32Paths(pathApi, root);
  const normalizedFile = normalizeWin32Paths(pathApi, file);
  const normalizedTarget = normalizeWin32Paths(pathApi, linkTarget);
  const resolved = pathApi.resolve(pathApi.dirname(normalizedFile), normalizedTarget);
  const relative = insideRoot(pathApi, normalizedRoot, resolved);
  // Resolve internal links relative to the tree root so absolute junction
  // paths on Windows do not make the key depend on the build machine's path.
  return relative === null ? normalizedTarget : `@${relative.split(pathApi.sep).join('/')}`;
}

export function hashTreeContent(
  hash: Hash,
  root: string,
  { exclude = new Set<string>(), prefix = '' }: { exclude?: ReadonlySet<string>; prefix?: string } = {},
): Hash {
  const visit = (relativeDir: string): void => {
    const dir = relativeDir ? path.join(root, relativeDir) : root;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const rel = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      if (exclude.has(rel)) continue;
      const full = path.join(dir, entry.name);
      const stats = lstatSync(full);
      if (stats.isSymbolicLink()) {
        hash.update(`${prefix}l:${rel}:${normalizedLinkTarget(root, full, readlinkSync(full))}\n`);
      } else if (stats.isDirectory()) {
        hash.update(`${prefix}d:${rel}\n`);
        visit(rel);
      } else if (stats.isFile()) {
        hash.update(`${prefix}f:${rel}:${stats.size}:${stats.mode & 0o777}\n`);
        hashFileContent(hash, full);
        hash.update('\n');
      }
    }
  };
  visit('');
  return hash;
}

export function stageManifest(options: {
  stageRoot: string;
  targetPlatform: string;
  targetArch: string;
  builtAt?: string;
}): StageManifest {
  const { stageRoot, targetPlatform, targetArch, builtAt } = options;
  const depsHash = createHash('sha256');
  depsHash.update(`${targetPlatform}-${targetArch}\0`);
  hashTreeContent(depsHash, path.join(stageRoot, 'server', 'node_modules'));
  const depsKey = depsHash.digest('hex').slice(0, 24);
  const buildHash = createHash('sha256');
  buildHash.update(`${targetPlatform}-${targetArch}\0${depsKey}\0`);
  hashTreeContent(buildHash, stageRoot, {
    exclude: new Set(['server/node_modules', STAGE_MANIFEST_FILE, RUNTIME_MARKER_FILE]),
  });
  const buildKey = buildHash.digest('hex').slice(0, 24);
  const timestamp =
    typeof builtAt === 'string' && builtAt.length > 0 && !Number.isNaN(Date.parse(builtAt)) ? builtAt : undefined;
  return timestamp ? { format: 1, depsKey, buildKey, builtAt: timestamp } : { format: 1, depsKey, buildKey };
}

function shortDigest(hash: Hash): string {
  return hash.digest('hex').slice(0, 24);
}

/** Fallback tree hash: historical metadata form for deps and raw-link form for builds. */
function hashFileTree(hash: Hash, root: string, options: { exclude: ReadonlySet<string>; content: boolean }): void {
  const visit = (relativeDir: string): void => {
    const absoluteDir = relativeDir ? path.join(root, relativeDir) : root;
    let entries: Dirent[];
    try {
      entries = readdirSync(absoluteDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const relative = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      if (options.exclude.has(relative)) continue;
      const absolute = path.join(absoluteDir, entry.name);
      let stats;
      try {
        stats = lstatSync(absolute);
      } catch {
        continue;
      }
      if (stats.isSymbolicLink()) {
        let target = '';
        try {
          target = readlinkSync(absolute);
        } catch {
          /* unreadable link; still distinguish it from a regular file */
        }
        hash.update(`l:${relative}:${target}\n`);
      } else if (stats.isDirectory()) {
        hash.update(`d:${relative}\n`);
        visit(relative);
      } else if (stats.isFile()) {
        if (options.content) {
          hash.update(`f:${relative}:${stats.size}:${stats.mode & 0o777}\n`);
          hash.update(readFileSync(absolute));
          hash.update('\n');
        } else {
          hash.update(`f:${relative}:${stats.size}:${stats.mtimeMs}:${stats.mode & 0o777}\n`);
        }
      }
    }
  };
  visit('');
}

function fallbackManifest(stageRoot: string, platform: string, arch: string): StageManifest {
  const buildHash = createHash('sha256');
  hashFileTree(buildHash, stageRoot, {
    exclude: new Set(['server/node_modules', STAGE_MANIFEST_FILE, RUNTIME_MARKER_FILE]),
    content: true,
  });
  const depsHash = createHash('sha256');
  hashFileTree(depsHash, path.join(stageRoot, 'server', 'node_modules'), {
    exclude: new Set(),
    content: false,
  });
  const depsKey = shortDigest(createHash('sha256').update(`${platform}-${arch}\0`).update(depsHash.digest('hex')));
  const buildKey = shortDigest(
    createHash('sha256').update(`${platform}-${arch}\0${depsKey}\0`).update(buildHash.digest('hex')),
  );
  return { format: RUNTIME_FORMAT, depsKey, buildKey };
}

function validTimestamp(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && !Number.isNaN(Date.parse(value)) ? value : undefined;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

export function readStageManifest(stageRoot: string): StageManifest | null {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path.join(stageRoot, STAGE_MANIFEST_FILE), 'utf8'));
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  if (record.format !== RUNTIME_FORMAT) return null;
  if (typeof record.depsKey !== 'string' || !KEY_PATTERN.test(record.depsKey)) return null;
  if (typeof record.buildKey !== 'string' || !KEY_PATTERN.test(record.buildKey)) return null;
  const builtAt = validTimestamp(record.builtAt);
  return {
    format: RUNTIME_FORMAT,
    depsKey: record.depsKey,
    buildKey: record.buildKey,
    ...(builtAt ? { builtAt } : {}),
  };
}

/** Read and validate `<buildDir>/.hermit-runtime.json`; corrupt reads as null. */
export function readRuntimeMarker(buildDir: string): RuntimeMarker | null {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path.join(buildDir, RUNTIME_MARKER_FILE), 'utf8'));
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.format !== RUNTIME_FORMAT) return null;
  if (typeof record.buildKey !== 'string' || !KEY_PATTERN.test(record.buildKey)) return null;
  if (typeof record.depsKey !== 'string' || !KEY_PATTERN.test(record.depsKey)) return null;
  if (record.buildId !== undefined && !nonEmptyString(record.buildId)) return null;
  if (record.platform !== undefined && !nonEmptyString(record.platform)) return null;
  if (record.arch !== undefined && !nonEmptyString(record.arch)) return null;
  if (record.builtAt !== undefined && validTimestamp(record.builtAt) === undefined) return null;
  if (record.launcher !== undefined && record.launcher !== 'electron' && record.launcher !== 'node') return null;
  if (record.nodeKey !== undefined && !nonEmptyString(record.nodeKey)) return null;
  if (record.nodeVersion !== undefined && !nonEmptyString(record.nodeVersion)) return null;
  return {
    format: RUNTIME_FORMAT,
    buildKey: record.buildKey,
    depsKey: record.depsKey,
    ...(typeof record.buildId === 'string' ? { buildId: record.buildId } : {}),
    ...(typeof record.platform === 'string' ? { platform: record.platform } : {}),
    ...(typeof record.arch === 'string' ? { arch: record.arch } : {}),
    ...(typeof record.builtAt === 'string' ? { builtAt: record.builtAt } : {}),
    ...(record.launcher === 'electron' || record.launcher === 'node' ? { launcher: record.launcher } : {}),
    ...(typeof record.nodeKey === 'string' ? { nodeKey: record.nodeKey } : {}),
    ...(typeof record.nodeVersion === 'string' ? { nodeVersion: record.nodeVersion } : {}),
  };
}

export function resolveStageManifest(
  stageRoot: string,
  platform: string = process.platform,
  arch: string = process.arch,
): StageManifest {
  return readStageManifest(stageRoot) ?? fallbackManifest(stageRoot, platform, arch);
}
