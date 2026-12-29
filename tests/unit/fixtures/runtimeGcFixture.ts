import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHostAdapter } from '../../../packages/platform/src/host.ts';
import type { HostAdapter } from '../../../packages/platform/src/host.ts';
import type { ProcessSnapshot } from '../../../packages/platform/src/identity.ts';
import {
  DEPS_MARKER_FILE,
  NODE_MARKER_FILE,
  RUNTIME_MARKER_FILE,
  nodeBinaryPath,
  nodeKeyFor,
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
