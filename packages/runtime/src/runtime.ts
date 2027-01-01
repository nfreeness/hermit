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
  realpathSync,
  rmdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';
import { binaryMatchesFormat } from './binaryFormat.js';
import type { RuntimeDescriptor } from './upgradePolicy.js';
import {
  DEPS_MARKER_FILE,
  KEY_PATTERN,
  NODE_MARKER_FILE,
  RELEASE_MARKER_FILE,
  RUNTIME_ARCHIVE_ROOT_FILES,
  RUNTIME_FORMAT,
  RUNTIME_MARKER_FILE,
  STAGE_MANIFEST_FILE,
  apiDirName,
  createReleaseManifest,
  isLegacyRuntimeMarker,
  nodeBinaryPath,
  nodeKeyFor,
  parseRoleMarker,
  readNodeMarker,
  readReleaseManifest,
  readRuntimeMarker,
  readStageManifest,
  releaseDirName,
  releaseManifestsEqual,
  resolveStageManifest,
  runnerDirName,
  webDirName,
  type ApiRuntimeMarker,
  type LegacyRuntimeMarker,
  type NodeRuntimeMarker,
  type ReleaseManifest,
  type RoleBuildKeys,
  type RoleDirName,
  type RoleLayout,
  type RoleRuntimeMarker,
  type RunnerRuntimeMarker,
  type RuntimeLauncher,
  type StageManifest,
  type WebRuntimeMarker,
} from './manifest.js';

export {
  DEPS_MARKER_FILE,
  NODE_MARKER_FILE,
  RELEASE_MARKER_FILE,
  RUNTIME_ARCHIVE_ROOT_FILES,
  RUNTIME_FORMAT,
  RUNTIME_MARKER_FILE,
  STAGE_MANIFEST_FILE,
  apiDirName,
  createReleaseManifest,
  isLegacyRuntimeMarker,
  isRoleRuntimeMarker,
  nodeBinaryPath,
  nodeKeyFor,
  parseReleaseManifest,
  parseRoleMarker,
  parseRuntimeMarker,
  readNodeMarker,
  readReleaseManifest,
  readRuntimeMarker,
  readStageManifest,
  releaseDirName,
  releaseManifestsEqual,
  resolveStageManifest,
  runnerDirName,
  webDirName,
} from './manifest.js';
export type {
  ApiRuntimeMarker,
  LegacyRuntimeMarker,
  NodeRuntimeMarker,
  ReleaseManifest,
  RoleBuildKeys,
  RoleDirName,
  RoleLayout,
  RoleRuntimeMarker,
  RunnerRuntimeMarker,
  RuntimeLauncher,
  RuntimeMarker,
  StageManifest,
  WebRuntimeMarker,
} from './manifest.js';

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
  /** Launch strategy; legacy markers without a launcher mean Electron. */
  launcher: RuntimeLauncher;
  /** Absolute path to the bundled Node binary for node layouts. */
  nodeBinary?: string;
  nodeKey?: string;
  nodeVersion?: string;
  /** Relative to home: `runtime/<name>`; absent for an explicit stage override. */
  runtimeDir?: string;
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

/** Marker reader for legacy whole-tree layouts (role markers read as null). */
function readLegacyMarker(buildDir: string): LegacyRuntimeMarker | null {
  const marker = readRuntimeMarker(buildDir);
  return marker && isLegacyRuntimeMarker(marker) ? marker : null;
}

function safeName(value: string): string {
  return value.replace(/[^A-Za-z0-9._@-]+/g, '_');
}

/** Deterministic runtime directory name for a portable build. */
export function runtimeDirName(buildId: string, platform: string, arch: string, buildKey: string): string {
  return releaseDirName(buildId, platform, arch, buildKey);
}

function writeMarker(file: string, value: unknown): void {
  writeFileSync(file, `${JSON.stringify(value)}\n`, { mode: 0o600 });
}

function runtimeError(code: string, message: string): Error {
  const error = new Error(message);
  (error as Error & { code?: string }).code = code;
  return error;
}

function nodeDirectoryForBinary(binary: string, platform: string): string {
  return platform === 'win32' ? path.dirname(binary) : path.dirname(path.dirname(binary));
}

/** Validate `<nodeDir>` against its marker, binary and target platform/arch. */
function validateNodeDirectory(
  nodeDir: string,
  expected: { nodeKey: string; nodeVersion: string; platform: string; arch: string },
  options: { requireExecutable?: boolean; requireFormat?: boolean } = {},
): NodeRuntimeMarker | null {
  const marker = readNodeMarker(nodeDir);
  if (!marker) return null;
  if (marker.nodeKey !== expected.nodeKey) return null;
  if (marker.nodeVersion !== expected.nodeVersion) return null;
  if (marker.platform !== expected.platform || marker.arch !== expected.arch) return null;
  if (marker.nodeKey !== nodeKeyFor(marker.nodeVersion, marker.platform, marker.arch)) return null;
  const binary = path.join(nodeDir, nodeBinaryPath(expected.platform));
  if (!existsSync(binary)) return null;
  if (options.requireExecutable !== false && expected.platform !== 'win32') {
    try {
      if ((statSync(binary).mode & 0o111) === 0) return null;
    } catch {
      return null;
    }
  }
  if (options.requireFormat !== false && !binaryMatchesFormat(binary, expected.platform, expected.arch)) {
    return null;
  }
  return marker;
}

function nodeDirectoryForLayout(layout: RuntimeLayout): string | null {
  if (layout.runtimeDir && layout.nodeKey) return path.join(layout.root, 'node', layout.nodeKey);
  if (layout.nodeBinary) return nodeDirectoryForBinary(layout.nodeBinary, layout.platform);
  return null;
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

/**
 * Async lock acquisition runs its synchronous copy work before yielding:
 * never hold the on-disk lock across an `await`, otherwise a synchronous
 * `ensureRuntime` call in the same process would block the event loop while
 * waiting for a lock held by an async continuation.
 * Returns false when the same-process wait ended because `ready()` became true.
 */
async function withDirectoryLockAsync(
  runtimeRoot: string,
  key: string,
  ready: () => boolean,
  work: () => void,
): Promise<boolean> {
  const deadline = Date.now() + RUNTIME_LOCK_WAIT_MS;
  while (true) {
    const lock = tryAcquireDirectoryLock(runtimeRoot, key);
    if (lock) {
      try {
        if (!ready()) work();
      } finally {
        releaseDirectoryLock(lock);
      }
      return true;
    }
    if (ready()) return false;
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
  await withDirectoryLockAsync(runtimeRoot, `deps-${depsKey}`, ready, () => {
    copyDeps(stageRoot, depsDir, depsKey, platform);
  });
  return depsDir;
}

function nodeReadyFn(
  nodeDir: string,
  nodeKey: string,
  nodeVersion: string,
  platform: string,
  arch: string,
): () => boolean {
  return () => validateNodeDirectory(nodeDir, { nodeKey, nodeVersion, platform, arch }) !== null;
}

interface StageNode {
  dir: string;
  marker: NodeRuntimeMarker;
}

function readStageNode(stageRoot: string, platform: string, arch: string): StageNode | null {
  const dir = path.join(stageRoot, 'node');
  if (!existsSync(dir)) return null;
  const marker = readNodeMarker(dir);
  if (!marker) {
    throw runtimeError('runtime_node_incompatible', `stage node marker invalid: ${NODE_MARKER_FILE}`);
  }
  if (marker.platform !== platform || marker.arch !== arch) {
    throw runtimeError(
      'runtime_node_incompatible',
      `stage node target mismatch: expected ${platform}-${arch}, got ${marker.platform}-${marker.arch}`,
    );
  }
  if (marker.nodeKey !== nodeKeyFor(marker.nodeVersion, marker.platform, marker.arch)) {
    throw runtimeError('runtime_node_incompatible', `stage nodeKey mismatch: ${marker.nodeKey}`);
  }
  const binary = path.join(dir, nodeBinaryPath(platform));
  if (!existsSync(binary)) {
    throw runtimeError('runtime_node_missing', `stage node binary missing: ${nodeBinaryPath(platform)}`);
  }
  if (platform !== 'win32' && (statSync(binary).mode & 0o111) === 0) {
    throw runtimeError('runtime_node_incompatible', 'stage node binary is not executable');
  }
  if (!binaryMatchesFormat(binary, platform, arch)) {
    throw runtimeError('runtime_node_incompatible', `stage node binary format mismatch: ${platform}-${arch}`);
  }
  return { dir, marker };
}

function copyNodeRuntime(
  stageDir: string,
  nodeDir: string,
  nodeKey: string,
  nodeVersion: string,
  platform: string,
  arch: string,
): void {
  const ready = nodeReadyFn(nodeDir, nodeKey, nodeVersion, platform, arch);
  const tempDir = tempSibling(nodeDir);
  try {
    rmSync(tempDir, { recursive: true, force: true });
    mkdirSync(tempDir, { recursive: true });
    copyTree(stageDir, tempDir, { platform, finalRoot: nodeDir });
    if (!readyAfterRename(tempDir, platform, arch, nodeKey, nodeVersion)) {
      throw runtimeError('runtime_node_incompatible', `copied node runtime invalid: ${nodeKey}`);
    }
    publishDirectory(tempDir, nodeDir, ready);
  } catch (error) {
    rmSync(tempDir, { recursive: true, force: true });
    throw error;
  }
}

function readyAfterRename(
  tempDir: string,
  platform: string,
  arch: string,
  nodeKey: string,
  nodeVersion: string,
): boolean {
  // Copy the marker's links are directory-relative for the final root; the
  // node tree has plain files only, so validating at the temp path is enough.
  return validateNodeDirectory(tempDir, { nodeKey, nodeVersion, platform, arch }) !== null;
}

function ensureNode(
  runtimeRoot: string,
  stageRoot: string,
  expected: { nodeKey: string; nodeVersion: string; platform: string; arch: string },
): string {
  const nodeDir = path.join(runtimeRoot, 'node', expected.nodeKey);
  if (existsSync(nodeDir)) {
    if (nodeReadyFn(nodeDir, expected.nodeKey, expected.nodeVersion, expected.platform, expected.arch)()) {
      return nodeDir;
    }
    throw runtimeError('runtime_node_incompatible', `existing node runtime invalid: ${expected.nodeKey}`);
  }
  const ready = nodeReadyFn(nodeDir, expected.nodeKey, expected.nodeVersion, expected.platform, expected.arch);
  const lock = acquireDirectoryLockSync(runtimeRoot, `node-${expected.nodeKey}`, { ready });
  if (!lock) return nodeDir;
  try {
    if (!ready()) {
      if (existsSync(nodeDir)) {
        throw runtimeError('runtime_node_incompatible', `existing node runtime invalid: ${expected.nodeKey}`);
      }
      const stageNode = readStageNode(stageRoot, expected.platform, expected.arch);
      if (!stageNode || stageNode.marker.nodeKey !== expected.nodeKey) {
        throw runtimeError('runtime_node_missing', `stage node missing: ${expected.nodeKey}`);
      }
      copyNodeRuntime(stageNode.dir, nodeDir, expected.nodeKey, expected.nodeVersion, expected.platform, expected.arch);
    }
  } finally {
    releaseDirectoryLock(lock);
  }
  return nodeDir;
}

async function ensureNodeAsync(
  runtimeRoot: string,
  stageRoot: string,
  expected: { nodeKey: string; nodeVersion: string; platform: string; arch: string },
): Promise<string> {
  const nodeDir = path.join(runtimeRoot, 'node', expected.nodeKey);
  if (existsSync(nodeDir)) {
    if (nodeReadyFn(nodeDir, expected.nodeKey, expected.nodeVersion, expected.platform, expected.arch)()) {
      return nodeDir;
    }
    throw runtimeError('runtime_node_incompatible', `existing node runtime invalid: ${expected.nodeKey}`);
  }
  const ready = nodeReadyFn(nodeDir, expected.nodeKey, expected.nodeVersion, expected.platform, expected.arch);
  await withDirectoryLockAsync(runtimeRoot, `node-${expected.nodeKey}`, ready, () => {
    if (existsSync(nodeDir)) {
      throw runtimeError('runtime_node_incompatible', `existing node runtime invalid: ${expected.nodeKey}`);
    }
    const stageNode = readStageNode(stageRoot, expected.platform, expected.arch);
    if (!stageNode || stageNode.marker.nodeKey !== expected.nodeKey) {
      throw runtimeError('runtime_node_missing', `stage node missing: ${expected.nodeKey}`);
    }
    copyNodeRuntime(stageNode.dir, nodeDir, expected.nodeKey, expected.nodeVersion, expected.platform, expected.arch);
  });
  return nodeDir;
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
  /** Optional structured/log sink for stable link updates. */
  log?: (msg: string, data?: Record<string, string | number | boolean | null | undefined>) => void;
  /** Set false to prepare a build without switching stable links (CLI upgrade). */
  alignLinks?: boolean;
  /** F4a: also publish role directories, roles namespace and `.hermit-release.json`. */
  roleLayout?: boolean;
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
  launcher: RuntimeLauncher;
  nodeDir?: string;
  roleSetup?: RoleSetup;
}

interface RoleSetup {
  home: string;
  runtimeRoot: string;
  stageRoot: string;
  release: ReleaseManifest;
  keys: RoleBuildKeys;
  buildId: string;
  appVersion: string;
  builtAt: string;
  platform: string;
  arch: string;
  depsKey: string;
  nodeKey: string;
  nodeVersion: string;
  runnerPresent: boolean;
  roles: RoleDirName[];
  roleDepsDir: string;
  roleNodeDir: string;
}

function prepareRoleSetup(
  options: EnsureRuntimeOptions,
  platform: string,
  arch: string,
  manifest: StageManifest,
): RoleSetup | null {
  if (options.roleLayout !== true) return null;
  if (
    !manifest.roleKeys ||
    !manifest.version ||
    !manifest.builtAt ||
    manifest.launcher !== 'node' ||
    !manifest.nodeKey ||
    !manifest.nodeVersion
  ) {
    throw runtimeError(
      'runtime_role_manifest_invalid',
      'role layout requires a node stage manifest with roleKeys, version and builtAt',
    );
  }
  if (!existsSync(path.join(options.stageRoot, 'server', 'src', 'roles', 'api-main.ts'))) {
    throw runtimeError('runtime_incomplete', 'role layout stage missing server/src/roles/api-main.ts');
  }
  if (!existsSync(path.join(options.stageRoot, 'web', 'dist', 'index.html'))) {
    throw runtimeError('runtime_incomplete', 'role layout stage missing web/dist/index.html');
  }
  const buildId = effectiveBuildId(options.buildId, manifest);
  const runnerPresent = existsSync(path.join(options.stageRoot, 'server', 'src', 'roles', 'runner-main.ts'));
  const release = createReleaseManifest({
    buildId,
    appVersion: manifest.version,
    builtAt: manifest.builtAt,
    platform,
    arch,
    roleKeys: manifest.roleKeys,
    depsKey: manifest.depsKey,
    nodeKey: manifest.nodeKey,
    runnerPresent,
  });
  if (!release) {
    throw runtimeError('runtime_role_manifest_invalid', 'role layout release manifest failed validation');
  }
  const runtimeRoot = path.join(options.home, 'runtime');
  return {
    home: options.home,
    runtimeRoot,
    stageRoot: options.stageRoot,
    release,
    keys: manifest.roleKeys,
    buildId,
    appVersion: manifest.version,
    builtAt: manifest.builtAt,
    platform,
    arch,
    depsKey: manifest.depsKey,
    nodeKey: manifest.nodeKey,
    nodeVersion: manifest.nodeVersion,
    runnerPresent,
    roles: runnerPresent ? ['api', 'web', 'runner'] : ['api', 'web'],
    roleDepsDir: path.join(runtimeRoot, 'roles', 'deps', manifest.depsKey),
    roleNodeDir: path.join(runtimeRoot, 'roles', 'node', manifest.nodeKey),
  };
}

function roleLayoutForSetup(setup: RoleSetup, role: RoleDirName): RoleLayout {
  const keys = setup.keys;
  if (role === 'api') {
    return {
      role,
      runtimeDir: `api/${apiDirName(setup.buildId, setup.platform, setup.arch, keys.apiBuildKey, keys.releaseBuildKey)}`,
      buildKey: keys.apiBuildKey,
      releaseBuildKey: keys.releaseBuildKey,
      buildId: setup.buildId,
      appVersion: setup.appVersion,
      builtAt: setup.builtAt,
      depsKey: setup.depsKey,
      nodeKey: setup.nodeKey,
      platform: setup.platform,
      arch: setup.arch,
    };
  }
  if (role === 'web') {
    return {
      role,
      runtimeDir: `web/${webDirName(keys.webBuildKey)}`,
      buildKey: keys.webBuildKey,
      releaseBuildKey: keys.releaseBuildKey,
      buildId: setup.buildId,
      appVersion: setup.appVersion,
      builtAt: setup.builtAt,
      platform: setup.platform,
      arch: setup.arch,
    };
  }
  return {
    role,
    runtimeDir: `runner/${runnerDirName(setup.buildId, setup.platform, setup.arch, keys.runnerBuildKey)}`,
    buildKey: keys.runnerBuildKey,
    releaseBuildKey: keys.releaseBuildKey,
    buildId: setup.buildId,
    appVersion: setup.appVersion,
    builtAt: setup.builtAt,
    depsKey: setup.depsKey,
    nodeKey: setup.nodeKey,
    platform: setup.platform,
    arch: setup.arch,
  };
}

/**
 * Compare two role layouts by the fields that define the role directory's
 * identity. API dirs are release-specific; Web dirs are content-addressed by
 * webBuildKey and Runner dirs are shared by buildId/platform/arch/runnerBuildKey,
 * so later releases binding them may carry different release provenance.
 */
function sameRoleDescriptor(a: RoleLayout, b: RoleLayout): boolean {
  if (a.role !== b.role || a.runtimeDir !== b.runtimeDir || a.buildKey !== b.buildKey) return false;
  if (a.role === 'web') return true;
  if (a.depsKey !== b.depsKey || a.nodeKey !== b.nodeKey) return false;
  if (a.role === 'api') {
    return (
      a.releaseBuildKey === b.releaseBuildKey &&
      a.buildId === b.buildId &&
      a.appVersion === b.appVersion &&
      a.builtAt === b.builtAt &&
      a.platform === b.platform &&
      a.arch === b.arch
    );
  }
  return a.buildId === b.buildId && a.platform === b.platform && a.arch === b.arch;
}

function roleReadyFn(setup: RoleSetup, role: RoleDirName): () => boolean {
  const expected = roleDescriptorFromLayout(roleLayoutForSetup(setup, role));
  return (): boolean => {
    const layout = roleLayoutFromDir(setup.home, expected.runtimeDir, {
      platform: setup.platform,
      arch: setup.arch,
    });
    if (!layout) return false;
    if (!sameRoleDescriptor(roleDescriptorFromLayout(layout), expected)) return false;
    return roleLayoutIsComplete(layout);
  };
}

function roleMarkerFor(setup: RoleSetup, role: RoleDirName): RoleRuntimeMarker {
  const common = {
    format: RUNTIME_FORMAT as 1,
    buildId: setup.buildId,
    appVersion: setup.appVersion,
    builtAt: setup.builtAt,
    releaseBuildKey: setup.keys.releaseBuildKey,
    platform: setup.platform,
    arch: setup.arch,
  };
  if (role === 'api') {
    return {
      ...common,
      role: 'api',
      apiBuildKey: setup.keys.apiBuildKey,
      depsKey: setup.depsKey,
      nodeKey: setup.nodeKey,
      nodeVersion: setup.nodeVersion,
    } satisfies ApiRuntimeMarker;
  }
  if (role === 'web') {
    return {
      ...common,
      role: 'web',
      webBuildKey: setup.keys.webBuildKey,
    } satisfies WebRuntimeMarker;
  }
  return {
    ...common,
    role: 'runner',
    runnerBuildKey: setup.keys.runnerBuildKey,
    depsKey: setup.depsKey,
    nodeKey: setup.nodeKey,
    nodeVersion: setup.nodeVersion,
  } satisfies RunnerRuntimeMarker;
}

function publishImmutableDirectory(tempDir: string, targetDir: string, ready: () => boolean): void {
  if (existsSync(targetDir)) {
    if (ready()) {
      rmSync(tempDir, { recursive: true, force: true });
      return;
    }
    throw runtimeError(
      'runtime_dir_conflict',
      `runtime directory exists with different content: ${path.basename(targetDir)}`,
    );
  }
  mkdirSync(path.dirname(targetDir), { recursive: true });
  try {
    renameSync(tempDir, targetDir);
  } catch (error) {
    if (existsSync(targetDir)) {
      if (ready()) {
        rmSync(tempDir, { recursive: true, force: true });
        return;
      }
      throw runtimeError(
        'runtime_dir_conflict',
        `runtime directory exists with different content: ${path.basename(targetDir)}`,
      );
    }
    throw error;
  }
}

function copyRoleDeps(stageRoot: string, depsDir: string, depsKey: string, platform: string): void {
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
    publishImmutableDirectory(tempDir, depsDir, ready);
  } catch (error) {
    rmSync(tempDir, { recursive: true, force: true });
    throw error;
  }
}

function ensureRoleDeps(runtimeRoot: string, stageRoot: string, depsKey: string, platform: string): string {
  const depsDir = path.join(runtimeRoot, 'roles', 'deps', depsKey);
  const ready = depsReadyFn(depsDir, depsKey);
  if (ready()) return depsDir;
  const lock = acquireDirectoryLockSync(runtimeRoot, `role-deps-${depsKey}`, { ready });
  if (!lock) return depsDir;
  try {
    if (!ready()) copyRoleDeps(stageRoot, depsDir, depsKey, platform);
  } finally {
    releaseDirectoryLock(lock);
  }
  return depsDir;
}

async function ensureRoleDepsAsync(
  runtimeRoot: string,
  stageRoot: string,
  depsKey: string,
  platform: string,
): Promise<string> {
  const depsDir = path.join(runtimeRoot, 'roles', 'deps', depsKey);
  const ready = depsReadyFn(depsDir, depsKey);
  if (ready()) return depsDir;
  await withDirectoryLockAsync(runtimeRoot, `role-deps-${depsKey}`, ready, () => {
    copyRoleDeps(stageRoot, depsDir, depsKey, platform);
  });
  return depsDir;
}

function copyRoleNode(
  stageDir: string,
  nodeDir: string,
  nodeKey: string,
  nodeVersion: string,
  platform: string,
  arch: string,
): void {
  const ready = nodeReadyFn(nodeDir, nodeKey, nodeVersion, platform, arch);
  const tempDir = tempSibling(nodeDir);
  try {
    rmSync(tempDir, { recursive: true, force: true });
    mkdirSync(tempDir, { recursive: true });
    copyTree(stageDir, tempDir, { platform, finalRoot: nodeDir });
    if (!readyAfterRename(tempDir, platform, arch, nodeKey, nodeVersion)) {
      throw runtimeError('runtime_node_incompatible', `copied role node runtime invalid: ${nodeKey}`);
    }
    publishImmutableDirectory(tempDir, nodeDir, ready);
  } catch (error) {
    rmSync(tempDir, { recursive: true, force: true });
    throw error;
  }
}

function assertRoleNodeConflict(nodeDir: string, ready: () => boolean, nodeKey: string): void {
  if (existsSync(nodeDir) && !ready()) {
    throw runtimeError('runtime_dir_conflict', `existing role node runtime conflicts: ${nodeKey}`);
  }
}

function ensureRoleNode(
  runtimeRoot: string,
  stageRoot: string,
  expected: { nodeKey: string; nodeVersion: string; platform: string; arch: string },
): string {
  const nodeDir = path.join(runtimeRoot, 'roles', 'node', expected.nodeKey);
  const ready = nodeReadyFn(nodeDir, expected.nodeKey, expected.nodeVersion, expected.platform, expected.arch);
  assertRoleNodeConflict(nodeDir, ready, expected.nodeKey);
  if (ready()) return nodeDir;
  const lock = acquireDirectoryLockSync(runtimeRoot, `role-node-${expected.nodeKey}`, { ready });
  if (!lock) return nodeDir;
  try {
    if (!ready()) {
      assertRoleNodeConflict(nodeDir, ready, expected.nodeKey);
      const stageNode = readStageNode(stageRoot, expected.platform, expected.arch);
      if (
        !stageNode ||
        stageNode.marker.nodeKey !== expected.nodeKey ||
        stageNode.marker.nodeVersion !== expected.nodeVersion
      ) {
        throw runtimeError('runtime_node_missing', `stage node missing: ${expected.nodeKey}`);
      }
      copyRoleNode(stageNode.dir, nodeDir, expected.nodeKey, expected.nodeVersion, expected.platform, expected.arch);
    }
  } finally {
    releaseDirectoryLock(lock);
  }
  return nodeDir;
}

async function ensureRoleNodeAsync(
  runtimeRoot: string,
  stageRoot: string,
  expected: { nodeKey: string; nodeVersion: string; platform: string; arch: string },
): Promise<string> {
  const nodeDir = path.join(runtimeRoot, 'roles', 'node', expected.nodeKey);
  const ready = nodeReadyFn(nodeDir, expected.nodeKey, expected.nodeVersion, expected.platform, expected.arch);
  assertRoleNodeConflict(nodeDir, ready, expected.nodeKey);
  if (ready()) return nodeDir;
  await withDirectoryLockAsync(runtimeRoot, `role-node-${expected.nodeKey}`, ready, () => {
    assertRoleNodeConflict(nodeDir, ready, expected.nodeKey);
    const stageNode = readStageNode(stageRoot, expected.platform, expected.arch);
    if (
      !stageNode ||
      stageNode.marker.nodeKey !== expected.nodeKey ||
      stageNode.marker.nodeVersion !== expected.nodeVersion
    ) {
      throw runtimeError('runtime_node_missing', `stage node missing: ${expected.nodeKey}`);
    }
    copyRoleNode(stageNode.dir, nodeDir, expected.nodeKey, expected.nodeVersion, expected.platform, expected.arch);
  });
  return nodeDir;
}

function writeRoleDirectory(setup: RoleSetup, role: RoleDirName, ready: () => boolean): void {
  const expected = roleLayoutForSetup(setup, role);
  const dir = path.join(setup.runtimeRoot, expected.role, path.basename(expected.runtimeDir));
  const tempDir = tempSibling(dir);
  try {
    rmSync(tempDir, { recursive: true, force: true });
    mkdirSync(tempDir, { recursive: true });
    if (role === 'web') {
      copyTree(path.join(setup.stageRoot, 'web', 'dist'), tempDir, {
        platform: setup.platform,
        finalRoot: dir,
      });
    } else {
      copyTree(path.join(setup.stageRoot, 'server'), path.join(tempDir, 'server'), {
        exclude: new Set(['node_modules']),
        platform: setup.platform,
        finalRoot: path.join(dir, 'server'),
      });
      linkNodeModules(tempDir, dir, setup.roleDepsDir, { platform: setup.platform });
    }
    writeMarker(path.join(tempDir, RUNTIME_MARKER_FILE), roleMarkerFor(setup, role));
    publishImmutableDirectory(tempDir, dir, ready);
  } catch (error) {
    rmSync(tempDir, { recursive: true, force: true });
    throw error;
  }
}

function roleLockKey(setup: RoleSetup, role: RoleDirName): string {
  const expected = roleLayoutForSetup(setup, role);
  return `role-${role}-${expected.buildKey}-${setup.keys.releaseBuildKey}`;
}

function ensureRoleDirectory(setup: RoleSetup, role: RoleDirName): void {
  const ready = roleReadyFn(setup, role);
  if (ready()) return;
  const lock = acquireDirectoryLockSync(setup.runtimeRoot, roleLockKey(setup, role), { ready });
  if (!lock) return;
  try {
    if (!ready()) writeRoleDirectory(setup, role, ready);
  } finally {
    releaseDirectoryLock(lock);
  }
}

async function ensureRoleDirectoryAsync(setup: RoleSetup, role: RoleDirName): Promise<void> {
  const ready = roleReadyFn(setup, role);
  if (ready()) return;
  await withDirectoryLockAsync(setup.runtimeRoot, roleLockKey(setup, role), ready, () => {
    writeRoleDirectory(setup, role, ready);
  });
}

function ensureRoleLayoutSync(setup: RoleSetup, stageRoot: string): void {
  ensureRoleDeps(setup.runtimeRoot, stageRoot, setup.depsKey, setup.platform);
  ensureRoleNode(setup.runtimeRoot, stageRoot, {
    nodeKey: setup.nodeKey,
    nodeVersion: setup.nodeVersion,
    platform: setup.platform,
    arch: setup.arch,
  });
  for (const role of setup.roles) ensureRoleDirectory(setup, role);
}

async function ensureRoleLayoutAsync(setup: RoleSetup, stageRoot: string): Promise<void> {
  await ensureRoleDepsAsync(setup.runtimeRoot, stageRoot, setup.depsKey, setup.platform);
  await ensureRoleNodeAsync(setup.runtimeRoot, stageRoot, {
    nodeKey: setup.nodeKey,
    nodeVersion: setup.nodeVersion,
    platform: setup.platform,
    arch: setup.arch,
  });
  for (const role of setup.roles) await ensureRoleDirectoryAsync(setup, role);
}

function effectiveBuildId(optionsBuildId: string, manifest: StageManifest): string {
  // B4: the stage build version is the single version identity source.
  return manifest.version ? `desktop@${manifest.version}` : optionsBuildId;
}

function buildReadyFn(prepared: PreparedBuild): () => boolean {
  const { buildDir, manifest, launcher, nodeDir, platform, arch, roleSetup } = prepared;
  const nodeReady =
    launcher === 'node' && nodeDir && manifest.nodeKey && manifest.nodeVersion
      ? nodeReadyFn(nodeDir, manifest.nodeKey, manifest.nodeVersion, platform, arch)
      : null;
  return (): boolean => {
    const marker = readLegacyMarker(buildDir);
    if (!marker || marker.buildKey !== manifest.buildKey || marker.depsKey !== manifest.depsKey) return false;
    if ((marker.launcher ?? 'electron') !== launcher) return false;
    if (marker.platform && marker.platform !== platform) return false;
    if (marker.arch && marker.arch !== arch) return false;
    if (marker.buildId && marker.buildId !== prepared.buildId) return false;
    if (launcher === 'node') {
      if (marker.nodeKey !== manifest.nodeKey || marker.nodeVersion !== manifest.nodeVersion) return false;
      if (!nodeReady || !nodeReady()) return false;
      if (!nodeDir) return false;
    }
    if (roleSetup) {
      const release = readReleaseManifest(buildDir);
      if (!release || !releaseManifestsEqual(release, roleSetup.release)) return false;
    }
    return (
      existsSync(path.join(buildDir, 'server', 'src', 'index.ts')) &&
      existsSync(path.join(buildDir, 'server', 'node_modules')) &&
      existsSync(path.join(buildDir, 'web', 'dist', 'index.html'))
    );
  };
}

function copyBuild(prepared: PreparedBuild, manifest: StageManifest): void {
  const { stageRoot, depsDir, buildDir, buildId, platform, arch, launcher, roleSetup } = prepared;
  const ready = buildReadyFn(prepared);
  const tempDir = tempSibling(buildDir);
  try {
    rmSync(tempDir, { recursive: true, force: true });
    mkdirSync(tempDir, { recursive: true });
    // B3: archive root wrappers/VERSION and manifest never enter the build copy.
    const exclude = new Set<string>([
      'server/node_modules',
      STAGE_MANIFEST_FILE,
      RUNTIME_MARKER_FILE,
      RELEASE_MARKER_FILE,
      'node',
      ...RUNTIME_ARCHIVE_ROOT_FILES,
    ]);
    copyTree(stageRoot, tempDir, {
      exclude,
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
      launcher,
      ...(launcher === 'node' && manifest.nodeKey && manifest.nodeVersion
        ? { nodeKey: manifest.nodeKey, nodeVersion: manifest.nodeVersion }
        : {}),
    });
    if (roleSetup) {
      writeMarker(path.join(tempDir, RELEASE_MARKER_FILE), roleSetup.release);
    }
    if (roleSetup) {
      publishImmutableDirectory(tempDir, buildDir, ready);
    } else {
      publishDirectory(tempDir, buildDir, ready);
    }
  } catch (error) {
    rmSync(tempDir, { recursive: true, force: true });
    throw error;
  }
}

function layoutFromPrepared(prepared: PreparedBuild): RuntimeLayout {
  const { runtimeRoot, buildDir, manifest, buildId, platform, arch, name, launcher, nodeDir } = prepared;
  const marker = readLegacyMarker(buildDir);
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
    launcher,
    ...(launcher === 'node' && nodeDir && manifest.nodeKey && manifest.nodeVersion
      ? {
          nodeBinary: path.join(nodeDir, nodeBinaryPath(platform)),
          nodeKey: manifest.nodeKey,
          nodeVersion: manifest.nodeVersion,
        }
      : {}),
    runtimeDir: `runtime/${name}`,
  };
}

function prepareContext(
  options: EnsureRuntimeOptions,
  platform: string,
  arch: string,
  manifest: StageManifest,
  depsDir: string | null,
  roleSetup: RoleSetup | null = null,
): PreparedBuild {
  const runtimeRoot = path.join(options.home, 'runtime');
  const buildId = effectiveBuildId(options.buildId, manifest);
  const name = runtimeDirName(buildId, platform, arch, manifest.buildKey);
  const launcher: RuntimeLauncher = manifest.launcher === 'node' ? 'node' : 'electron';
  const nodeDir =
    launcher === 'node' && manifest.nodeKey ? path.join(runtimeRoot, 'node', manifest.nodeKey) : undefined;
  return {
    platform,
    arch,
    stageRoot: options.stageRoot,
    runtimeRoot,
    depsDir: depsDir ?? '',
    name,
    buildDir: path.join(runtimeRoot, name),
    manifest,
    buildId,
    launcher,
    ...(nodeDir ? { nodeDir } : {}),
    ...(roleSetup ? { roleSetup } : {}),
  };
}

function validateStage(options: EnsureRuntimeOptions): void {
  const sourceEntry = path.join(options.stageRoot, 'server', 'src', 'index.ts');
  if (!existsSync(sourceEntry)) {
    throw new Error(`stage server entry missing: ${sourceEntry}`);
  }
}

function ensureNodeForManifest(
  runtimeRoot: string,
  stageRoot: string,
  manifest: StageManifest,
  platform: string,
  arch: string,
): string | undefined {
  if (manifest.launcher !== 'node') return undefined;
  if (!manifest.nodeKey || !manifest.nodeVersion) {
    throw runtimeError('runtime_node_missing', 'node launcher manifest missing nodeKey/nodeVersion');
  }
  return ensureNode(runtimeRoot, stageRoot, {
    nodeKey: manifest.nodeKey,
    nodeVersion: manifest.nodeVersion,
    platform,
    arch,
  });
}

async function ensureNodeForManifestAsync(
  runtimeRoot: string,
  stageRoot: string,
  manifest: StageManifest,
  platform: string,
  arch: string,
): Promise<string | undefined> {
  if (manifest.launcher !== 'node') return undefined;
  if (!manifest.nodeKey || !manifest.nodeVersion) {
    throw runtimeError('runtime_node_missing', 'node launcher manifest missing nodeKey/nodeVersion');
  }
  return ensureNodeAsync(runtimeRoot, stageRoot, {
    nodeKey: manifest.nodeKey,
    nodeVersion: manifest.nodeVersion,
    platform,
    arch,
  });
}

export function ensureRuntime(options: EnsureRuntimeOptions): RuntimeLayout {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  validateStage(options);
  const manifest = resolveStageManifest(options.stageRoot, platform, arch);
  const roleSetup = prepareRoleSetup(options, platform, arch, manifest);
  const runtimeRoot = path.join(options.home, 'runtime');
  ensureNodeForManifest(runtimeRoot, options.stageRoot, manifest, platform, arch);
  const depsDir = ensureDeps(runtimeRoot, options.stageRoot, manifest.depsKey, platform);
  if (roleSetup) ensureRoleLayoutSync(roleSetup, options.stageRoot);
  const prepared = prepareContext(options, platform, arch, manifest, depsDir, roleSetup);
  const ready = buildReadyFn(prepared);
  while (!ready()) {
    const lock = acquireDirectoryLockSync(runtimeRoot, `build-${prepared.name}`, { ready });
    if (!lock) break;
    try {
      if (!ready()) copyBuild(prepared, manifest);
    } finally {
      releaseDirectoryLock(lock);
    }
  }
  const layout = layoutFromPrepared(prepared);
  touchRuntimeMarker(layout);
  if (options.alignLinks !== false) alignRuntimeLinks(layout, { platform, log: options.log });
  return layout;
}

/** Refresh the runtime marker mtime after a successful prepare/start/attach. */
export function touchRuntimeMarker(
  layout: Pick<RuntimeLayout, 'buildDir' | 'runtimeDir'>,
  now: number | Date = Date.now(),
): boolean {
  if (!layout.runtimeDir) return false;
  const marker = path.join(layout.buildDir, RUNTIME_MARKER_FILE);
  try {
    const when = now instanceof Date ? now : new Date(now);
    utimesSync(marker, when, when);
    return true;
  } catch {
    return false;
  }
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
  const roleSetup = prepareRoleSetup(options, platform, arch, manifest);
  const runtimeRoot = path.join(options.home, 'runtime');
  await ensureNodeForManifestAsync(runtimeRoot, options.stageRoot, manifest, platform, arch);
  const depsDir = await ensureDepsAsync(runtimeRoot, options.stageRoot, manifest.depsKey, platform);
  if (roleSetup) await ensureRoleLayoutAsync(roleSetup, options.stageRoot);
  const prepared = prepareContext(options, platform, arch, manifest, depsDir, roleSetup);
  const ready = buildReadyFn(prepared);
  while (!ready()) {
    const acquired = await withDirectoryLockAsync(runtimeRoot, `build-${prepared.name}`, ready, () => {
      if (!ready()) copyBuild(prepared, manifest);
    });
    if (!acquired) break;
  }
  const layout = layoutFromPrepared(prepared);
  touchRuntimeMarker(layout);
  if (options.alignLinks !== false) alignRuntimeLinks(layout, { platform, log: options.log });
  return layout;
}

/** An explicit stage override (dev/acceptance) runs in place, as before. */
export function directStageLayout(stageServerDir: string, buildId: string): RuntimeLayout {
  const buildDir = path.dirname(stageServerDir);
  const marker = readLegacyMarker(buildDir);
  const stageManifest = readStageManifest(buildDir);
  const platform = process.platform;
  const arch = process.arch;
  const nodeDir = path.join(buildDir, 'node');
  const nodeMarker = readNodeMarker(nodeDir);
  let nodeFields: Pick<RuntimeLayout, 'launcher' | 'nodeBinary' | 'nodeKey' | 'nodeVersion'> = {
    launcher: 'electron',
  };
  if (
    nodeMarker &&
    nodeMarker.platform === platform &&
    nodeMarker.arch === arch &&
    nodeMarker.nodeKey === nodeKeyFor(nodeMarker.nodeVersion, platform, arch)
  ) {
    const binary = path.join(nodeDir, nodeBinaryPath(platform));
    try {
      if (
        existsSync(binary) &&
        (platform === 'win32' || (statSync(binary).mode & 0o111) !== 0) &&
        binaryMatchesFormat(binary, platform, arch)
      ) {
        nodeFields = {
          launcher: 'node',
          nodeBinary: binary,
          nodeKey: nodeMarker.nodeKey,
          nodeVersion: nodeMarker.nodeVersion,
        };
      }
    } catch {
      /* fall back to Electron */
    }
  }
  return {
    root: buildDir,
    buildDir,
    serverDir: stageServerDir,
    webDir: path.join(buildDir, 'web', 'dist'),
    entry: path.join(stageServerDir, 'src', 'index.ts'),
    buildKey: buildId,
    depsKey: '',
    buildId: stageManifest?.version ? `desktop@${stageManifest.version}` : (marker?.buildId ?? buildId),
    ...(marker?.builtAt ? { builtAt: marker.builtAt } : {}),
    platform,
    arch,
    ...nodeFields,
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
  const homes = [path.resolve(home)];
  const dirs = [path.resolve(buildDir)];
  try {
    const realHome = realpathSync(home);
    if (!homes.includes(realHome)) homes.push(realHome);
  } catch {
    /* home may not exist yet */
  }
  try {
    const realDir = realpathSync(buildDir);
    if (!dirs.includes(realDir)) dirs.push(realDir);
  } catch {
    /* buildDir may not exist yet */
  }
  for (const homeRoot of homes) {
    for (const dir of dirs) {
      const relative = path.relative(homeRoot, dir);
      if (!relative || path.isAbsolute(relative)) continue;
      const normalized = relative.split(path.sep).join('/');
      if (isValidRuntimeDir(normalized)) return normalized;
    }
  }
  return null;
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
  const marker = readLegacyMarker(buildDir);
  if (!marker) return null;
  if (
    !existsSync(path.join(buildDir, 'server', 'src', 'index.ts')) ||
    !existsSync(path.join(buildDir, 'server', 'node_modules')) ||
    !existsSync(path.join(buildDir, 'web', 'dist', 'index.html'))
  ) {
    return null;
  }
  const platform = marker.platform ?? options.platform ?? process.platform;
  const arch = marker.arch ?? options.arch ?? process.arch;
  const launcher: RuntimeLauncher = marker.launcher ?? 'electron';
  let nodeBinary: string | undefined;
  let nodeKey: string | undefined;
  let nodeVersion: string | undefined;
  if (launcher === 'node') {
    if (!marker.nodeKey || !marker.nodeVersion) return null;
    const nodeDir = path.join(runtimeRoot, 'node', marker.nodeKey);
    const valid = validateNodeDirectory(nodeDir, {
      nodeKey: marker.nodeKey,
      nodeVersion: marker.nodeVersion,
      platform,
      arch,
    });
    if (!valid) return null;
    nodeKey = marker.nodeKey;
    nodeVersion = marker.nodeVersion;
    nodeBinary = path.join(nodeDir, nodeBinaryPath(platform));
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
    platform,
    arch,
    launcher,
    ...(nodeBinary ? { nodeBinary, nodeKey, nodeVersion } : {}),
    runtimeDir,
  };
}

function expectedRuntimeDirectoryName(layout: RuntimeLayout): string | null {
  if (!layout.runtimeDir || !layout.buildId) return null;
  return `${safeName(layout.buildId)}-${layout.platform}-${layout.arch}-${layout.buildKey}`;
}

/** Structural completeness check for a runtime layout (marker + entry + deps + web + node). */
export function layoutIsComplete(layout: RuntimeLayout): boolean {
  const marker = readLegacyMarker(layout.buildDir);
  if (!marker) return false;
  if (marker.buildKey !== layout.buildKey || marker.depsKey !== layout.depsKey) return false;
  if (marker.launcher !== undefined && marker.launcher !== layout.launcher) return false;
  if (marker.launcher === undefined && layout.launcher !== 'electron') return false;
  if (marker.platform !== undefined && marker.platform !== layout.platform) return false;
  if (marker.arch !== undefined && marker.arch !== layout.arch) return false;
  if (marker.buildId !== undefined && marker.buildId !== layout.buildId) return false;
  if (marker.buildId === undefined && layout.buildId !== '') return false;
  const expectedName = expectedRuntimeDirectoryName(layout);
  if (layout.runtimeDir) {
    const parsed = parseRuntimeDir(layout.runtimeDir);
    if (!parsed || path.basename(layout.buildDir) !== parsed) return false;
    if (expectedName && parsed !== expectedName) return false;
  }
  if (
    !existsSync(layout.entry) ||
    !existsSync(path.join(layout.serverDir, 'node_modules')) ||
    !existsSync(path.join(layout.webDir, 'index.html'))
  ) {
    return false;
  }
  if (layout.launcher === 'node') {
    if (!layout.nodeKey || !layout.nodeVersion) return false;
    if (marker.nodeKey !== layout.nodeKey || marker.nodeVersion !== layout.nodeVersion) return false;
    if (layout.nodeKey !== nodeKeyFor(layout.nodeVersion, layout.platform, layout.arch)) return false;
    const nodeDir = nodeDirectoryForLayout(layout);
    if (!nodeDir) return false;
    const nodeMarker = validateNodeDirectory(nodeDir, {
      nodeKey: layout.nodeKey,
      nodeVersion: layout.nodeVersion,
      platform: layout.platform,
      arch: layout.arch,
    });
    if (!nodeMarker) return false;
    if (
      layout.nodeBinary &&
      path.resolve(layout.nodeBinary) !== path.resolve(path.join(nodeDir, nodeBinaryPath(layout.platform)))
    ) {
      return false;
    }
  } else if (layout.nodeKey !== undefined || layout.nodeVersion !== undefined) {
    return false;
  }
  return true;
}

/** Whether a complete layout can run on the requested platform/arch. */
export function layoutCompatible(layout: RuntimeLayout, platform: string, arch: string): boolean {
  if (layout.platform !== platform || layout.arch !== arch) return false;
  if (!layoutIsComplete(layout)) return false;
  if (layout.launcher === 'node') {
    const nodeDir = nodeDirectoryForLayout(layout);
    if (!nodeDir || !layout.nodeKey || !layout.nodeVersion) return false;
    return (
      validateNodeDirectory(nodeDir, {
        nodeKey: layout.nodeKey,
        nodeVersion: layout.nodeVersion,
        platform,
        arch,
      }) !== null
    );
  }
  return true;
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

/** Resolve a descriptor's relative runtimeDir to a complete, compatible layout, or null. */
export function layoutFromDescriptor(
  home: string,
  descriptor: RuntimeDescriptor,
  options: { platform?: string; arch?: string } = {},
): RuntimeLayout | null {
  if (!descriptor.runtimeDir) return null;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  if (descriptor.platform && descriptor.platform !== platform) return null;
  if (descriptor.arch && descriptor.arch !== arch) return null;
  const layout = layoutFromRuntimeDir(home, descriptor.runtimeDir, { platform, arch });
  if (!layout) return null;
  if (descriptor.buildKey && layout.buildKey !== descriptor.buildKey) return null;
  if (descriptor.depsKey && layout.depsKey !== descriptor.depsKey) return null;
  if (descriptor.buildId && layout.buildId && layout.buildId !== descriptor.buildId) return null;
  if (!layoutCompatible(layout, platform, arch)) return null;
  return layout;
}

const ROLE_RUNTIME_DIR_PATTERN = /^(api|web|runner)\/([A-Za-z0-9._@-]+)$/;

export interface RoleRuntimeDirPath {
  role: RoleDirName;
  name: string;
  /** `api/<dir>`, `web/<key>` or `runner/<dir>` relative to `runtime/`. */
  runtimeDir: string;
}

/** Parse a role directory relative to `runtime/`; rejects traversal and nested paths. */
export function parseRoleRuntimeDir(value: unknown): RoleRuntimeDirPath | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  if (value.includes('\\') || value.includes('\0')) return null;
  const match = ROLE_RUNTIME_DIR_PATTERN.exec(value);
  if (!match?.[1] || !match[2] || match[2] === '.' || match[2] === '..') return null;
  return { role: match[1] as RoleDirName, name: match[2], runtimeDir: value };
}

/** Resolved role layout with absolute paths for structure, node and deps checks. */
export interface ResolvedRoleLayout extends RoleLayout {
  /** Absolute `<home>/runtime`. */
  root: string;
  /** Absolute role directory `<home>/runtime/<role>/<name>`. */
  dir: string;
  /** `runtime/roles/deps/<depsKey>` (api/runner only). */
  depsDir?: string;
  /** `runtime/roles/node/<nodeKey>` (api/runner only). */
  nodeDir?: string;
  /** Node binary inside the roles namespace (api/runner only). */
  nodeBinary?: string;
}

function roleMarkerBuildKey(marker: RoleRuntimeMarker): string {
  if (marker.role === 'api') return marker.apiBuildKey;
  if (marker.role === 'web') return marker.webBuildKey;
  return marker.runnerBuildKey;
}

function readRoleMarker(dir: string, role: RoleDirName): RoleRuntimeMarker | null {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path.join(dir, RUNTIME_MARKER_FILE), 'utf8'));
  } catch {
    return null;
  }
  return parseRoleMarker(value, role);
}

function roleEntryRelative(role: RoleDirName): string {
  return role === 'api' ? 'server/src/roles/api-main.ts' : 'server/src/roles/runner-main.ts';
}

function validateRoleNodeAt(
  nodeDir: string,
  expected: { nodeKey: string; nodeVersion?: string; platform: string; arch: string },
): boolean {
  const marker = readNodeMarker(nodeDir);
  if (!marker) return false;
  if (marker.nodeKey !== expected.nodeKey) return false;
  if (expected.nodeVersion !== undefined && marker.nodeVersion !== expected.nodeVersion) return false;
  if (marker.platform !== expected.platform || marker.arch !== expected.arch) return false;
  return (
    validateNodeDirectory(nodeDir, {
      nodeKey: marker.nodeKey,
      nodeVersion: marker.nodeVersion,
      platform: expected.platform,
      arch: expected.arch,
    }) !== null
  );
}

function roleDepsLinkValid(roleDir: string, depsDir: string): boolean {
  const linkPath = path.join(roleDir, 'server', 'node_modules');
  let stats;
  try {
    stats = lstatSync(linkPath);
  } catch {
    return false;
  }
  if (!stats.isSymbolicLink()) return stats.isDirectory();
  try {
    return realpathSync(linkPath) === realpathSync(path.join(depsDir, 'node_modules'));
  } catch {
    return false;
  }
}

function expectedRoleDirNameFromMarker(marker: RoleRuntimeMarker): string | null {
  if (marker.role === 'web') return webDirName(marker.webBuildKey);
  if (!marker.platform || !marker.arch) return null;
  if (marker.role === 'api') {
    return apiDirName(marker.buildId, marker.platform, marker.arch, marker.apiBuildKey, marker.releaseBuildKey);
  }
  return runnerDirName(marker.buildId, marker.platform, marker.arch, marker.runnerBuildKey);
}

/**
 * Restore a role layout from `runtime/<role>/<dir>` and its role marker.
 * Structural checks cover the role marker and entry/node_modules/index.html;
 * deps markers and link targets are checked by `roleLayoutIsComplete`.
 */
export function roleLayoutFromDir(
  home: string,
  runtimeDir: string,
  _options: { platform?: string; arch?: string } = {},
): ResolvedRoleLayout | null {
  const parsed = parseRoleRuntimeDir(runtimeDir);
  if (!parsed) return null;
  const runtimeRoot = path.join(home, 'runtime');
  const dir = path.join(runtimeRoot, parsed.role, parsed.name);
  const marker = readRoleMarker(dir, parsed.role);
  if (!marker) return null;
  const expectedName = expectedRoleDirNameFromMarker(marker);
  if (!expectedName || parsed.name !== expectedName) return null;
  const platform = marker.platform;
  const arch = marker.arch;
  if (marker.role === 'web') {
    if (!existsSync(path.join(dir, 'index.html'))) return null;
    return {
      role: 'web',
      runtimeDir: parsed.runtimeDir,
      buildKey: marker.webBuildKey,
      releaseBuildKey: marker.releaseBuildKey,
      buildId: marker.buildId,
      appVersion: marker.appVersion,
      builtAt: marker.builtAt,
      root: runtimeRoot,
      dir,
      ...(platform ? { platform } : {}),
      ...(arch ? { arch } : {}),
    };
  }
  if (!platform || !arch) return null;
  if (!existsSync(path.join(dir, roleEntryRelative(marker.role)))) return null;
  if (!existsSync(path.join(dir, 'server', 'node_modules'))) return null;
  const depsDir = path.join(runtimeRoot, 'roles', 'deps', marker.depsKey);
  const nodeDir = path.join(runtimeRoot, 'roles', 'node', marker.nodeKey);
  if (!validateRoleNodeAt(nodeDir, marker)) return null;
  return {
    role: marker.role,
    runtimeDir: parsed.runtimeDir,
    buildKey: roleMarkerBuildKey(marker),
    releaseBuildKey: marker.releaseBuildKey,
    buildId: marker.buildId,
    appVersion: marker.appVersion,
    builtAt: marker.builtAt,
    depsKey: marker.depsKey,
    nodeKey: marker.nodeKey,
    platform,
    arch,
    root: runtimeRoot,
    dir,
    depsDir,
    nodeDir,
    nodeBinary: path.join(nodeDir, nodeBinaryPath(platform)),
  };
}

/** Full marker + directory + deps/node-namespace completeness check for a role layout. */
export function roleLayoutIsComplete(layout: ResolvedRoleLayout): boolean {
  const parsed = parseRoleRuntimeDir(layout.runtimeDir);
  if (!parsed || parsed.role !== layout.role) return false;
  if (!layout.root || !layout.dir) return false;
  if (path.resolve(layout.dir) !== path.resolve(path.join(layout.root, parsed.role, parsed.name))) return false;
  if (path.basename(layout.dir) !== parsed.name) return false;
  const marker = readRoleMarker(layout.dir, layout.role);
  if (!marker) return false;
  if (roleMarkerBuildKey(marker) !== layout.buildKey) return false;
  if (marker.role === 'api') {
    if (marker.releaseBuildKey !== layout.releaseBuildKey) return false;
    if (marker.buildId !== layout.buildId) return false;
    if (marker.appVersion !== layout.appVersion) return false;
    if (marker.builtAt !== layout.builtAt) return false;
    if (marker.platform !== layout.platform || marker.arch !== layout.arch) return false;
  } else if (marker.role === 'runner') {
    // Runner dirs are shared by build identity (buildId/platform/arch/runnerBuildKey);
    // releaseBuildKey/appVersion/builtAt in the marker are publication provenance.
    if (marker.buildId !== layout.buildId) return false;
    if (marker.platform !== layout.platform || marker.arch !== layout.arch) return false;
  }
  const expectedName = expectedRoleDirNameFromMarker(marker);
  if (!expectedName || parsed.name !== expectedName) return false;
  if (marker.role === 'web') {
    if (layout.depsKey !== undefined || layout.nodeKey !== undefined) return false;
    return existsSync(path.join(layout.dir, 'index.html'));
  }
  if (layout.depsKey !== marker.depsKey || layout.nodeKey !== marker.nodeKey) return false;
  if (!existsSync(path.join(layout.dir, roleEntryRelative(marker.role)))) return false;
  if (!existsSync(path.join(layout.dir, 'server', 'node_modules'))) return false;
  const depsDir = path.join(layout.root, 'roles', 'deps', marker.depsKey);
  if (!depsReadyFn(depsDir, marker.depsKey)()) return false;
  if (!roleDepsLinkValid(layout.dir, depsDir)) return false;
  const nodeDir = path.join(layout.root, 'roles', 'node', marker.nodeKey);
  if (!validateRoleNodeAt(nodeDir, marker)) return false;
  if (layout.depsDir && path.resolve(layout.depsDir) !== path.resolve(depsDir)) return false;
  if (layout.nodeDir && path.resolve(layout.nodeDir) !== path.resolve(nodeDir)) return false;
  if (!layout.nodeBinary) return false;
  if (path.resolve(layout.nodeBinary) !== path.resolve(path.join(nodeDir, nodeBinaryPath(marker.platform)))) {
    return false;
  }
  return true;
}

/** Pure descriptor of a role layout (drops absolute paths). */
export function roleDescriptorFromLayout(layout: RoleLayout): RoleLayout {
  const descriptor: RoleLayout = {
    role: layout.role,
    runtimeDir: layout.runtimeDir,
    buildKey: layout.buildKey,
    releaseBuildKey: layout.releaseBuildKey,
    buildId: layout.buildId,
    appVersion: layout.appVersion,
    builtAt: layout.builtAt,
  };
  if (layout.role !== 'web') {
    if (layout.depsKey !== undefined) descriptor.depsKey = layout.depsKey;
    if (layout.nodeKey !== undefined) descriptor.nodeKey = layout.nodeKey;
  }
  if (layout.platform !== undefined) descriptor.platform = layout.platform;
  if (layout.arch !== undefined) descriptor.arch = layout.arch;
  return descriptor;
}

function isRoleLayoutDescriptor(value: unknown): value is RoleLayout {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.role !== 'api' && record.role !== 'web' && record.role !== 'runner') return false;
  for (const field of ['runtimeDir', 'buildKey', 'releaseBuildKey', 'buildId', 'appVersion', 'builtAt']) {
    if (typeof record[field] !== 'string' || (record[field] as string).length === 0) return false;
  }
  if (!KEY_PATTERN.test(record.buildKey as string) || !KEY_PATTERN.test(record.releaseBuildKey as string)) return false;
  if (Number.isNaN(Date.parse(record.builtAt as string))) return false;
  if (record.role === 'web') {
    if (record.depsKey !== undefined || record.nodeKey !== undefined) return false;
  } else {
    if (typeof record.depsKey !== 'string' || !KEY_PATTERN.test(record.depsKey)) return false;
    if (typeof record.nodeKey !== 'string' || !record.nodeKey.startsWith('node-')) return false;
  }
  for (const field of ['platform', 'arch']) {
    const item = record[field];
    if (item !== undefined && (typeof item !== 'string' || !/^[A-Za-z0-9]+$/.test(item))) return false;
  }
  return true;
}

/** Resolve a role descriptor's runtimeDir to a complete, compatible role layout, or null. */
export function roleLayoutFromDescriptor(
  home: string,
  descriptor: RoleLayout,
  options: { platform?: string; arch?: string } = {},
): ResolvedRoleLayout | null {
  if (!isRoleLayoutDescriptor(descriptor)) return null;
  const parsed = parseRoleRuntimeDir(descriptor.runtimeDir);
  if (!parsed || parsed.role !== descriptor.role) return null;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  if (descriptor.platform !== undefined && descriptor.platform !== platform) return null;
  if (descriptor.arch !== undefined && descriptor.arch !== arch) return null;
  let expectedName: string;
  if (descriptor.role === 'web') {
    expectedName = webDirName(descriptor.buildKey);
  } else {
    const rolePlatform = descriptor.platform ?? platform;
    const roleArch = descriptor.arch ?? arch;
    expectedName =
      descriptor.role === 'api'
        ? apiDirName(descriptor.buildId, rolePlatform, roleArch, descriptor.buildKey, descriptor.releaseBuildKey)
        : runnerDirName(descriptor.buildId, rolePlatform, roleArch, descriptor.buildKey);
  }
  if (descriptor.runtimeDir !== `${descriptor.role}/${expectedName}`) return null;
  const layout = roleLayoutFromDir(home, descriptor.runtimeDir, { platform, arch });
  if (!layout) return null;
  if (layout.buildKey !== descriptor.buildKey) return null;
  if (descriptor.role === 'api') {
    if (layout.releaseBuildKey !== descriptor.releaseBuildKey) return null;
    if (layout.buildId !== descriptor.buildId) return null;
    if (layout.appVersion !== descriptor.appVersion) return null;
    if (layout.builtAt !== descriptor.builtAt) return null;
  } else if (descriptor.role === 'runner') {
    if (layout.buildId !== descriptor.buildId) return null;
  }
  if (descriptor.role !== 'web') {
    if (layout.depsKey !== descriptor.depsKey || layout.nodeKey !== descriptor.nodeKey) return null;
    // API and runner dirs are bound to platform/arch (dir name and marker identity).
    if (layout.platform !== platform || layout.arch !== arch) return null;
    if (descriptor.platform !== undefined && layout.platform !== undefined && layout.platform !== descriptor.platform) {
      return null;
    }
    if (descriptor.arch !== undefined && layout.arch !== undefined && layout.arch !== descriptor.arch) return null;
  }
  // Web dirs are content-addressed by webBuildKey only; marker platform/arch is
  // first-publication provenance and does not restrict reads by other releases.
  if (!roleLayoutIsComplete(layout)) return null;
  if (descriptor.role === 'api') return layout;
  // Shared role dirs are validated by role identity; the returned layout carries
  // the requesting release's identity (the marker keeps first-publication provenance).
  return {
    ...layout,
    releaseBuildKey: descriptor.releaseBuildKey,
    buildId: descriptor.buildId,
    appVersion: descriptor.appVersion,
    builtAt: descriptor.builtAt,
    ...(descriptor.platform !== undefined ? { platform: descriptor.platform } : {}),
    ...(descriptor.arch !== undefined ? { arch: descriptor.arch } : {}),
  };
}

export interface LaunchHost {
  /** Base environment; defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  envPath: string;
  port: number;
  stateDir: string;
  configFile: string;
  logFile: string;
  buildId: string;
  owner?: string;
  keepAwake?: boolean;
  host?: string;
  /** Electron executable for electron layouts (tests); defaults to process.execPath. */
  execPath?: string;
  platform?: string;
  /** false (CLI) rejects Electron-only layouts with runtime_launcher_unavailable. */
  allowElectron?: boolean;
}

export interface LaunchCommand {
  executable: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
  detached: boolean;
  windowsHide: boolean;
}

const SCRUBBED_SERVER_ENV = [
  'HERMIT_TOKEN',
  'HERMIT_STATE_DIR',
  'HERMIT_CONFIG_FILE',
  'HERMIT_ALLOWED_ORIGINS',
  'HERMIT_HTTPS_ORIGIN',
  'HERMIT_REMOTE',
  'HERMIT_OWNER',
  'HERMIT_BUILD_ID',
  'HERMIT_RUNTIME_BUILD_KEY',
  'HERMIT_RUNTIME_BUILT_AT',
  'HERMIT_RUNTIME_LAUNCHER',
  'HERMIT_KEEP_AWAKE',
  'HERMIT_LOG_FILE',
  'HERMIT_LOG_LEVEL',
  'HERMIT_SERVICE_MANAGED',
  'PORT',
  'HOST',
] as const;

/** Build the server spawn command for a layout (Node or legacy Electron). */
export function launchCommand(layout: RuntimeLayout, host: LaunchHost): LaunchCommand {
  const platform = host.platform ?? layout.platform;
  const launcher = layout.launcher ?? 'electron';
  const env: NodeJS.ProcessEnv = { ...(host.env ?? process.env) };
  for (const key of SCRUBBED_SERVER_ENV) delete env[key];
  let executable: string;
  let args: string[];
  if (launcher === 'node') {
    if (!layout.nodeBinary || !existsSync(layout.nodeBinary)) {
      throw runtimeError('runtime_node_missing', `node binary missing for layout: ${layout.nodeKey ?? ''}`);
    }
    executable = layout.nodeBinary;
    args = ['--import', 'tsx', layout.entry, '--role=supervisor'];
    delete env.ELECTRON_RUN_AS_NODE;
  } else {
    if (host.allowElectron === false || host.owner === 'cli') {
      throw runtimeError(
        'runtime_launcher_unavailable',
        'Electron launcher is unavailable for this runtime; a Node runtime is required',
      );
    }
    executable = host.execPath ?? process.execPath;
    args = ['--import', 'tsx', layout.entry, '--role=supervisor'];
    env.ELECTRON_RUN_AS_NODE = '1';
  }
  Object.assign(env, {
    PATH: host.envPath,
    PORT: String(host.port),
    HOST: host.host ?? '::',
    HERMIT_STATE_DIR: host.stateDir,
    HERMIT_CONFIG_FILE: host.configFile,
    HERMIT_OWNER: host.owner ?? 'desktop',
    HERMIT_KEEP_AWAKE: host.keepAwake === false ? '0' : '1',
    HERMIT_BUILD_ID: layout.buildId || host.buildId,
    HERMIT_LOG_FILE: host.logFile,
  });
  if (layout.runtimeDir) {
    env.HERMIT_RUNTIME_BUILD_KEY = layout.buildKey;
    if (layout.builtAt) env.HERMIT_RUNTIME_BUILT_AT = layout.builtAt;
  }
  return {
    executable,
    args,
    env,
    cwd: layout.serverDir,
    detached: true,
    windowsHide: platform === 'win32',
  };
}

export interface RuntimeLinkUpdateFailure {
  link: 'current' | 'node-current';
  target: string;
  reason: string;
}

export interface AlignRuntimeLinksResult {
  updated: Array<'current' | 'node-current'>;
  skipped: Array<'current' | 'node-current'>;
  failed: RuntimeLinkUpdateFailure[];
}

export interface AlignRuntimeLinksOptions {
  platform?: string;
  log?: (msg: string, data?: Record<string, string | number | boolean | null | undefined>) => void;
  /** Retry attempts for Windows junction replacement. */
  retries?: number;
  retryDelayMs?: number;
  /** Test hooks. */
  createLink?: typeof symlinkSync;
  rename?: typeof renameSync;
  remove?: (target: string) => void;
  sleep?: (ms: number) => void;
}

function sameLinkTarget(linkPath: string, targetPath: string): boolean {
  try {
    return realpathSync(linkPath) === realpathSync(targetPath);
  } catch {
    return false;
  }
}

function removeLinkEntry(linkPath: string, platform: string, remove?: (target: string) => void): void {
  if (remove) {
    remove(linkPath);
    return;
  }
  try {
    if (platform === 'win32') {
      // Junction/symlink directory: rmdir removes the link itself, never the target.
      try {
        rmdirSync(linkPath);
      } catch {
        unlinkSync(linkPath);
      }
    } else {
      unlinkSync(linkPath);
    }
  } catch {
    /* absent */
  }
}

function linkErrorReason(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && code.length > 0 ? code : 'link_failed';
}

function updateStableLink(
  linkPath: string,
  targetPath: string,
  linkKind: 'current' | 'node-current',
  options: AlignRuntimeLinksOptions,
): { status: 'updated' | 'skipped' | 'failed'; reason?: string } {
  const platform = options.platform ?? process.platform;
  const createLink = options.createLink ?? symlinkSync;
  const rename = options.rename ?? renameSync;
  const sleep = options.sleep ?? sleepSync;
  const retries = Math.max(1, options.retries ?? 3);
  const retryDelayMs = options.retryDelayMs ?? 50;
  if (sameLinkTarget(linkPath, targetPath)) return { status: 'skipped' };
  const tempPath = path.join(
    path.dirname(linkPath),
    `.${path.basename(linkPath)}.tmp-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
  );
  const linkTarget = platform === 'win32' ? targetPath : path.relative(path.dirname(linkPath), targetPath);
  const makeTemp = (): void => {
    removeLinkEntry(tempPath, platform, options.remove);
    if (platform === 'win32') {
      createLink(targetPath, tempPath, 'junction');
    } else {
      createLink(linkTarget, tempPath, 'dir');
    }
  };
  let lastReason = 'link_failed';
  try {
    // Windows replacement must build the new junction in the same directory
    // before touching the old one; POSIX rename atomically replaces a symlink.
    for (let attempt = 0; attempt < retries; attempt += 1) {
      try {
        mkdirSync(path.dirname(linkPath), { recursive: true });
        makeTemp();
        if (platform === 'win32') {
          if (existsSync(linkPath)) {
            const backupPath = `${tempPath}.old`;
            removeLinkEntry(backupPath, platform, options.remove);
            rename(linkPath, backupPath);
            try {
              rename(tempPath, linkPath);
              removeLinkEntry(backupPath, platform, options.remove);
            } catch (error) {
              // Restore the previous link; it stays authoritative on failure.
              try {
                rename(backupPath, linkPath);
              } catch {
                /* best effort restore */
              }
              throw error;
            }
          } else {
            rename(tempPath, linkPath);
          }
        } else {
          rename(tempPath, linkPath);
        }
        lastReason = '';
        break;
      } catch (error) {
        lastReason = linkErrorReason(error);
        removeLinkEntry(tempPath, platform, options.remove);
        if (attempt + 1 < retries) sleep(retryDelayMs);
      }
    }
  } catch (error) {
    lastReason = linkErrorReason(error);
    removeLinkEntry(tempPath, platform, options.remove);
  }
  if (!lastReason) {
    options.log?.('runtime_link_updated', {
      link: linkKind,
      target: path.basename(targetPath),
    });
    return { status: 'updated' };
  }
  if (sameLinkTarget(linkPath, targetPath)) return { status: 'skipped' };
  options.log?.('runtime_link_update_failed', { link: linkKind, reason: lastReason });
  return { status: 'failed', reason: lastReason };
}

/**
 * Align `runtime/current` and `runtime/node/current` to a layout. Failures
 * keep the previous link and are reported/logged instead of throwing.
 */
export function alignRuntimeLinks(
  layout: RuntimeLayout,
  options: AlignRuntimeLinksOptions = {},
): AlignRuntimeLinksResult {
  const result: AlignRuntimeLinksResult = { updated: [], skipped: [], failed: [] };
  const runtimeRoot = layout.root;
  const currentLink = path.join(runtimeRoot, 'current');
  const current = updateStableLink(currentLink, layout.buildDir, 'current', options);
  if (current.status === 'updated') result.updated.push('current');
  else if (current.status === 'skipped') result.skipped.push('current');
  else
    result.failed.push({
      link: 'current',
      target: path.basename(layout.buildDir),
      reason: current.reason ?? 'link_failed',
    });

  if (layout.launcher === 'node' && layout.nodeKey) {
    const nodeRoot = path.join(runtimeRoot, 'node');
    const nodeDir = path.join(nodeRoot, layout.nodeKey);
    const nodeCurrentLink = path.join(nodeRoot, 'current');
    const nodeCurrent = updateStableLink(nodeCurrentLink, nodeDir, 'node-current', options);
    if (nodeCurrent.status === 'updated') result.updated.push('node-current');
    else if (nodeCurrent.status === 'skipped') result.skipped.push('node-current');
    else {
      result.failed.push({
        link: 'node-current',
        target: layout.nodeKey,
        reason: nodeCurrent.reason ?? 'link_failed',
      });
    }
  }
  return result;
}

/**
 * Derive a runtime descriptor from a server process command line. Only paths
 * under `<home>/runtime/<name>/server/src/index.ts` are accepted (including
 * `runtime/current/...` resolved through its real target); dev / direct stage
 * runs have no runtime identity and return null.
 */
export function serverDescriptorFromProcess(home: string, command: string): RuntimeDescriptor | null {
  const resolvedHome = path.resolve(home);
  let realHome = resolvedHome;
  try {
    realHome = realpathSync(resolvedHome);
  } catch {
    /* home may not exist yet */
  }
  const suffixSlash = '/server/src/index.ts';
  const suffixBack = 'serversrcindex.ts';
  const candidates: string[] = [];
  const pushCandidate = (raw: string): void => {
    const token = raw.replace(/^["']|["']$/g, '').trim();
    if (!token) return;
    if (!token.endsWith(suffixSlash) && !token.endsWith(suffixBack)) return;
    const resolved = path.resolve(token);
    if (!candidates.includes(resolved)) candidates.push(resolved);
  };
  const tokens = command.match(/"[^"]+"|'[^']+'|\S+/g) ?? [];
  for (const raw of tokens) pushCandidate(raw);
  // Paths with spaces may appear unquoted in a process command line; take
  // everything between the home/runtime prefix and the entry suffix.
  const prefixVariants = [`${resolvedHome}${path.sep}runtime${path.sep}`];
  if (realHome !== resolvedHome) prefixVariants.push(`${realHome}${path.sep}runtime${path.sep}`);
  for (const suffix of [suffixSlash, suffixBack]) {
    let searchFrom = 0;
    for (;;) {
      const suffixIndex = command.indexOf(suffix, searchFrom);
      if (suffixIndex < 0) break;
      const end = suffixIndex + suffix.length;
      for (const prefix of prefixVariants) {
        const prefixIndex = command.lastIndexOf(prefix, suffixIndex);
        if (prefixIndex < 0) continue;
        // Do not cross a command separator before the prefix.
        const between = command.slice(prefixIndex, suffixIndex);
        if (between.includes('\0') || between.includes('\n')) continue;
        pushCandidate(command.slice(prefixIndex, end));
      }
      searchFrom = end;
    }
  }
  for (const candidate of candidates) {
    let resolvedEntry = candidate;
    try {
      resolvedEntry = realpathSync(candidate);
    } catch {
      /* keep lexical path for diagnostics */
    }
    for (const homeRoot of realHome === resolvedHome ? [resolvedHome] : [resolvedHome, realHome]) {
      const relative = path.relative(homeRoot, resolvedEntry);
      const parts = relative.split(path.sep);
      if (parts.length !== 5) continue;
      if (parts[0] !== 'runtime' || parts[2] !== 'server' || parts[3] !== 'src' || parts[4] !== 'index.ts') continue;
      const runtimeDir = `runtime/${parts[1]}`;
      const layout = layoutFromRuntimeDir(resolvedHome, runtimeDir);
      if (layout) {
        let layoutEntry = path.resolve(layout.entry);
        try {
          layoutEntry = realpathSync(layout.entry);
        } catch {
          /* keep lexical entry */
        }
        if (layoutEntry === path.resolve(resolvedEntry)) {
          return descriptorFromLayout(layout, resolvedHome);
        }
      }
    }
  }
  return null;
}
