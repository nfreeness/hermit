import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHostAdapter } from '../../../packages/platform/src/host.ts';
import type { HostAdapter } from '../../../packages/platform/src/host.ts';
import type { ProcessSnapshot } from '../../../packages/platform/src/identity.ts';
import {
  DEPS_MARKER_FILE,
  NODE_MARKER_FILE,
  RELEASE_MARKER_FILE,
  RUNTIME_MARKER_FILE,
  apiDirName,
  createReleaseManifest,
  nodeBinaryPath,
  nodeKeyFor,
  releaseDirName,
  runnerDirName,
  webDirName,
  type ReleaseManifest,
  type RoleBuildKeys,
  type RoleDirName,
} from '../../../packages/runtime/src/manifest.ts';
import { createHostPaths } from '../../../packages/runtime/src/paths.ts';
import type { HostPaths } from '../../../packages/runtime/src/paths.ts';
import {
  runRuntimeGc,
  type RuntimeGcLog,
  type RuntimeGcOptions,
  type RuntimeGcSummary,
} from '../../../packages/runtime/src/gc.ts';
import { upgradeStatePath, writeUpgradeState } from '../../../packages/runtime/src/upgradeState.ts';
import type { UpgradeStateV1 } from '../../../packages/runtime/src/upgradePolicy.ts';

export const GC_DAY_MS = 24 * 60 * 60 * 1000;
export const GC_NOW = Date.UTC(2027, 0, 15, 12, 0, 0);
export const GC_OLD = new Date(GC_NOW - 30 * GC_DAY_MS);
export const GC_RECENT = new Date(GC_NOW - 60_000);
export const DEFAULT_NODE_VERSION = '24.24.0';
export const DEFAULT_NODE_KEY = nodeKeyFor(DEFAULT_NODE_VERSION, 'darwin', 'arm64');

export function safeBuildId(value: string): string {
  return value.replace(/[^A-Za-z0-9._@-]+/g, '_');
}

export function buildDirName(buildId: string, buildKey: string, platform = 'darwin', arch = 'arm64'): string {
  return `${safeBuildId(buildId)}-${platform}-${arch}-${buildKey}`;
}

function writeFile(file: string, content: string, mode?: number): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  if (mode !== undefined) chmodSync(file, mode);
}

function setOld(file: string, date: Date): void {
  utimesSync(file, date, date);
}

export interface FixtureBuild {
  name: string;
  dir: string;
  markerPath: string;
  marker: Record<string, unknown>;
}

export interface MakeBuildOptions {
  buildId?: string;
  buildKey?: string;
  depsKey?: string;
  platform?: string;
  arch?: string;
  nodeKey?: string | null;
  nodeVersion?: string;
  marker?: Record<string, unknown>;
  markerRaw?: string;
  omitMarker?: boolean;
  old?: boolean;
  mtime?: Date;
  markerMtime?: Date;
  structure?: boolean;
  extraSymlink?: { path: string; target: string };
}

export interface MakeDepsOptions {
  key: string;
  old?: boolean;
  markerRaw?: string;
  omitMarker?: boolean;
  structure?: boolean;
}

export interface MakeNodeOptions {
  key?: string;
  platform?: string;
  arch?: string;
  nodeVersion?: string;
  old?: boolean;
  markerRaw?: string;
  omitMarker?: boolean;
}

export interface FixtureLockOptions {
  owner?: { pid: number; startedAt: string; nonce: string } | Record<string, unknown>;
  raw?: string;
  mtime?: Date;
}

export const ROLE_KEYS: RoleBuildKeys = {
  supervisorBuildKey: 'supervisorKey0000000001',
  apiBuildKey: 'apiBuildKey000000001',
  webBuildKey: 'webBuildKey000000001',
  runnerBuildKey: 'runnerBuildKey0000001',
  releaseBuildKey: 'releaseBuildKey0000001',
};
export const DEFAULT_ROLE_DEPS_KEY = 'roleDepsKey00001';
export const DEFAULT_BUILT_AT = '2026-12-01T00:00:00.000Z';

export interface FixtureRoleDir {
  role: RoleDirName;
  /** Directory name under `runtime/<role>/`. */
  name: string;
  /** Relative to `runtime/`: `api/<name>`, `web/<key>`, `runner/<name>`. */
  relName: string;
  dir: string;
  markerPath: string;
  marker: Record<string, unknown>;
}

export interface FixtureRelease {
  keys: RoleBuildKeys;
  depsKey: string;
  nodeKey: string;
  nodeVersion: string;
  buildId: string;
  version: string;
  platform: string;
  arch: string;
  builtAt: string;
  manifest: ReleaseManifest;
  anchor?: FixtureBuild & { releasePath?: string };
  api?: FixtureRoleDir;
  web?: FixtureRoleDir;
  runner?: FixtureRoleDir;
}

export interface MakeRoleReleaseOptions {
  buildId?: string;
  version?: string;
  platform?: string;
  arch?: string;
  keys?: Partial<RoleBuildKeys>;
  releaseBuildKey?: string;
  apiBuildKey?: string;
  webBuildKey?: string;
  runnerBuildKey?: string;
  depsKey?: string;
  nodeKey?: string;
  nodeVersion?: string;
  anchorDepsKey?: string;
  anchorNodeKey?: string | null;
  old?: boolean;
  mtime?: Date;
  markerMtime?: Date;
  runnerPresent?: boolean;
  ensureRolesDeps?: boolean;
  ensureRolesNode?: boolean;
  roles?: RoleDirName[];
  anchor?: boolean;
  anchorStructure?: boolean;
  releaseManifest?: boolean;
  releaseManifestRaw?: string;
  apiStructure?: boolean;
  apiExtraSymlink?: { path: string; target: string };
  apiMarker?: Record<string, unknown>;
  apiMarkerRaw?: string;
  omitApiMarker?: boolean;
  webStructure?: boolean;
  webMarker?: Record<string, unknown>;
  webMarkerRaw?: string;
  omitWebMarker?: boolean;
  runnerStructure?: boolean;
  runnerExtraSymlink?: { path: string; target: string };
  runnerMarker?: Record<string, unknown>;
  runnerMarkerRaw?: string;
  omitRunnerMarker?: boolean;
}

export interface MakeRoleDepsOptions {
  key: string;
  old?: boolean;
  markerRaw?: string;
  omitMarker?: boolean;
}

export interface MakeRoleNodeOptions {
  key?: string;
  platform?: string;
  arch?: string;
  nodeVersion?: string;
  old?: boolean;
  markerRaw?: string;
  omitMarker?: boolean;
}

export interface MakeGenerationOptions {
  outbox?: string | null;
  interrupted?: unknown;
  old?: boolean;
  mtime?: Date;
}

export interface GcFixture {
  root: string;
  home: string;
  runtimeRoot: string;
  paths: HostPaths;
  host: HostAdapter;
  logs: Array<{ msg: string; data?: Record<string, unknown> }>;
  setSnapshot(snapshot: ProcessSnapshot | null): void;
  setSnapshotFactory(factory: () => Promise<ProcessSnapshot | null>): void;
  setRemoveTree(impl: HostAdapter['fs']['removeTree']): void;
  removeTreeOriginal: HostAdapter['fs']['removeTree'];
  makeNode(options?: MakeNodeOptions): string;
  makeDeps(options: MakeDepsOptions): string;
  makeBuild(options?: MakeBuildOptions): FixtureBuild;
  makeRoleDeps(options: MakeRoleDepsOptions): string;
  makeRoleNode(options?: MakeRoleNodeOptions): { dir: string; key: string };
  makeRoleRelease(options?: MakeRoleReleaseOptions): FixtureRelease;
  makeGeneration(generation: number, options?: MakeGenerationOptions): string;
  writeSupervisor(state: Record<string, unknown>): void;
  writeSupervisorRaw(raw: string): void;
  writeUpgrade(state: UpgradeStateV1): void;
  writeUpgradeRaw(raw: string): void;
  link(rel: string, target: string): void;
  writeLock(name: string, options?: FixtureLockOptions): string;
  run(overrides?: Partial<RuntimeGcOptions>): Promise<RuntimeGcSummary>;
  cleanup(): void;
}

export interface CreateGcFixtureOptions {
  root?: string;
  home?: string;
  prefix?: string;
}

export function rollbackTargetFor(release: FixtureRelease): Record<string, string> {
  const anchorName =
    release.anchor?.name ??
    releaseDirName(release.buildId, release.platform, release.arch, release.keys.releaseBuildKey);
  return {
    releaseAnchor: `runtime/${anchorName}`,
    releaseBuildKey: release.keys.releaseBuildKey,
    buildId: release.buildId,
    apiDir: release.api ? `runtime/${release.api.relName}` : `runtime/${anchorName}`,
    webDir: release.web ? `runtime/${release.web.relName}` : `runtime/${anchorName}/web/dist`,
  };
}

export function makeSupervisorState(
  runtimeRoot: string,
  release: FixtureRelease | null,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const anchorName =
    release?.anchor?.name ??
    (release
      ? releaseDirName(release.buildId, release.platform, release.arch, release.keys.releaseBuildKey)
      : 'anchor0000001');
  const activeRelease = release
    ? {
        releaseAnchor: path.join(runtimeRoot, anchorName),
        releaseBuildKey: release.keys.releaseBuildKey,
        buildId: release.buildId,
        version: release.version,
        apiDir: release.api ? path.join(runtimeRoot, release.api.relName) : path.join(runtimeRoot, anchorName),
        webDir: release.web
          ? path.join(runtimeRoot, release.web.relName)
          : path.join(runtimeRoot, anchorName, 'web', 'dist'),
        runtimeBuildKey: release.keys.releaseBuildKey,
        runtimePlatform: release.platform,
        runtimeArch: release.arch,
        runtimeLauncher: 'node',
      }
    : {};
  return {
    version: 1,
    owner: { pid: process.pid, bootId: 'boot0001', startedAt: '2027-01-01T00:00:00.000Z' },
    supervisorBuildKey: release?.keys.supervisorBuildKey ?? ROLE_KEYS.supervisorBuildKey,
    activeRelease,
    api: release
      ? {
          apiBootId: 'apiboot0001',
          pid: process.pid,
          buildKey: release.keys.apiBuildKey,
          state: 'ready',
          rollbackTarget: null,
          startedAt: '2027-01-01T00:00:01.000Z',
        }
      : null,
    runners: [],
    nextGeneration: 2,
    writeLease: { epoch: 0, state: 'free', holder: null },
    attempt: null,
    trial: null,
    handoff: { state: 'stable' },
    lastRollback: null,
    ipcSocketPath: 'run/ipc-test.sock',
    apiSocketPath: null,
    ...overrides,
  };
}

export function createGcFixture(optionsInput: string | CreateGcFixtureOptions = {}): GcFixture {
  const options: CreateGcFixtureOptions = typeof optionsInput === 'string' ? { prefix: optionsInput } : optionsInput;
  const root = options.root ?? mkdtempSync(path.join(os.tmpdir(), options.prefix ?? 'hermit-gc-'));
  mkdirSync(root, { recursive: true });
  const home = options.home ?? path.join(root, 'home');
  const runtimeRoot = path.join(home, 'runtime');
  mkdirSync(home, { recursive: true });
  const paths = createHostPaths({
    home,
    port: 18787,
    stageServerDir: path.join(runtimeRoot, 'current', 'server'),
    devHome: path.join(root, 'dev-home'),
    devPort: 18788,
  });
  const baseHost = createHostAdapter({ platform: 'darwin', env: {}, home, defaultHome: home });
  const removeTreeOriginal = baseHost.fs.removeTree.bind(baseHost.fs);
  let snapshot: ProcessSnapshot = new Map();
  let snapshotFactory: (() => Promise<ProcessSnapshot | null>) | null = null;
  let removeTreeImpl: HostAdapter['fs']['removeTree'] | null = null;
  const logs: Array<{ msg: string; data?: Record<string, unknown> }> = [];
  const log: RuntimeGcLog = (msg, data) => {
    logs.push({ msg, data: data as Record<string, unknown> | undefined });
  };
  const host: HostAdapter = {
    ...baseHost,
    fs: {
      ...baseHost.fs,
      removeTree: async (target, options) =>
        removeTreeImpl ? removeTreeImpl(target, options) : removeTreeOriginal(target, options),
    },
    snapshot: async () => (snapshotFactory ? snapshotFactory() : snapshot),
  };

  const fixture: GcFixture = {
    root,
    home,
    runtimeRoot,
    paths,
    host,
    logs,
    removeTreeOriginal,
    setSnapshot(next) {
      snapshot = next ?? new Map();
      snapshotFactory = null;
    },
    setSnapshotFactory(factory) {
      snapshotFactory = factory;
    },
    setRemoveTree(impl) {
      removeTreeImpl = impl;
    },
    makeNode(options = {}) {
      const nodeVersion = options.nodeVersion ?? DEFAULT_NODE_VERSION;
      const platform = options.platform ?? 'darwin';
      const arch = options.arch ?? 'arm64';
      const key = options.key ?? nodeKeyFor(nodeVersion, platform, arch);
      const dir = path.join(runtimeRoot, 'node', key);
      mkdirSync(dir, { recursive: true });
      const binaryRel = nodeBinaryPath(platform);
      writeFile(path.join(dir, binaryRel), '#!/bin/sh\n', platform === 'win32' ? 0o644 : 0o755);
      writeFile(path.join(dir, 'LICENSE'), 'license fixture\n');
      if (!options.omitMarker) {
        writeFile(
          path.join(dir, NODE_MARKER_FILE),
          options.markerRaw ?? `${JSON.stringify({ format: 1, nodeKey: key, nodeVersion, platform, arch })}\n`,
        );
        const markerPath = path.join(dir, NODE_MARKER_FILE);
        setOld(markerPath, options.old === false ? GC_RECENT : GC_OLD);
      }
      setOld(dir, options.old === false ? GC_RECENT : GC_OLD);
      return dir;
    },
    makeDeps(options) {
      const dir = path.join(runtimeRoot, 'deps', options.key);
      mkdirSync(dir, { recursive: true });
      if (options.structure !== false) {
        writeFile(path.join(dir, 'node_modules', 'dep', 'index.js'), 'export const dep = 1;\n');
        setOld(path.join(dir, 'node_modules'), options.old === false ? GC_RECENT : GC_OLD);
        setOld(path.join(dir, 'node_modules', 'dep'), options.old === false ? GC_RECENT : GC_OLD);
      }
      if (!options.omitMarker) {
        const marker = path.join(dir, DEPS_MARKER_FILE);
        writeFile(marker, options.markerRaw ?? `${JSON.stringify({ format: 1, depsKey: options.key })}\n`);
        setOld(marker, options.old === false ? GC_RECENT : GC_OLD);
      }
      setOld(dir, options.old === false ? GC_RECENT : GC_OLD);
      return dir;
    },
    makeBuild(options = {}) {
      const buildId = options.buildId ?? 'desktop@1.2.3';
      const buildKey = options.buildKey ?? 'buildkey001';
      const depsKey = options.depsKey ?? 'depsKey0001';
      const platform = options.platform ?? 'darwin';
      const arch = options.arch ?? 'arm64';
      const nodeKey = options.nodeKey === undefined ? DEFAULT_NODE_KEY : options.nodeKey;
      const nodeVersion = options.nodeVersion ?? DEFAULT_NODE_VERSION;
      const name = buildDirName(buildId, buildKey, platform, arch);
      const dir = path.join(runtimeRoot, name);
      mkdirSync(dir, { recursive: true });
      if (options.structure !== false) {
        writeFile(path.join(dir, 'server', 'src', 'index.ts'), 'console.log("server");\n');
        writeFile(path.join(dir, 'web', 'dist', 'index.html'), '<!doctype html><title>Hermit</title>');
        const modulesLink = path.join(dir, 'server', 'node_modules');
        if (!options.extraSymlink) {
          symlinkSync(path.join('..', '..', 'deps', depsKey, 'node_modules'), modulesLink, 'dir');
        } else {
          symlinkSync(path.join('..', '..', 'deps', depsKey, 'node_modules'), modulesLink, 'dir');
          const linkPath = path.join(dir, options.extraSymlink.path);
          mkdirSync(path.dirname(linkPath), { recursive: true });
          symlinkSync(options.extraSymlink.target, linkPath);
        }
      }
      const marker = {
        format: 1,
        buildKey,
        depsKey,
        buildId,
        platform,
        arch,
        builtAt: '2026-12-01T00:00:00.000Z',
        launcher: nodeKey ? 'node' : 'electron',
        ...(nodeKey ? { nodeKey, nodeVersion } : {}),
        ...options.marker,
      };
      const markerPath = path.join(dir, RUNTIME_MARKER_FILE);
      if (!options.omitMarker) {
        writeFile(markerPath, options.markerRaw ?? `${JSON.stringify(marker)}\n`);
        setOld(markerPath, options.markerMtime ?? options.mtime ?? (options.old === false ? GC_RECENT : GC_OLD));
      }
      setOld(dir, options.mtime ?? (options.old === false ? GC_RECENT : GC_OLD));
      return { name, dir, markerPath, marker };
    },
    makeRoleDeps(options) {
      const dir = path.join(runtimeRoot, 'roles', 'deps', options.key);
      mkdirSync(dir, { recursive: true });
      writeFile(path.join(dir, 'node_modules', 'dep', 'index.js'), 'export const roleDep = 1;\n');
      setOld(path.join(dir, 'node_modules'), options.old === false ? GC_RECENT : GC_OLD);
      setOld(path.join(dir, 'node_modules', 'dep'), options.old === false ? GC_RECENT : GC_OLD);
      if (!options.omitMarker) {
        const marker = path.join(dir, DEPS_MARKER_FILE);
        writeFile(marker, options.markerRaw ?? `${JSON.stringify({ format: 1, depsKey: options.key })}\n`);
        setOld(marker, options.old === false ? GC_RECENT : GC_OLD);
      }
      setOld(dir, options.old === false ? GC_RECENT : GC_OLD);
      return dir;
    },
    makeRoleNode(options = {}) {
      const nodeVersion = options.nodeVersion ?? DEFAULT_NODE_VERSION;
      const platform = options.platform ?? 'darwin';
      const arch = options.arch ?? 'arm64';
      const key = options.key ?? nodeKeyFor(nodeVersion, platform, arch);
      const dir = path.join(runtimeRoot, 'roles', 'node', key);
      mkdirSync(dir, { recursive: true });
      const binaryRel = nodeBinaryPath(platform);
      writeFile(path.join(dir, binaryRel), '#!/bin/sh\n', platform === 'win32' ? 0o644 : 0o755);
      writeFile(path.join(dir, 'LICENSE'), 'license fixture\n');
      if (!options.omitMarker) {
        const markerPath = path.join(dir, NODE_MARKER_FILE);
        writeFile(
          markerPath,
          options.markerRaw ?? `${JSON.stringify({ format: 1, nodeKey: key, nodeVersion, platform, arch })}\n`,
        );
        setOld(markerPath, options.old === false ? GC_RECENT : GC_OLD);
      }
      setOld(dir, options.old === false ? GC_RECENT : GC_OLD);
      return { dir, key };
    },
    makeRoleRelease(options = {}) {
      const buildId = options.buildId ?? 'desktop@1.2.3';
      const version = options.version ?? '1.2.3';
      const platform = options.platform ?? 'darwin';
      const arch = options.arch ?? 'arm64';
      const keys: RoleBuildKeys = {
        ...ROLE_KEYS,
        ...options.keys,
        ...(options.releaseBuildKey ? { releaseBuildKey: options.releaseBuildKey } : {}),
        ...(options.apiBuildKey ? { apiBuildKey: options.apiBuildKey } : {}),
        ...(options.webBuildKey ? { webBuildKey: options.webBuildKey } : {}),
        ...(options.runnerBuildKey ? { runnerBuildKey: options.runnerBuildKey } : {}),
      };
      const depsKey = options.depsKey ?? DEFAULT_ROLE_DEPS_KEY;
      const nodeVersion = options.nodeVersion ?? DEFAULT_NODE_VERSION;
      const nodeKey = options.nodeKey ?? nodeKeyFor(nodeVersion, platform, arch);
      const builtAt = DEFAULT_BUILT_AT;
      const roles = options.roles ?? ['api', 'web', 'runner'];
      const manifestInput = {
        buildId,
        appVersion: version,
        builtAt,
        platform,
        arch,
        roleKeys: keys,
        depsKey,
        nodeKey,
        runnerPresent: options.runnerPresent ?? roles.includes('runner'),
      };
      const manifest = createReleaseManifest(manifestInput) as ReleaseManifest;
      const rolesDepsDir = path.join(runtimeRoot, 'roles', 'deps', depsKey);
      if (
        (options.ensureRolesDeps ?? true) &&
        roles.length > 0 &&
        roles.some((r) => r !== 'web') &&
        !existsSync(rolesDepsDir)
      ) {
        fixture.makeRoleDeps({ key: depsKey, old: options.old, ...(options.old === false ? {} : {}) });
      }
      const rolesNodeDir = path.join(runtimeRoot, 'roles', 'node', nodeKey);
      if (
        (options.ensureRolesNode ?? true) &&
        roles.length > 0 &&
        roles.some((r) => r !== 'web') &&
        !existsSync(rolesNodeDir)
      ) {
        fixture.makeRoleNode({ key: nodeKey, platform, arch, nodeVersion, old: options.old });
      }

      const old = options.old !== false;
      const dirMtime = options.mtime ?? (old ? GC_OLD : GC_RECENT);
      const markerMtime = options.markerMtime ?? dirMtime;

      let anchor: FixtureRelease['anchor'];
      if (options.anchor !== false) {
        const built = fixture.makeBuild({
          buildId,
          buildKey: keys.releaseBuildKey,
          platform,
          arch,
          ...(options.anchorDepsKey ? { depsKey: options.anchorDepsKey } : {}),
          ...(options.anchorNodeKey !== undefined
            ? { nodeKey: options.anchorNodeKey }
            : options.nodeVersion
              ? { nodeKey }
              : {}),
          nodeVersion,
          old: options.old,
          mtime: dirMtime,
          markerMtime,
        });
        const releasePath = path.join(built.dir, RELEASE_MARKER_FILE);
        if (options.releaseManifest !== false) {
          writeFile(releasePath, options.releaseManifestRaw ?? `${JSON.stringify(manifest)}\n`);
          setOld(releasePath, markerMtime);
          setOld(built.dir, dirMtime);
        }
        anchor = { ...built, releasePath };
      }

      const makeRoleDir = (role: RoleDirName): FixtureRoleDir => {
        const name =
          role === 'api'
            ? apiDirName(buildId, platform, arch, keys.apiBuildKey, keys.releaseBuildKey)
            : role === 'web'
              ? webDirName(keys.webBuildKey)
              : runnerDirName(buildId, platform, arch, keys.runnerBuildKey);
        const relName = `${role}/${name}`;
        const dir = path.join(runtimeRoot, role, name);
        mkdirSync(dir, { recursive: true });
        const marker: Record<string, unknown> =
          role === 'api'
            ? {
                format: 1,
                role: 'api',
                apiBuildKey: keys.apiBuildKey,
                depsKey,
                nodeKey,
                buildId,
                appVersion: version,
                builtAt,
                releaseBuildKey: keys.releaseBuildKey,
                platform,
                arch,
                nodeVersion,
                ...options.apiMarker,
              }
            : role === 'web'
              ? {
                  format: 1,
                  role: 'web',
                  webBuildKey: keys.webBuildKey,
                  buildId,
                  appVersion: version,
                  builtAt,
                  releaseBuildKey: keys.releaseBuildKey,
                  platform,
                  arch,
                  ...options.webMarker,
                }
              : {
                  format: 1,
                  role: 'runner',
                  runnerBuildKey: keys.runnerBuildKey,
                  depsKey,
                  nodeKey,
                  buildId,
                  appVersion: version,
                  builtAt,
                  releaseBuildKey: keys.releaseBuildKey,
                  platform,
                  arch,
                  nodeVersion,
                  ...options.runnerMarker,
                };
        const markerRaw =
          role === 'api' ? options.apiMarkerRaw : role === 'web' ? options.webMarkerRaw : options.runnerMarkerRaw;
        const omitMarker =
          role === 'api' ? options.omitApiMarker : role === 'web' ? options.omitWebMarker : options.omitRunnerMarker;
        const structure =
          role === 'api' ? options.apiStructure : role === 'web' ? options.webStructure : options.runnerStructure;
        if (structure !== false) {
          if (role === 'web') {
            writeFile(path.join(dir, 'index.html'), '<!doctype html><title>Hermit</title>');
          } else {
            const entry = role === 'api' ? 'server/src/roles/api-main.ts' : 'server/src/roles/runner-main.ts';
            writeFile(path.join(dir, entry), 'console.log("role");\n');
            const modulesLink = path.join(dir, 'server', 'node_modules');
            symlinkSync(path.join('..', '..', '..', 'roles', 'deps', depsKey, 'node_modules'), modulesLink, 'dir');
          }
          const extra =
            role === 'api' ? options.apiExtraSymlink : role === 'runner' ? options.runnerExtraSymlink : undefined;
          if (extra) {
            const linkPath = path.join(dir, extra.path);
            mkdirSync(path.dirname(linkPath), { recursive: true });
            symlinkSync(extra.target, linkPath);
          }
        }
        const markerPath = path.join(dir, RUNTIME_MARKER_FILE);
        if (!omitMarker) {
          writeFile(markerPath, markerRaw ?? `${JSON.stringify(marker)}\n`);
          setOld(markerPath, markerMtime);
        }
        setOld(dir, dirMtime);
        return { role, name, relName, dir, markerPath, marker };
      };

      const api = roles.includes('api') ? makeRoleDir('api') : undefined;
      const web = roles.includes('web') ? makeRoleDir('web') : undefined;
      const runner = roles.includes('runner') ? makeRoleDir('runner') : undefined;
      return {
        keys,
        depsKey,
        nodeKey,
        nodeVersion,
        buildId,
        version,
        platform,
        arch,
        builtAt,
        manifest,
        anchor,
        api,
        web,
        runner,
      };
    },
    makeGeneration(generation, options = {}) {
      const dir = path.join(home, 'runner', String(generation));
      mkdirSync(dir, { recursive: true });
      writeFile(path.join(dir, 'session-runtime.json'), `${JSON.stringify({ generation })}\n`);
      if (options.outbox !== null && options.outbox !== undefined) {
        writeFile(path.join(dir, 'outbox.jsonl'), options.outbox);
      }
      if (options.interrupted !== undefined) {
        writeFile(
          path.join(dir, 'interrupted.json'),
          typeof options.interrupted === 'string' ? options.interrupted : `${JSON.stringify(options.interrupted)}\n`,
        );
      }
      const date = options.mtime ?? (options.old === false ? GC_RECENT : GC_OLD);
      for (const name of readdirSync(dir)) setOld(path.join(dir, name), date);
      setOld(dir, date);
      return dir;
    },
    writeSupervisor(state) {
      const file = path.join(runtimeRoot, 'supervisor.json');
      mkdirSync(path.dirname(file), { recursive: true });
      writeFile(file, `${JSON.stringify(state)}\n`);
    },
    writeSupervisorRaw(raw) {
      const file = path.join(runtimeRoot, 'supervisor.json');
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, raw);
    },
    writeUpgrade(state) {
      writeUpgradeState(home, state);
    },
    writeUpgradeRaw(raw) {
      const file = upgradeStatePath(home);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, raw);
    },
    link(rel, target) {
      const linkPath = path.join(runtimeRoot, rel);
      mkdirSync(path.dirname(linkPath), { recursive: true });
      symlinkSync(target, linkPath, 'dir');
    },
    writeLock(name, options = {}) {
      const file = path.join(runtimeRoot, '.locks', name);
      mkdirSync(path.dirname(file), { recursive: true });
      const owner = options.owner ?? { pid: process.pid, startedAt: new Date(GC_NOW).toISOString(), nonce: 'fixture' };
      writeFileSync(file, options.raw ?? `${JSON.stringify(owner)}\n`, { mode: 0o600 });
      setOld(file, options.mtime ?? GC_OLD);
      return file;
    },
    async run(overrides = {}) {
      return runRuntimeGc({
        paths,
        host,
        trigger: 'test',
        graceMs: 7 * GC_DAY_MS,
        now: () => GC_NOW,
        log,
        ...overrides,
      });
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
  return fixture;
}
