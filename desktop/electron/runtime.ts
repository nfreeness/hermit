import { createHash, type Hash } from 'node:crypto';
import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  type Dirent,
} from 'node:fs';
import path from 'node:path';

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
}

export interface RuntimeLayout {
  root: string;
  buildDir: string;
  serverDir: string;
  webDir: string;
  entry: string;
  buildKey: string;
  depsKey: string;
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
  return { format: RUNTIME_FORMAT, depsKey: record.depsKey, buildKey: record.buildKey };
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
  renameSync(tempDir, targetDir);
}

function tempSibling(targetDir: string): string {
  return path.join(
    path.dirname(targetDir),
    `.tmp-${path.basename(targetDir)}-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
  );
}

function ensureDeps(runtimeRoot: string, stageRoot: string, depsKey: string, platform: string): string {
  const depsDir = path.join(runtimeRoot, 'deps', depsKey);
  const ready = (): boolean =>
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
  if (ready()) return depsDir;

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

export function ensureRuntime(options: EnsureRuntimeOptions): RuntimeLayout {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const stageRoot = options.stageRoot;
  const sourceServer = path.join(stageRoot, 'server');
  const sourceEntry = path.join(sourceServer, 'src', 'index.ts');
  if (!existsSync(sourceEntry)) {
    throw new Error(`stage server entry missing: ${sourceEntry}`);
  }

  const manifest = resolveStageManifest(stageRoot, platform, arch);
  const runtimeRoot = path.join(options.home, 'runtime');
  const depsDir = ensureDeps(runtimeRoot, stageRoot, manifest.depsKey, platform);
  const name = `${safeName(options.buildId)}-${platform}-${arch}-${manifest.buildKey}`;
  const buildDir = path.join(runtimeRoot, name);
  const ready = (): boolean =>
    isDirectoryReady(buildDir, RUNTIME_MARKER_FILE, (value) => {
      if (!value || typeof value !== 'object') return false;
      const record = value as Record<string, unknown>;
      return (
        record.format === RUNTIME_FORMAT &&
        record.buildKey === manifest.buildKey &&
        record.depsKey === manifest.depsKey &&
        existsSync(path.join(buildDir, 'server', 'src', 'index.ts')) &&
        existsSync(path.join(buildDir, 'server', 'node_modules')) &&
        existsSync(path.join(buildDir, 'web', 'dist', 'index.html'))
      );
    });

  if (!ready()) {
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
        buildId: options.buildId,
        platform,
        arch,
      });
      publishDirectory(tempDir, buildDir, ready);
    } catch (error) {
      rmSync(tempDir, { recursive: true, force: true });
      throw error;
    }
  }

  return {
    root: runtimeRoot,
    buildDir,
    serverDir: path.join(buildDir, 'server'),
    webDir: path.join(buildDir, 'web', 'dist'),
    entry: path.join(buildDir, 'server', 'src', 'index.ts'),
    buildKey: manifest.buildKey,
    depsKey: manifest.depsKey,
  };
}

/** An explicit stage override (dev/acceptance) runs in place, as before. */
export function directStageLayout(stageServerDir: string, buildId: string): RuntimeLayout {
  const buildDir = path.dirname(stageServerDir);
  return {
    root: buildDir,
    buildDir,
    serverDir: stageServerDir,
    webDir: path.join(buildDir, 'web', 'dist'),
    entry: path.join(stageServerDir, 'src', 'index.ts'),
    buildKey: buildId,
    depsKey: '',
  };
}
