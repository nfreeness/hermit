import { createHash, type Hash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  writeSync,
  type Dirent,
} from 'node:fs';
import path from 'node:path';
import type { RuntimeDescriptor } from './upgradePolicy.js';

/**
 * The server runtime ships inside the app bundle, but the running server must
 * not execute from a path the updater replaces. `ensureRuntime` copies the
 * staged runtime into the state directory before launch and returns the paths
 * to run from there.
 *
 * Layout:
 *   <home>/runtime/deps/<depsKey>/node_modules        shared by dependency set
 *   <home>/runtime/<buildKey>-<platform>-<arch>/      one build's code + web
 *     server/...                                      node_modules links to deps
 *     web/dist/...
 *
 * Build keys come from `.hermit-stage.json`, written by `stage-server.mjs`
 * (content of the staged code + web + dependency key). A missing manifest
 * falls back to hashing the small non-dependency tree and the dependency
 * directory metadata, so acceptance fixtures without a build manifest work.
 */
export const STAGE_MANIFEST_FILE = '.hermit-stage.json';
export const RUNTIME_MARKER_FILE = '.hermit-runtime.json';
export const DEPS_MARKER_FILE = '.hermit-deps.json';
export const RUNTIME_FORMAT = 1;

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
}

export interface RuntimeLayout {
  root: string;
  buildDir: string;
  serverDir: string;
  webDir: string;
  entry: string;
  buildKey: string;
  depsKey: string;
  /** Runtime's own `desktop@<appVersion>` (not necessarily the shell's). */
  buildId: string;
  builtAt?: string;
  platform: string;
  arch: string;
  /** Relative to home: `runtime/<name>`; absent for an explicit stage override. */
  runtimeDir?: string;
}

const KEY_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

function shortDigest(hash: Hash): string {
  return hash.digest('hex').slice(0, 24);
}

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
  if (record.buildId !== undefined && (typeof record.buildId !== 'string' || record.buildId.length === 0)) return null;
  if (record.platform !== undefined && (typeof record.platform !== 'string' || record.platform.length === 0))
    return null;
  if (record.arch !== undefined && (typeof record.arch !== 'string' || record.arch.length === 0)) return null;
  if (record.builtAt !== undefined && validTimestamp(record.builtAt) === undefined) return null;
  return {
    format: RUNTIME_FORMAT,
    buildKey: record.buildKey,
    depsKey: record.depsKey,
    ...(typeof record.buildId === 'string' ? { buildId: record.buildId } : {}),
    ...(typeof record.platform === 'string' ? { platform: record.platform } : {}),
    ...(typeof record.arch === 'string' ? { arch: record.arch } : {}),
    ...(typeof record.builtAt === 'string' ? { builtAt: record.builtAt } : {}),
  };
}

export function resolveStageManifest(
  stageRoot: string,
  platform: string = process.platform,
  arch: string = process.arch,
): StageManifest {
  return readStageManifest(stageRoot) ?? fallbackManifest(stageRoot, platform, arch);
}

interface CopyTreeOptions {
  exclude?: ReadonlySet<string>;
  platform?: string;
  /** Published location of the copied tree; links must target it, not the temp root. */
  finalRoot?: string;
}

function copyTree(sourceRoot: string, targetRoot: string, options: CopyTreeOptions = {}): void {
  const exclude = options.exclude ?? new Set<string>();
  const platform = options.platform ?? process.platform;
  const finalRoot = options.finalRoot ?? targetRoot;
  const symlinks: Array<{ source: string; target: string; relative: string }> = [];
  const visit = (relativeDir: string): void => {
    const sourceDir = relativeDir ? path.join(sourceRoot, relativeDir) : sourceRoot;
    const targetDir = relativeDir ? path.join(targetRoot, relativeDir) : targetRoot;
    mkdirSync(targetDir, { recursive: true });
    const entries = readdirSync(sourceDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const relative = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      if (exclude.has(relative)) continue;
      const source = path.join(sourceDir, entry.name);
      const target = path.join(targetDir, entry.name);
      const stats = lstatSync(source);
      if (stats.isSymbolicLink()) {
        symlinks.push({ source, target, relative });
      } else if (stats.isDirectory()) {
        visit(relative);
      } else if (stats.isFile()) {
        copyRegularFile(source, target, stats.mode);
      }
    }
  };
  visit('');
  // Create links only after the regular tree exists: Windows junctions cannot
  // target a directory that has not been copied yet. Targets are computed
  // against the published root because Windows links store absolute paths and
  // publishDirectory renames the temp root afterwards.
  for (const link of symlinks) {
    copySymlink(link.source, link.target, link.relative, sourceRoot, finalRoot, platform);
  }
}

function copyRegularFile(source: string, target: string, mode: number): void {
  // FICLONE asks APFS/Btrfs/etc. for a CoW clone and falls back to a normal copy
  // on filesystems without it; the staged runtime is immutable either way.
  try {
    copyFileSync(source, target, constants.COPYFILE_FICLONE);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOTSUP') throw error;
    copyFileSync(source, target);
  }
  try {
    chmodSync(target, mode & 0o777);
  } catch {
    /* Windows ignored bits are harmless */
  }
}

type PathApi = Pick<typeof path, 'resolve' | 'relative' | 'dirname' | 'isAbsolute' | 'sep'>;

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

/**
 * Maps a link target from the source tree into the copied tree. Links whose
 * resolved target stays inside the source tree must point at the copy, never
 * back at the source (Windows junctions store absolute targets in pnpm trees).
 */
export function mapSymlinkTarget(
  sourceLink: string,
  linkTarget: string,
  sourceRoot: string,
  targetRoot: string,
  pathApi: PathApi = path,
): { target: string; inside: boolean } {
  const normalizedSource = normalizeWin32Paths(pathApi, sourceLink);
  const normalizedTarget = normalizeWin32Paths(pathApi, linkTarget);
  const normalizedSourceRoot = normalizeWin32Paths(pathApi, sourceRoot);
  const normalizedTargetRoot = normalizeWin32Paths(pathApi, targetRoot);
  const resolved = pathApi.resolve(pathApi.dirname(normalizedSource), normalizedTarget);
  const relative = pathApi.relative(normalizedSourceRoot, resolved);
  const inside =
    relative === '' || (relative !== '..' && !relative.startsWith(`..${pathApi.sep}`) && !pathApi.isAbsolute(relative));
  return {
    target: inside ? pathApi.resolve(normalizedTargetRoot, relative) : resolved,
    inside,
  };
}

function copySymlink(
  source: string,
  target: string,
  relative: string,
  sourceRoot: string,
  finalRoot: string,
  platform: string,
): void {
  let linkTarget = '';
  try {
    linkTarget = readlinkSync(source);
  } catch {
    return;
  }
  // Map against the published tree, not the temp tree: Windows links store
  // absolute targets and the temp directory is renamed on publish.
  const mapped = mapSymlinkTarget(source, linkTarget, sourceRoot, finalRoot);
  if (platform !== 'win32') {
    const linkValue = mapped.inside
      ? path.relative(path.dirname(path.resolve(finalRoot, relative)), mapped.target)
      : mapped.target;
    symlinkSync(linkValue, target);
    return;
  }
  let directoryLink = false;
  try {
    directoryLink = statSync(source).isDirectory();
  } catch {
    directoryLink = false;
  }
  if (directoryLink) {
    // Junctions need an absolute target and work without elevation on Windows.
    symlinkSync(mapped.target, target, 'junction');
    return;
  }
  try {
    symlinkSync(mapped.target, target, 'file');
  } catch {
    // Creating file symlinks can require Developer Mode; dereference instead.
    const stats = statSync(source);
    copyRegularFile(source, target, stats.mode);
  }
}

function safeName(value: string): string {
  return value.replace(/[^A-Za-z0-9._@-]+/g, '_');
}

function writeMarker(file: string, value: unknown): void {
  writeFileSync(file, `${JSON.stringify(value)}\n`, { mode: 0o600 });
}

function isDirectoryReady(directory: string, marker: string, expected: (value: unknown) => boolean): boolean {
  try {
    const value = JSON.parse(readFileSync(path.join(directory, marker), 'utf8'));
    return expected(value);
  } catch {
    return false;
  }
}

function publishDirectory(tempDir: string, targetDir: string, ready: () => boolean): void {
  if (existsSync(targetDir)) {
    if (ready()) {
      rmSync(tempDir, { recursive: true, force: true });
      return;
    }
    // An interrupted earlier copy left an incomplete target; replace it.
    rmSync(targetDir, { recursive: true, force: true });
  }
  mkdirSync(path.dirname(targetDir), { recursive: true });
  try {
    renameSync(tempDir, targetDir);
  } catch (error) {
    // Another shell may have published and become ready between our check and
    // rename: re-read ready before treating the conflict as a failure.
    if (ready()) {
      rmSync(tempDir, { recursive: true, force: true });
      return;
    }
    throw error;
  }
}

const RUNTIME_LOCK_DIR = '.locks';
const RUNTIME_LOCK_WAIT_MS = 60_000;
const RUNTIME_LOCK_POLL_MS = 100;

interface DirectoryLockOwner {
  pid: number;
  startedAt: string;
  nonce: string;
}

function lockFilePath(runtimeRoot: string, key: string): string {
  return path.join(runtimeRoot, RUNTIME_LOCK_DIR, `${safeName(key)}.lock`);
}

function readLockOwner(file: string): DirectoryLockOwner | null {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  if (typeof record.pid !== 'number' || !Number.isInteger(record.pid) || record.pid <= 0) return null;
  if (typeof record.startedAt !== 'string' || Number.isNaN(Date.parse(record.startedAt))) return null;
  if (typeof record.nonce !== 'string' || record.nonce.length === 0) return null;
  return { pid: record.pid, startedAt: record.startedAt, nonce: record.nonce };
}

function lockProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function tryAcquireDirectoryLock(runtimeRoot: string, key: string): { file: string; nonce: string } | null {
  const file = lockFilePath(runtimeRoot, key);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const nonce = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  try {
    const fd = openSync(file, 'wx', 0o600);
    try {
      writeSync(fd, `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), nonce })}\n`);
    } finally {
      closeSync(fd);
    }
    return { file, nonce };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const owner = readLockOwner(file);
    if (!owner || !lockProcessAlive(owner.pid)) {
      try {
        unlinkSync(file);
      } catch {
        /* raced with another reclaimer */
      }
      try {
        const fd = openSync(file, 'wx', 0o600);
        try {
          writeSync(fd, `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), nonce })}\n`);
        } finally {
          closeSync(fd);
        }
        return { file, nonce };
      } catch {
        return null;
      }
    }
    return null;
  }
}

function releaseDirectoryLock(lock: { file: string; nonce: string }): void {
  const owner = readLockOwner(lock.file);
  if (owner && owner.nonce === lock.nonce) {
    try {
      unlinkSync(lock.file);
    } catch {
      /* already removed */
    }
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const sleepAsync = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function acquireDirectoryLockSync(
  runtimeRoot: string,
  key: string,
  options: { ready?: () => boolean } = {},
): { file: string; nonce: string } | null {
  const deadline = Date.now() + RUNTIME_LOCK_WAIT_MS;
  while (true) {
    const lock = tryAcquireDirectoryLock(runtimeRoot, key);
    if (lock) return lock;
    if (options.ready?.()) return null;
    if (Date.now() >= deadline) throw new Error(`runtime lock busy: ${key}`);
    sleepSync(RUNTIME_LOCK_POLL_MS);
  }
}

async function acquireDirectoryLockAsync(
  runtimeRoot: string,
  key: string,
  options: { ready?: () => boolean } = {},
): Promise<{ file: string; nonce: string } | null> {
  const deadline = Date.now() + RUNTIME_LOCK_WAIT_MS;
  while (true) {
    const lock = tryAcquireDirectoryLock(runtimeRoot, key);
    if (lock) return lock;
    if (options.ready?.()) return null;
    if (Date.now() >= deadline) throw new Error(`runtime lock busy: ${key}`);
    await sleepAsync(RUNTIME_LOCK_POLL_MS);
  }
}

function tempSibling(targetDir: string): string {
  return path.join(
    path.dirname(targetDir),
    `.tmp-${path.basename(targetDir)}-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
  );
}

function depsReadyFn(depsDir: string, depsKey: string): () => boolean {
  return (): boolean =>
    isDirectoryReady(
      depsDir,
      DEPS_MARKER_FILE,
      (value) =>
        Boolean(value) &&
        typeof value === 'object' &&
        (value as Record<string, unknown>).format === RUNTIME_FORMAT &&
        (value as Record<string, unknown>).depsKey === depsKey &&
        existsSync(path.join(depsDir, 'node_modules')),
    );
}

function copyDeps(stageRoot: string, depsDir: string, depsKey: string, platform: string): void {
  const ready = depsReadyFn(depsDir, depsKey);
  const tempDir = tempSibling(depsDir);
  try {
    rmSync(tempDir, { recursive: true, force: true });
    mkdirSync(tempDir, { recursive: true });
    copyTree(path.join(stageRoot, 'server', 'node_modules'), path.join(tempDir, 'node_modules'), {
      platform,
      finalRoot: path.join(depsDir, 'node_modules'),
    });
    writeMarker(path.join(tempDir, DEPS_MARKER_FILE), { format: RUNTIME_FORMAT, depsKey });
    publishDirectory(tempDir, depsDir, ready);
  } catch (error) {
    rmSync(tempDir, { recursive: true, force: true });
    throw error;
  }
}

function ensureDeps(runtimeRoot: string, stageRoot: string, depsKey: string, platform: string): string {
  const depsDir = path.join(runtimeRoot, 'deps', depsKey);
  const ready = depsReadyFn(depsDir, depsKey);
  if (ready()) return depsDir;
  const lock = acquireDirectoryLockSync(runtimeRoot, `deps-${depsKey}`, { ready });
  if (!lock) return depsDir;
  try {
    if (!ready()) copyDeps(stageRoot, depsDir, depsKey, platform);
  } finally {
    releaseDirectoryLock(lock);
  }
  return depsDir;
}

async function ensureDepsAsync(
  runtimeRoot: string,
  stageRoot: string,
  depsKey: string,
  platform: string,
): Promise<string> {
  const depsDir = path.join(runtimeRoot, 'deps', depsKey);
  const ready = depsReadyFn(depsDir, depsKey);
  if (ready()) return depsDir;
  const lock = await acquireDirectoryLockAsync(runtimeRoot, `deps-${depsKey}`, { ready });
  if (!lock) return depsDir;
  try {
    if (!ready()) copyDeps(stageRoot, depsDir, depsKey, platform);
  } finally {
    releaseDirectoryLock(lock);
  }
  return depsDir;
}

/**
 * Links the build's node_modules to the shared deps copy. Links are created in
 * the temp build directory but must target the published build directory so
 * the link survives `publishDirectory`'s rename.
 */
export function linkNodeModules(
  tempBuildDir: string,
  finalBuildDir: string,
  depsDir: string,
  options: { platform?: string; createLink?: typeof symlinkSync } = {},
): void {
  const platform = options.platform ?? process.platform;
  const createLink = options.createLink ?? symlinkSync;
  const buildModules = path.join(tempBuildDir, 'server', 'node_modules');
  const finalBuildModules = path.join(finalBuildDir, 'server', 'node_modules');
  const depsModules = path.join(depsDir, 'node_modules');
  rmSync(buildModules, { recursive: true, force: true });
  try {
    if (platform === 'win32') {
      createLink(depsModules, buildModules, 'junction');
    } else {
      const relative = path.relative(path.dirname(finalBuildModules), depsModules);
      createLink(relative, buildModules, 'dir');
    }
  } catch {
    // Symlinks unavailable: fall back to a self-contained copy of the deps.
    copyTree(depsModules, buildModules, {
      platform,
      finalRoot: finalBuildModules,
    });
  }
}

export interface EnsureRuntimeOptions {
  stageRoot: string;
  home: string;
  buildId: string;
  platform?: string;
  arch?: string;
}

interface PreparedBuild {
  platform: string;
  arch: string;
  stageRoot: string;
  runtimeRoot: string;
  depsDir: string;
  name: string;
  buildDir: string;
  manifest: StageManifest;
  buildId: string;
}

function buildReadyFn(buildDir: string, manifest: StageManifest): () => boolean {
  return (): boolean => {
    const marker = readRuntimeMarker(buildDir);
    return (
      marker !== null &&
      marker.buildKey === manifest.buildKey &&
      marker.depsKey === manifest.depsKey &&
      existsSync(path.join(buildDir, 'server', 'src', 'index.ts')) &&
      existsSync(path.join(buildDir, 'server', 'node_modules')) &&
      existsSync(path.join(buildDir, 'web', 'dist', 'index.html'))
    );
  };
}

function copyBuild(prepared: PreparedBuild): void {
  const { stageRoot, depsDir, buildDir, manifest, buildId, platform, arch } = prepared;
  const ready = buildReadyFn(buildDir, manifest);
  const tempDir = tempSibling(buildDir);
  try {
    rmSync(tempDir, { recursive: true, force: true });
    mkdirSync(tempDir, { recursive: true });
    copyTree(stageRoot, tempDir, {
      exclude: new Set(['server/node_modules', STAGE_MANIFEST_FILE]),
      platform,
      finalRoot: buildDir,
    });
    // The dependency tree is shared per dependency key, so a fast rebuild
    // with the same lockfile only copies the small code and web tree.
    linkNodeModules(tempDir, buildDir, depsDir, { platform });
    writeMarker(path.join(tempDir, RUNTIME_MARKER_FILE), {
      format: RUNTIME_FORMAT,
      buildKey: manifest.buildKey,
      depsKey: manifest.depsKey,
      buildId,
      platform,
      arch,
      ...(manifest.builtAt ? { builtAt: manifest.builtAt } : {}),
    });
    publishDirectory(tempDir, buildDir, ready);
  } catch (error) {
    rmSync(tempDir, { recursive: true, force: true });
    throw error;
  }
}

function layoutFromPrepared(prepared: PreparedBuild): RuntimeLayout {
  const { runtimeRoot, buildDir, manifest, buildId, platform, arch, name } = prepared;
  const marker = readRuntimeMarker(buildDir);
  return {
    root: runtimeRoot,
    buildDir,
    serverDir: path.join(buildDir, 'server'),
    webDir: path.join(buildDir, 'web', 'dist'),
    entry: path.join(buildDir, 'server', 'src', 'index.ts'),
    buildKey: manifest.buildKey,
    depsKey: manifest.depsKey,
    buildId: marker?.buildId ?? buildId,
    ...(marker?.builtAt ? { builtAt: marker.builtAt } : {}),
    platform,
    arch,
    runtimeDir: `runtime/${name}`,
  };
}

function prepareContext(
  options: EnsureRuntimeOptions,
  platform: string,
  arch: string,
  manifest: StageManifest,
  depsDir: string,
): PreparedBuild {
  const runtimeRoot = path.join(options.home, 'runtime');
  const name = `${safeName(options.buildId)}-${platform}-${arch}-${manifest.buildKey}`;
  return {
    platform,
    arch,
    stageRoot: options.stageRoot,
    runtimeRoot,
    depsDir,
    name,
    buildDir: path.join(runtimeRoot, name),
    manifest,
    buildId: options.buildId,
  };
}

function validateStage(options: EnsureRuntimeOptions): void {
  const sourceEntry = path.join(options.stageRoot, 'server', 'src', 'index.ts');
  if (!existsSync(sourceEntry)) {
    throw new Error(`stage server entry missing: ${sourceEntry}`);
  }
}

export function ensureRuntime(options: EnsureRuntimeOptions): RuntimeLayout {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  validateStage(options);
  const manifest = resolveStageManifest(options.stageRoot, platform, arch);
  const runtimeRoot = path.join(options.home, 'runtime');
  const depsDir = ensureDeps(runtimeRoot, options.stageRoot, manifest.depsKey, platform);
  const prepared = prepareContext(options, platform, arch, manifest, depsDir);
  const ready = buildReadyFn(prepared.buildDir, manifest);
  while (!ready()) {
    const lock = acquireDirectoryLockSync(runtimeRoot, `build-${prepared.name}`, { ready });
    if (!lock) break;
    try {
      if (!ready()) copyBuild(prepared);
    } finally {
      releaseDirectoryLock(lock);
    }
  }
  return layoutFromPrepared(prepared);
}

/**
 * Async variant used by the shell so waiting on another shell's copy never
 * blocks the main process. Both share the same on-disk lock and publish rules.
 */
export async function ensureRuntimeAsync(options: EnsureRuntimeOptions): Promise<RuntimeLayout> {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  validateStage(options);
  const manifest = resolveStageManifest(options.stageRoot, platform, arch);
  const runtimeRoot = path.join(options.home, 'runtime');
  const depsDir = await ensureDepsAsync(runtimeRoot, options.stageRoot, manifest.depsKey, platform);
  const prepared = prepareContext(options, platform, arch, manifest, depsDir);
  const ready = buildReadyFn(prepared.buildDir, manifest);
  while (!ready()) {
    const lock = await acquireDirectoryLockAsync(runtimeRoot, `build-${prepared.name}`, { ready });
    if (!lock) break;
    try {
      if (!ready()) copyBuild(prepared);
    } finally {
      releaseDirectoryLock(lock);
    }
  }
  return layoutFromPrepared(prepared);
}

/** An explicit stage override (dev/acceptance) runs in place, as before. */
export function directStageLayout(stageServerDir: string, buildId: string): RuntimeLayout {
  const buildDir = path.dirname(stageServerDir);
  const marker = readRuntimeMarker(buildDir);
  return {
    root: buildDir,
    buildDir,
    serverDir: stageServerDir,
    webDir: path.join(buildDir, 'web', 'dist'),
    entry: path.join(stageServerDir, 'src', 'index.ts'),
    buildKey: buildId,
    depsKey: '',
    buildId: marker?.buildId ?? buildId,
    ...(marker?.builtAt ? { builtAt: marker.builtAt } : {}),
    platform: process.platform,
    arch: process.arch,
  };
}

const RUNTIME_DIR_PATTERN = /^runtime\/([A-Za-z0-9._@-]+)$/;

/** Single-segment runtime directory relative to home; `..` / absolute rejected. */
export function parseRuntimeDir(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  if (value.includes('\\') || value.includes('\0')) return null;
  const match = RUNTIME_DIR_PATTERN.exec(value);
  if (!match?.[1] || match[1] === '.' || match[1] === '..') return null;
  return match[1];
}

export function isValidRuntimeDir(value: unknown): value is string {
  return parseRuntimeDir(value) !== null;
}

/** Relative `runtime/<name>` when `buildDir` is a direct child of `<home>/runtime`. */
export function runtimeDirForBuildDir(home: string, buildDir: string): string | null {
  const relative = path.relative(path.resolve(home), path.resolve(buildDir));
  if (!relative || path.isAbsolute(relative)) return null;
  const normalized = relative.split(path.sep).join('/');
  return isValidRuntimeDir(normalized) ? normalized : null;
}

/**
 * Restore a runtime layout from a relative runtime directory and its marker.
 * The old runtime directory is only read, never modified.
 */
export function layoutFromRuntimeDir(
  home: string,
  runtimeDir: string,
  options: { platform?: string; arch?: string } = {},
): RuntimeLayout | null {
  const name = parseRuntimeDir(runtimeDir);
  if (!name) return null;
  const runtimeRoot = path.join(home, 'runtime');
  const buildDir = path.join(runtimeRoot, name);
  const marker = readRuntimeMarker(buildDir);
  if (!marker) return null;
  if (
    !existsSync(path.join(buildDir, 'server', 'src', 'index.ts')) ||
    !existsSync(path.join(buildDir, 'server', 'node_modules')) ||
    !existsSync(path.join(buildDir, 'web', 'dist', 'index.html'))
  ) {
    return null;
  }
  return {
    root: runtimeRoot,
    buildDir,
    serverDir: path.join(buildDir, 'server'),
    webDir: path.join(buildDir, 'web', 'dist'),
    entry: path.join(buildDir, 'server', 'src', 'index.ts'),
    buildKey: marker.buildKey,
    depsKey: marker.depsKey,
    buildId: marker.buildId ?? '',
    ...(marker.builtAt ? { builtAt: marker.builtAt } : {}),
    platform: marker.platform ?? options.platform ?? process.platform,
    arch: marker.arch ?? options.arch ?? process.arch,
    runtimeDir,
  };
}

/** Structural completeness check for a runtime layout (marker + entry + deps + web). */
export function layoutIsComplete(layout: RuntimeLayout): boolean {
  const marker = readRuntimeMarker(layout.buildDir);
  return (
    marker !== null &&
    marker.buildKey === layout.buildKey &&
    marker.depsKey === layout.depsKey &&
    existsSync(layout.entry) &&
    existsSync(path.join(layout.serverDir, 'node_modules')) &&
    existsSync(path.join(layout.webDir, 'index.html'))
  );
}

export function descriptorFromLayout(layout: RuntimeLayout, home?: string): RuntimeDescriptor {
  const runtimeDir =
    layout.runtimeDir ?? (home ? (runtimeDirForBuildDir(home, layout.buildDir) ?? undefined) : undefined);
  const appVersion =
    layout.buildId.startsWith('desktop@') && layout.buildId.length > 'desktop@'.length
      ? layout.buildId.slice('desktop@'.length)
      : undefined;
  return {
    buildKey: layout.buildKey,
    ...(layout.depsKey ? { depsKey: layout.depsKey } : {}),
    ...(layout.buildId ? { buildId: layout.buildId } : {}),
    ...(appVersion ? { appVersion } : {}),
    builtAt: layout.builtAt ?? null,
    platform: layout.platform,
    arch: layout.arch,
    ...(runtimeDir ? { runtimeDir } : {}),
  };
}

/** Resolve a descriptor's relative runtimeDir to a complete layout, or null. */
export function layoutFromDescriptor(
  home: string,
  descriptor: RuntimeDescriptor,
  options: { platform?: string; arch?: string } = {},
): RuntimeLayout | null {
  if (!descriptor.runtimeDir) return null;
  const layout = layoutFromRuntimeDir(home, descriptor.runtimeDir, options);
  if (!layout) return null;
  if (descriptor.buildKey && layout.buildKey !== descriptor.buildKey) return null;
  if (descriptor.depsKey && layout.depsKey !== descriptor.depsKey) return null;
  if (descriptor.buildId && layout.buildId && layout.buildId !== descriptor.buildId) return null;
  return layout;
}

/**
 * Derive a runtime descriptor from a server process command line. Only paths
 * under `<home>/runtime/<name>/server/src/index.ts` are accepted; dev / direct
 * stage runs have no runtime identity and return null.
 */
export function serverDescriptorFromProcess(home: string, command: string): RuntimeDescriptor | null {
  const resolvedHome = path.resolve(home);
  const prefix = `${resolvedHome}${path.sep}runtime${path.sep}`;
  const entries: string[] = [];
  const prefixIndex = command.indexOf(prefix);
  if (prefixIndex >= 0) {
    const rest = command.slice(prefixIndex);
    const match = /^(\S+?\/server\/src\/index\.ts)(?=\s|$)/.exec(rest);
    if (match?.[1]) entries.push(path.join(resolvedHome, match[1]));
  }
  const tokens = command.match(/"[^"]+"|'[^']+'|\S+/g) ?? [];
  for (const raw of tokens) {
    const token = raw.replace(/^["']|["']$/g, '');
    if (!token.endsWith('/server/src/index.ts') && !token.endsWith('\\server\\src\\index.ts')) continue;
    const candidate = path.resolve(token);
    if (!entries.includes(candidate)) entries.push(candidate);
  }
  for (const entry of entries) {
    const relative = path.relative(resolvedHome, entry);
    const parts = relative.split(path.sep);
    if (parts.length !== 5) continue;
    if (parts[0] !== 'runtime' || parts[2] !== 'server' || parts[3] !== 'src' || parts[4] !== 'index.ts') continue;
    const runtimeDir = `runtime/${parts[1]}`;
    const layout = layoutFromRuntimeDir(resolvedHome, runtimeDir);
    if (layout && path.resolve(layout.entry) === path.resolve(entry)) return descriptorFromLayout(layout, resolvedHome);
  }
  return null;
}
