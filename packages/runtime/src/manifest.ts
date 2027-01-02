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
export const RELEASE_MARKER_FILE = '.hermit-release.json';
export const DEPS_MARKER_FILE = '.hermit-deps.json';
export const NODE_MARKER_FILE = '.hermit-node.json';
export const RUNTIME_FORMAT = 1;
export const RELEASE_MANIFEST_VERSION = 1;

/** Content-addressed build key format shared by every manifest/marker schema. */
export const KEY_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
const NODE_KEY_PATTERN = /^node-[A-Za-z0-9._-]+$/;
const NODE_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/;
const PLATFORM_SEGMENT_PATTERN = /^[A-Za-z0-9]+$/;
/** Archive-root files that are wrappers/metadata, never part of the runtime build. */
export const RUNTIME_ARCHIVE_ROOT_FILES = ['hermit', 'hermit.cmd', 'VERSION', 'SHA256SUMS'] as const;
const ARCHIVE_ROOT_EXCLUDE = new Set<string>(RUNTIME_ARCHIVE_ROOT_FILES);

export type RuntimeLauncher = 'electron' | 'node';

/** Role-scoped build keys (F4a) plus the legacy release-level key. */
export interface RoleBuildKeys {
  supervisorBuildKey: string;
  apiBuildKey: string;
  webBuildKey: string;
  runnerBuildKey: string;
  releaseBuildKey: string;
}

export interface StageManifest {
  format: 1;
  depsKey: string;
  buildKey: string;
  /** ISO stage build time; not part of the content hash (format stays 1). */
  builtAt?: string;
  /** Version from desktop/package.json (the single version identity source). */
  version?: string;
  /** Present when the stage bundles a Node runtime (`node/`). */
  launcher?: RuntimeLauncher;
  nodeKey?: string;
  nodeVersion?: string;
  /** Present when the stage was computed with the role layout switch on (F4a). */
  roleKeys?: RoleBuildKeys;
}

/** `<stage>/node/.hermit-node.json` or `<home>/runtime/node/<nodeKey>/.hermit-node.json`. */
export interface NodeRuntimeMarker {
  format: 1;
  nodeKey: string;
  nodeVersion: string;
  platform: string;
  arch: string;
}

/**
 * Deterministic shared-runtime key. The same formula is used by stage
 * packaging, `.hermit-stage.json`/manifest validation, runtime copying and GC.
 */
export function nodeKeyFor(nodeVersion: string, platform: string, arch: string): string {
  return `node-${nodeVersion}-${platform}-${arch}`;
}

/** Binary path relative to a Node runtime directory. */
export function nodeBinaryPath(platform: string): string {
  return platform === 'win32' ? 'node.exe' : 'bin/node';
}

function safeDirSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._@-]+/g, '_');
}

/** Published anchor directory name: `runtime/<name>` (same formula as legacy `runtimeDirName`). */
export function releaseDirName(buildId: string, platform: string, arch: string, releaseBuildKey: string): string {
  return `${safeDirSegment(buildId)}-${platform}-${arch}-${releaseBuildKey}`;
}

/** API role directory name under `runtime/api/` (carries `releaseBuildKey` so every release is unique). */
export function apiDirName(
  buildId: string,
  platform: string,
  arch: string,
  apiBuildKey: string,
  releaseBuildKey: string,
): string {
  return `${safeDirSegment(buildId)}-${platform}-${arch}-${apiBuildKey}-${releaseBuildKey}`;
}

/** Web role directory name under `runtime/web/`. */
export function webDirName(webBuildKey: string): string {
  return webBuildKey;
}

/** Runner role directory name under `runtime/runner/`. */
export function runnerDirName(buildId: string, platform: string, arch: string, runnerBuildKey: string): string {
  return `${safeDirSegment(buildId)}-${platform}-${arch}-${runnerBuildKey}`;
}

export type RolePathClass = 'supervisor' | 'api' | 'web' | 'runner' | 'api+runner' | 'shared' | 'unused' | 'exclude';

/**
 * `server/src` role membership is derived from the real runtime import
 * closures: Supervisor = `index.ts` (supervisor dispatch branch) closure, API =
 * `roles/api-main.ts` closure, Runner = `roles/runner-main.ts` closure, and
 * modules loaded by both Supervisor and API are `shared` (they also feed the
 * runner key). Modules under `server/src/cli`, tests and modules no role
 * process imports are `unused` and only affect the release-level key.
 *
 * The tables below are the checked-in snapshot of that closure; the guard test
 * in `tests/unit/runtimeKeys.test.ts` rebuilds the import graph from the real
 * `server/src` tree and fails on any drift. Unknown/unlisted files are
 * `unused` rather than conservatively shared: a module no role process imports
 * must not change any role key.
 */
export const SERVER_SRC_ROLE_DIRS: Readonly<Record<string, RolePathClass>> = Object.freeze({
  agent: 'api',
  claude: 'api',
  cli: 'unused',
  codex: 'api',
  costs: 'api',
  extensions: 'api',
  http: 'api',
  ipc: 'shared',
  logging: 'shared',
  observability: 'api',
  process: 'shared',
  'read-model': 'api',
  remote: 'shared',
  roles: 'api',
  runner: 'api',
  'runner-rpc': 'unused',
  search: 'api',
  security: 'shared',
  state: 'api',
  supervisor: 'supervisor',
  terminal: 'api',
  transcript: 'api',
  usage: 'api',
  ws: 'api',
});

/** Top-level files under `server/src` and the role key set they feed. */
export const SERVER_SRC_ROLE_FILES: Readonly<Record<string, RolePathClass>> = Object.freeze({
  'index.ts': 'supervisor',
  'server-boot.ts': 'api',
  'bootstrap.ts': 'shared',
  'coded-error.ts': 'shared',
  'config.ts': 'shared',
  'entry-plan.ts': 'shared',
  'feature-flags.ts': 'shared',
  'json-guards.ts': 'shared',
  'protocol-flag.ts': 'shared',
  'time.ts': 'shared',
});

/** Per-file exceptions to `SERVER_SRC_ROLE_DIRS` (keys relative to `server/src/`). */
const SERVER_SRC_ROLE_OVERRIDES: Readonly<Record<string, RolePathClass>> = Object.freeze({
  'agent/control-fork.ts': 'unused',
  'agent/feature-contract.ts': 'unused',
  'agent/harness.ts': 'unused',
  'agent/subagents.ts': 'unused',
  'agent/task-source.ts': 'unused',
  'agent/transcript.ts': 'unused',
  'agent/turn-pulse.ts': 'unused',
  'costs/bench/budget.ts': 'unused',
  'costs/bench/bytes.ts': 'unused',
  'costs/bench/fixture.ts': 'unused',
  'costs/store/ipc.ts': 'unused',
  'costs/types.ts': 'unused',
  'extensions/icons.ts': 'shared',
  'http/attachment-signature.ts': 'shared',
  'http/auth.ts': 'shared',
  'http/errors.ts': 'shared',
  'http/file-image-url.ts': 'shared',
  'http/remote.ts': 'shared',
  'ipc/client.ts': 'api+runner',
  'ipc/server.ts': 'supervisor',
  'logging/client-log.ts': 'api',
  'logging/connection-log.ts': 'api',
  'logging/diagnostics-export.ts': 'api',
  'process/claude-spawn.ts': 'api',
  'process/command-runner.ts': 'api',
  'process/command.ts': 'unused',
  'process/executable.ts': 'api',
  'process/registry.ts': 'api',
  'read-model/bench/budget.ts': 'unused',
  'read-model/bench/fixture.ts': 'unused',
  'roles/supervised-runner.ts': 'runner',
  'runner/export-legacy.ts': 'unused',
  'runner/flag.ts': 'api+runner',
  'runner/generation.ts': 'api+runner',
  'runner/paths.ts': 'api+runner',
  'state/attachments.ts': 'shared',
  'state/audit.ts': 'shared',
  'state/devices.ts': 'shared',
  'state/instance.ts': 'shared',
  'state/public-access.ts': 'shared',
  'state/runtime-marker.ts': 'shared',
  'state/stop-marker.ts': 'shared',
  'state/ws-tickets.ts': 'shared',
  'supervisor/api-lifecycle.ts': 'shared',
  'supervisor/flag.ts': 'shared',
  'supervisor/role-keys.ts': 'shared',
  'supervisor/runner-spawn.ts': 'runner',
  'supervisor/runners.ts': 'unused',
  'supervisor/schema.ts': 'shared',
  'supervisor/state.ts': 'shared',
  'supervisor/write-lease.ts': 'shared',
  'supervisor/writer-gate.ts': 'shared',
  'transcript/export-job.ts': 'unused',
  'ws/hub-tail-test-harness.ts': 'unused',
});

/**
 * Classify a stage-root-relative path into the role build key(s) it feeds.
 * Paths use `/` separators on every platform; backslashes are normalized.
 */
export function classifyRolePath(relativePath: string): RolePathClass {
  const rel = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (rel === '') return 'unused';
  const parts = rel.split('/');
  const top = parts[0] ?? '';
  if (
    parts.length === 1 &&
    (rel === STAGE_MANIFEST_FILE ||
      rel === RUNTIME_MARKER_FILE ||
      rel === RELEASE_MARKER_FILE ||
      ARCHIVE_ROOT_EXCLUDE.has(rel))
  ) {
    return 'exclude';
  }
  if (top === 'node') return 'exclude';
  if (top === 'web') return 'web';
  if (top === 'packages') return parts[1] === 'web-shell' ? 'web' : 'unused';
  if (top !== 'server') return 'unused';
  if (rel === 'server/node_modules/@hermit/web-shell' || rel.startsWith('server/node_modules/@hermit/web-shell/')) {
    return 'web';
  }
  if (rel === 'server/node_modules' || rel.startsWith('server/node_modules/')) return 'exclude';
  if (!rel.startsWith('server/src/')) return 'shared';
  const rest = rel.slice('server/src/'.length);
  if (rest === 'roles/runner-main.ts') return 'runner';
  const baseName = rest.slice(rest.lastIndexOf('/') + 1);
  if (!/\.[A-Za-z0-9]+$/.test(baseName)) {
    return SERVER_SRC_ROLE_DIRS[rest.split('/')[0] ?? ''] ?? 'unused';
  }
  if (/\.test\.(?:ts|mjs|js)$/.test(rest)) return 'unused';
  if (!/\.(?:ts|mjs|js)$/.test(rest)) return 'unused';
  const override = SERVER_SRC_ROLE_OVERRIDES[rest];
  if (override) return override;
  if (!rest.includes('/')) return SERVER_SRC_ROLE_FILES[rest] ?? 'unused';
  const dirClass = SERVER_SRC_ROLE_DIRS[rest.split('/')[0] ?? ''];
  return dirClass ?? 'unused';
}

const ROLE_PATH_HASHES: Readonly<Record<RolePathClass, readonly ('supervisor' | 'api' | 'web' | 'runner')[]>> = {
  supervisor: ['supervisor'],
  api: ['api'],
  web: ['web'],
  runner: ['runner'],
  'api+runner': ['api', 'runner'],
  shared: ['supervisor', 'api', 'runner'],
  unused: [],
  exclude: [],
};

/**
 * Role-scoped hashes: each role sees only its own module set plus shared
 * server modules, and supervisor/api/runner fold in depsKey/nodeKey exactly
 * like the legacy buildKey. webBuildKey depends on web static inputs only.
 */
function hashRoleTrees(stageRoot: string, meta: string): Omit<RoleBuildKeys, 'releaseBuildKey'> {
  const hashes = {
    supervisor: createHash('sha256').update(meta),
    api: createHash('sha256').update(meta),
    web: createHash('sha256'),
    runner: createHash('sha256').update(meta),
  };
  const excludedRootEntries = new Set<string>([
    STAGE_MANIFEST_FILE,
    RUNTIME_MARKER_FILE,
    RELEASE_MARKER_FILE,
    'node',
    ...ARCHIVE_ROOT_EXCLUDE,
  ]);
  const visit = (relativeDir: string): void => {
    const dir = relativeDir ? path.join(stageRoot, relativeDir) : stageRoot;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!relativeDir && excludedRootEntries.has(entry.name)) continue;
      const rel = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      if (rel === 'server/node_modules') continue;
      const targetNames = ROLE_PATH_HASHES[classifyRolePath(rel)];
      const full = path.join(dir, entry.name);
      const stats = lstatSync(full);
      if (stats.isSymbolicLink()) {
        if (targetNames.length === 0) continue;
        const line = `l:${rel}:${normalizedLinkTarget(stageRoot, full, readlinkSync(full))}\n`;
        for (const name of targetNames) hashes[name].update(line);
      } else if (stats.isDirectory()) {
        if (targetNames.length === 0) continue;
        const line = `d:${rel}\n`;
        for (const name of targetNames) hashes[name].update(line);
        visit(rel);
      } else if (stats.isFile()) {
        if (targetNames.length === 0) continue;
        const line = `f:${rel}:${stats.size}:${stats.mode & 0o777}\n`;
        for (const name of targetNames) hashes[name].update(line);
        hashFileContentInto(
          targetNames.map((name) => hashes[name]),
          full,
        );
        for (const name of targetNames) hashes[name].update('\n');
      }
    }
  };
  visit('');
  // The shared web-shell package ships inside server/node_modules; it is a
  // web static input (CSP/static serving rules), not an opaque server dep.
  const stagedWebShell = path.join(stageRoot, 'server', 'node_modules', '@hermit', 'web-shell');
  hashTreeContent(hashes.web, stagedWebShell, { prefix: '@hermit/web-shell/' });
  return {
    supervisorBuildKey: hashes.supervisor.digest('hex').slice(0, 24),
    apiBuildKey: hashes.api.digest('hex').slice(0, 24),
    webBuildKey: hashes.web.digest('hex').slice(0, 24),
    runnerBuildKey: hashes.runner.digest('hex').slice(0, 24),
  };
}

export function parseNodeMarker(value: unknown): NodeRuntimeMarker | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.format !== RUNTIME_FORMAT) return null;
  if (typeof record.nodeKey !== 'string' || !NODE_KEY_PATTERN.test(record.nodeKey)) return null;
  if (typeof record.nodeVersion !== 'string' || !NODE_VERSION_PATTERN.test(record.nodeVersion)) return null;
  if (record.platform !== 'darwin' && record.platform !== 'linux' && record.platform !== 'win32') return null;
  if (record.arch !== 'arm64' && record.arch !== 'x64') return null;
  return {
    format: RUNTIME_FORMAT,
    nodeKey: record.nodeKey,
    nodeVersion: record.nodeVersion,
    platform: record.platform,
    arch: record.arch,
  };
}

export function readNodeMarker(directory: string): NodeRuntimeMarker | null {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path.join(directory, NODE_MARKER_FILE), 'utf8'));
  } catch {
    return null;
  }
  return parseNodeMarker(value);
}

/** Legacy whole-tree marker (build anchor / pre-F4a build directory). */
export interface LegacyRuntimeMarker {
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

export type RoleDirName = 'api' | 'web' | 'runner';

export interface ApiRuntimeMarker {
  format: 1;
  role: 'api';
  apiBuildKey: string;
  depsKey: string;
  nodeKey: string;
  buildId: string;
  appVersion: string;
  builtAt: string;
  releaseBuildKey: string;
  platform: string;
  arch: string;
  nodeVersion?: string;
}

export interface WebRuntimeMarker {
  format: 1;
  role: 'web';
  webBuildKey: string;
  buildId: string;
  appVersion: string;
  builtAt: string;
  releaseBuildKey: string;
  platform?: string;
  arch?: string;
}

export interface RunnerRuntimeMarker {
  format: 1;
  role: 'runner';
  runnerBuildKey: string;
  depsKey: string;
  nodeKey: string;
  buildId: string;
  appVersion: string;
  builtAt: string;
  releaseBuildKey: string;
  platform: string;
  arch: string;
  nodeVersion?: string;
}

export type RoleRuntimeMarker = ApiRuntimeMarker | WebRuntimeMarker | RunnerRuntimeMarker;

/** Any `.hermit-runtime.json` value: legacy (no `role`) or a role marker. */
export type RuntimeMarker = LegacyRuntimeMarker | RoleRuntimeMarker;

/** `.hermit-release.json` beside the anchor's legacy `.hermit-runtime.json`. */
export interface ReleaseManifest {
  version: 1;
  releaseBuildKey: string;
  buildId: string;
  appVersion: string;
  builtAt: string;
  platform: string;
  arch: string;
  supervisorBuildKey: string;
  apiBuildKey: string;
  webBuildKey: string;
  runnerBuildKey: string;
  dirs: {
    api: string;
    web: string;
    runner: string | null;
  };
  depsKey: string;
  nodeKey: string;
}

/** Descriptor of one role build directory derived from its role marker. */
export interface RoleLayout {
  role: RoleDirName;
  /** Role directory relative to `runtime/` (`api/<dir>`, `web/<key>`, `runner/<dir>`). */
  runtimeDir: string;
  /** Role build key: `apiBuildKey`, `webBuildKey` or `runnerBuildKey`. */
  buildKey: string;
  releaseBuildKey: string;
  buildId: string;
  appVersion: string;
  builtAt: string;
  depsKey?: string;
  nodeKey?: string;
  platform?: string;
  arch?: string;
}

export function isLegacyRuntimeMarker(marker: RuntimeMarker): marker is LegacyRuntimeMarker {
  return !('role' in marker);
}

export function isRoleRuntimeMarker(marker: RuntimeMarker): marker is RoleRuntimeMarker {
  return 'role' in marker;
}

type PathApi = Pick<typeof path, 'resolve' | 'relative' | 'dirname' | 'isAbsolute' | 'sep'>;

function hashFileContentInto(hashes: readonly Hash[], file: string): void {
  const fd = openSync(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(1 << 20);
    let read = readSync(fd, buffer, 0, buffer.length, null);
    while (read > 0) {
      const chunk = buffer.subarray(0, read);
      for (const hash of hashes) hash.update(chunk);
      read = readSync(fd, buffer, 0, buffer.length, null);
    }
  } finally {
    closeSync(fd);
  }
}

function hashFileContent(hash: Hash, file: string): void {
  hashFileContentInto([hash], file);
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
  version?: string;
  launcher?: RuntimeLauncher;
  nodeKey?: string;
  nodeVersion?: string;
  /** F4a role layout switch; false/absent keeps the exact legacy output shape. */
  roleLayout?: boolean;
}): StageManifest {
  const { stageRoot, targetPlatform, targetArch, builtAt, version } = options;
  const marker = readNodeMarker(path.join(stageRoot, 'node'));
  if (marker && (marker.platform !== targetPlatform || marker.arch !== targetArch)) {
    throw new Error(
      `node marker 与目标平台不一致: ${marker.platform}-${marker.arch} / ${targetPlatform}-${targetArch}`,
    );
  }
  const nodeKey = options.nodeKey ?? marker?.nodeKey;
  const nodeVersion = options.nodeVersion ?? marker?.nodeVersion;
  if (nodeKey && !NODE_KEY_PATTERN.test(nodeKey)) {
    throw new Error(`无效的 nodeKey: ${nodeKey}`);
  }
  if (nodeVersion && !NODE_VERSION_PATTERN.test(nodeVersion)) {
    throw new Error(`无效的 nodeVersion: ${nodeVersion}`);
  }
  if (nodeKey && (!nodeVersion || !nodeKey.startsWith(`node-${nodeVersion}-`))) {
    throw new Error(`nodeKey 与 nodeVersion 不一致: ${nodeKey} / ${nodeVersion ?? ''}`);
  }
  if (options.launcher === 'node' && !nodeKey) {
    throw new Error('launcher=node 需要 nodeKey');
  }
  const depsHash = createHash('sha256');
  depsHash.update(`${targetPlatform}-${targetArch}\0`);
  hashTreeContent(depsHash, path.join(stageRoot, 'server', 'node_modules'));
  const depsKey = depsHash.digest('hex').slice(0, 24);
  const buildMeta = nodeKey
    ? `${targetPlatform}-${targetArch}\0${depsKey}\0${nodeKey}\0`
    : `${targetPlatform}-${targetArch}\0${depsKey}\0`;
  const buildHash = createHash('sha256');
  buildHash.update(buildMeta);
  const exclude = new Set(['server/node_modules', STAGE_MANIFEST_FILE, RUNTIME_MARKER_FILE, RELEASE_MARKER_FILE]);
  if (nodeKey) {
    // The Node runtime is content-addressed by nodeKey (version/platform/arch):
    // hashing the binary itself would be slow and platform-dependent.
    exclude.add('node');
    for (const name of ARCHIVE_ROOT_EXCLUDE) exclude.add(name);
  }
  hashTreeContent(buildHash, stageRoot, { exclude });
  const buildKey = buildHash.digest('hex').slice(0, 24);
  const timestamp =
    typeof builtAt === 'string' && builtAt.length > 0 && !Number.isNaN(Date.parse(builtAt)) ? builtAt : undefined;
  const roleKeys: RoleBuildKeys | undefined = options.roleLayout
    ? { ...hashRoleTrees(stageRoot, buildMeta), releaseBuildKey: buildKey }
    : undefined;
  return {
    format: 1,
    depsKey,
    buildKey,
    ...(timestamp ? { builtAt: timestamp } : {}),
    ...(typeof version === 'string' && version.length > 0 ? { version } : {}),
    ...(nodeKey
      ? { launcher: 'node' as const, nodeKey, ...(nodeVersion ? { nodeVersion } : {}) }
      : options.launcher
        ? { launcher: options.launcher }
        : {}),
    ...(roleKeys ? { roleKeys } : {}),
  };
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
  const marker = readNodeMarker(path.join(stageRoot, 'node'));
  const exclude = new Set(['server/node_modules', STAGE_MANIFEST_FILE, RUNTIME_MARKER_FILE]);
  if (marker) {
    exclude.add('node');
    for (const name of ARCHIVE_ROOT_EXCLUDE) exclude.add(name);
  }
  const buildHash = createHash('sha256');
  hashFileTree(buildHash, stageRoot, { exclude, content: true });
  const depsHash = createHash('sha256');
  hashFileTree(depsHash, path.join(stageRoot, 'server', 'node_modules'), {
    exclude: new Set(),
    content: false,
  });
  const depsKey = shortDigest(createHash('sha256').update(`${platform}-${arch}\0`).update(depsHash.digest('hex')));
  const buildKey = shortDigest(
    createHash('sha256')
      .update(marker ? `${platform}-${arch}\0${depsKey}\0${marker.nodeKey}\0` : `${platform}-${arch}\0${depsKey}\0`)
      .update(buildHash.digest('hex')),
  );
  return {
    format: RUNTIME_FORMAT,
    depsKey,
    buildKey,
    ...(marker ? { launcher: 'node' as const, nodeKey: marker.nodeKey, nodeVersion: marker.nodeVersion } : {}),
  };
}

function validTimestamp(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && !Number.isNaN(Date.parse(value)) ? value : undefined;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validKey(value: unknown): value is string {
  return typeof value === 'string' && KEY_PATTERN.test(value);
}

function validPlatformSegment(value: unknown): value is string {
  return typeof value === 'string' && PLATFORM_SEGMENT_PATTERN.test(value);
}

function parseRoleBuildKeys(value: unknown, releaseBuildKey: string): RoleBuildKeys | null {
  if (!isRecord(value)) return null;
  for (const field of ['supervisorBuildKey', 'apiBuildKey', 'webBuildKey', 'runnerBuildKey', 'releaseBuildKey']) {
    if (!validKey(value[field])) return null;
  }
  if (value.releaseBuildKey !== releaseBuildKey) return null;
  return {
    supervisorBuildKey: value.supervisorBuildKey as string,
    apiBuildKey: value.apiBuildKey as string,
    webBuildKey: value.webBuildKey as string,
    runnerBuildKey: value.runnerBuildKey as string,
    releaseBuildKey: value.releaseBuildKey as string,
  };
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
  let version: string | undefined;
  if (record.version !== undefined) {
    if (typeof record.version !== 'string' || !NODE_VERSION_PATTERN.test(record.version)) return null;
    version = record.version;
  }
  const hasNode = record.launcher !== undefined || record.nodeKey !== undefined || record.nodeVersion !== undefined;
  let nodeKey: string | undefined;
  let nodeVersion: string | undefined;
  if (hasNode) {
    if (record.launcher !== 'node') return null;
    if (typeof record.nodeKey !== 'string' || !NODE_KEY_PATTERN.test(record.nodeKey)) return null;
    if (typeof record.nodeVersion !== 'string' || !NODE_VERSION_PATTERN.test(record.nodeVersion)) return null;
    if (!record.nodeKey.startsWith(`node-${record.nodeVersion}-`)) return null;
    nodeKey = record.nodeKey;
    nodeVersion = record.nodeVersion;
  }
  let roleKeys: RoleBuildKeys | undefined;
  if (record.roleKeys !== undefined) {
    const parsedRoleKeys = parseRoleBuildKeys(record.roleKeys, record.buildKey);
    if (!parsedRoleKeys) return null;
    roleKeys = parsedRoleKeys;
  }
  return {
    format: RUNTIME_FORMAT,
    depsKey: record.depsKey,
    buildKey: record.buildKey,
    ...(builtAt ? { builtAt } : {}),
    ...(version ? { version } : {}),
    ...(nodeKey ? { launcher: 'node' as const, nodeKey, nodeVersion: nodeVersion as string } : {}),
    ...(roleKeys ? { roleKeys } : {}),
  };
}

function parseLegacyRuntimeMarker(record: Record<string, unknown>): LegacyRuntimeMarker | null {
  if (typeof record.buildKey !== 'string' || !KEY_PATTERN.test(record.buildKey)) return null;
  if (typeof record.depsKey !== 'string' || !KEY_PATTERN.test(record.depsKey)) return null;
  if (record.buildId !== undefined && !nonEmptyString(record.buildId)) return null;
  if (record.platform !== undefined && !nonEmptyString(record.platform)) return null;
  if (record.arch !== undefined && !nonEmptyString(record.arch)) return null;
  if (record.builtAt !== undefined && validTimestamp(record.builtAt) === undefined) return null;
  if (record.launcher !== undefined && record.launcher !== 'electron' && record.launcher !== 'node') return null;
  if (record.nodeKey !== undefined && (typeof record.nodeKey !== 'string' || !NODE_KEY_PATTERN.test(record.nodeKey))) {
    return null;
  }
  if (
    record.nodeVersion !== undefined &&
    (typeof record.nodeVersion !== 'string' || !NODE_VERSION_PATTERN.test(record.nodeVersion))
  ) {
    return null;
  }
  if (record.launcher === 'node') {
    if (typeof record.nodeKey !== 'string' || typeof record.nodeVersion !== 'string') return null;
    if (!record.nodeKey.startsWith(`node-${record.nodeVersion}-`)) return null;
  } else if (record.nodeKey !== undefined || record.nodeVersion !== undefined) {
    return null;
  }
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

function parseRoleRuntimeMarker(record: Record<string, unknown>): RoleRuntimeMarker | null {
  const role = record.role;
  if (role !== 'api' && role !== 'web' && role !== 'runner') return null;
  if (!nonEmptyString(record.buildId)) return null;
  if (!nonEmptyString(record.appVersion)) return null;
  const builtAt = validTimestamp(record.builtAt);
  if (!builtAt) return null;
  if (!validKey(record.releaseBuildKey)) return null;
  const releaseBuildKey = record.releaseBuildKey;
  if (role === 'web') {
    if (!validKey(record.webBuildKey)) return null;
    if (record.platform !== undefined && !validPlatformSegment(record.platform)) return null;
    if (record.arch !== undefined && !validPlatformSegment(record.arch)) return null;
    return {
      format: RUNTIME_FORMAT,
      role: 'web',
      webBuildKey: record.webBuildKey,
      buildId: record.buildId,
      appVersion: record.appVersion,
      builtAt,
      releaseBuildKey,
      ...(typeof record.platform === 'string' ? { platform: record.platform } : {}),
      ...(typeof record.arch === 'string' ? { arch: record.arch } : {}),
    };
  }
  const roleKey = role === 'api' ? record.apiBuildKey : record.runnerBuildKey;
  if (!validKey(roleKey)) return null;
  if (!validKey(record.depsKey)) return null;
  if (typeof record.nodeKey !== 'string' || !NODE_KEY_PATTERN.test(record.nodeKey)) return null;
  if (!validPlatformSegment(record.platform) || !validPlatformSegment(record.arch)) return null;
  let nodeVersion: string | undefined;
  if (record.nodeVersion !== undefined) {
    if (typeof record.nodeVersion !== 'string' || !NODE_VERSION_PATTERN.test(record.nodeVersion)) return null;
    if (!record.nodeKey.startsWith(`node-${record.nodeVersion}-`)) return null;
    nodeVersion = record.nodeVersion;
  }
  const common = {
    format: RUNTIME_FORMAT as 1,
    buildId: record.buildId,
    appVersion: record.appVersion,
    builtAt,
    releaseBuildKey,
    depsKey: record.depsKey,
    nodeKey: record.nodeKey,
    platform: record.platform,
    arch: record.arch,
    ...(nodeVersion ? { nodeVersion } : {}),
  };
  return role === 'api'
    ? { ...common, role: 'api', apiBuildKey: roleKey }
    : { ...common, role: 'runner', runnerBuildKey: roleKey };
}

/**
 * Validate a parsed `<buildDir>/.hermit-runtime.json` value.
 * A marker without `role` is a legacy whole-tree marker; role markers carry
 * their role key plus the release identity fields.
 */
export function parseRuntimeMarker(value: unknown): RuntimeMarker | null {
  if (!isRecord(value)) return null;
  if (value.format !== RUNTIME_FORMAT) return null;
  if (value.role !== undefined) return parseRoleRuntimeMarker(value);
  return parseLegacyRuntimeMarker(value);
}

/** Validate a role marker and require the expected role; other roles/legacy read as null. */
export function parseRoleMarker<K extends RoleDirName>(
  value: unknown,
  expectedRole: K,
): Extract<RoleRuntimeMarker, { role: K }> | null {
  const marker = parseRuntimeMarker(value);
  if (!marker || isLegacyRuntimeMarker(marker) || marker.role !== expectedRole) return null;
  return marker as Extract<RoleRuntimeMarker, { role: K }>;
}

/** Read and validate `<buildDir>/.hermit-runtime.json`; corrupt reads as null. */
export function readRuntimeMarker(buildDir: string): RuntimeMarker | null {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path.join(buildDir, RUNTIME_MARKER_FILE), 'utf8'));
  } catch {
    return null;
  }
  return parseRuntimeMarker(value);
}

export interface CreateReleaseManifestInput {
  buildId: string;
  appVersion: string;
  builtAt: string;
  platform: string;
  arch: string;
  roleKeys: RoleBuildKeys;
  depsKey: string;
  nodeKey: string;
  /** Whether the stage carries a runner role entry (`server/src/roles/runner-main.ts`). */
  runnerPresent: boolean;
}

/**
 * Derive the release anchor manifest from role build keys and stage identity.
 * Returns null when any required field is missing or invalid; the caller turns
 * that into a stable manifest error.
 */
export function createReleaseManifest(input: CreateReleaseManifestInput): ReleaseManifest | null {
  if (!nonEmptyString(input.buildId) || !nonEmptyString(input.appVersion)) return null;
  const builtAt = validTimestamp(input.builtAt);
  if (!builtAt) return null;
  if (!validPlatformSegment(input.platform) || !validPlatformSegment(input.arch)) return null;
  const keys = input.roleKeys;
  if (!isRecord(keys)) return null;
  for (const field of ['supervisorBuildKey', 'apiBuildKey', 'webBuildKey', 'runnerBuildKey', 'releaseBuildKey']) {
    if (!validKey(keys[field])) return null;
  }
  if (!validKey(input.depsKey)) return null;
  if (typeof input.nodeKey !== 'string' || !NODE_KEY_PATTERN.test(input.nodeKey)) return null;
  const platform = input.platform;
  const arch = input.arch;
  return {
    version: RELEASE_MANIFEST_VERSION,
    releaseBuildKey: keys.releaseBuildKey,
    buildId: input.buildId,
    appVersion: input.appVersion,
    builtAt,
    platform,
    arch,
    supervisorBuildKey: keys.supervisorBuildKey,
    apiBuildKey: keys.apiBuildKey,
    webBuildKey: keys.webBuildKey,
    runnerBuildKey: keys.runnerBuildKey,
    dirs: {
      api: `api/${apiDirName(input.buildId, platform, arch, keys.apiBuildKey, keys.releaseBuildKey)}`,
      web: `web/${webDirName(keys.webBuildKey)}`,
      runner: input.runnerPresent
        ? `runner/${runnerDirName(input.buildId, platform, arch, keys.runnerBuildKey)}`
        : null,
    },
    depsKey: input.depsKey,
    nodeKey: input.nodeKey,
  };
}

/** Field-for-field equality of two already-normalized release manifests. */
export function releaseManifestsEqual(a: ReleaseManifest, b: ReleaseManifest): boolean {
  return (
    a.version === b.version &&
    a.releaseBuildKey === b.releaseBuildKey &&
    a.buildId === b.buildId &&
    a.appVersion === b.appVersion &&
    a.builtAt === b.builtAt &&
    a.platform === b.platform &&
    a.arch === b.arch &&
    a.supervisorBuildKey === b.supervisorBuildKey &&
    a.apiBuildKey === b.apiBuildKey &&
    a.webBuildKey === b.webBuildKey &&
    a.runnerBuildKey === b.runnerBuildKey &&
    a.dirs.api === b.dirs.api &&
    a.dirs.web === b.dirs.web &&
    a.dirs.runner === b.dirs.runner &&
    a.depsKey === b.depsKey &&
    a.nodeKey === b.nodeKey
  );
}

/**
 * Validate `.hermit-release.json` (written once per release anchor).
 * `options.expectedDirName` additionally ties the anchor directory name to
 * `<safeBuildId>-<platform>-<arch>-<releaseBuildKey>`.
 */
export function parseReleaseManifest(
  value: unknown,
  options: { expectedDirName?: string } = {},
): ReleaseManifest | null {
  if (!isRecord(value)) return null;
  if (value.version !== RELEASE_MANIFEST_VERSION) return null;
  if (!validKey(value.releaseBuildKey)) return null;
  if (!validKey(value.supervisorBuildKey)) return null;
  if (!validKey(value.apiBuildKey)) return null;
  if (!validKey(value.webBuildKey)) return null;
  if (!validKey(value.runnerBuildKey)) return null;
  if (!validKey(value.depsKey)) return null;
  if (typeof value.nodeKey !== 'string' || !NODE_KEY_PATTERN.test(value.nodeKey)) return null;
  if (!nonEmptyString(value.buildId)) return null;
  if (!nonEmptyString(value.appVersion)) return null;
  const builtAt = validTimestamp(value.builtAt);
  if (!builtAt) return null;
  if (!validPlatformSegment(value.platform) || !validPlatformSegment(value.arch)) return null;
  const platform = value.platform;
  const arch = value.arch;
  if (options.expectedDirName !== undefined) {
    const expectedDir = releaseDirName(value.buildId, platform, arch, value.releaseBuildKey);
    if (options.expectedDirName !== expectedDir) return null;
  }
  if (!isRecord(value.dirs)) return null;
  const dirs = value.dirs;
  const expectedApi = `api/${apiDirName(value.buildId, platform, arch, value.apiBuildKey, value.releaseBuildKey)}`;
  if (dirs.api !== expectedApi) return null;
  const expectedWeb = `web/${webDirName(value.webBuildKey)}`;
  if (dirs.web !== expectedWeb) return null;
  let runnerDir: string | null;
  if (dirs.runner === null) {
    runnerDir = null;
  } else if (typeof dirs.runner === 'string') {
    const expectedRunner = `runner/${runnerDirName(value.buildId, platform, arch, value.runnerBuildKey)}`;
    if (dirs.runner !== expectedRunner) return null;
    runnerDir = dirs.runner;
  } else {
    return null;
  }
  return {
    version: RELEASE_MANIFEST_VERSION,
    releaseBuildKey: value.releaseBuildKey,
    buildId: value.buildId,
    appVersion: value.appVersion,
    builtAt,
    platform,
    arch,
    supervisorBuildKey: value.supervisorBuildKey,
    apiBuildKey: value.apiBuildKey,
    webBuildKey: value.webBuildKey,
    runnerBuildKey: value.runnerBuildKey,
    dirs: {
      api: expectedApi,
      web: expectedWeb,
      runner: runnerDir,
    },
    depsKey: value.depsKey,
    nodeKey: value.nodeKey,
  };
}

/** Read and validate `<releaseDir>/.hermit-release.json`; corrupt/mismatched reads as null. */
export function readReleaseManifest(releaseDir: string): ReleaseManifest | null {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path.join(releaseDir, RELEASE_MARKER_FILE), 'utf8'));
  } catch {
    return null;
  }
  return parseReleaseManifest(value, { expectedDirName: path.basename(path.resolve(releaseDir)) });
}

export function resolveStageManifest(
  stageRoot: string,
  platform: string = process.platform,
  arch: string = process.arch,
): StageManifest {
  return readStageManifest(stageRoot) ?? fallbackManifest(stageRoot, platform, arch);
}
