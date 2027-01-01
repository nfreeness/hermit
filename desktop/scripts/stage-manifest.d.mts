import type { Hash } from 'node:crypto';

export type RuntimeLauncher = 'electron' | 'node';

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
  /** ISO stage build time; not part of the content hash. */
  builtAt?: string;
  version?: string;
  launcher?: RuntimeLauncher;
  nodeKey?: string;
  nodeVersion?: string;
  roleKeys?: RoleBuildKeys;
}

export interface NodeRuntimeMarker {
  format: 1;
  nodeKey: string;
  nodeVersion: string;
  platform: string;
  arch: string;
}

export interface RuntimeMarker {
  format: 1;
  buildKey: string;
  depsKey: string;
  buildId?: string;
  platform?: string;
  arch?: string;
  builtAt?: string;
  launcher?: RuntimeLauncher;
  nodeKey?: string;
  nodeVersion?: string;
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
  runnerPresent: boolean;
}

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
  dirs: { api: string; web: string; runner: string | null };
  depsKey: string;
  nodeKey: string;
}

export interface PathApi {
  resolve(...paths: string[]): string;
  relative(from: string, to: string): string;
  dirname(value: string): string;
  isAbsolute(value: string): boolean;
  readonly sep: string;
}

export const STAGE_MANIFEST_FILE: string;
export const NODE_MARKER_FILE: string;
export const RELEASE_MARKER_FILE: string;
export const RUNTIME_ARCHIVE_ROOT_FILES: readonly string[];

export function releaseDirName(buildId: string, platform: string, arch: string, releaseBuildKey: string): string;
export function apiDirName(
  buildId: string,
  platform: string,
  arch: string,
  apiBuildKey: string,
  releaseBuildKey: string,
): string;
export function webDirName(webBuildKey: string): string;
export function runnerDirName(buildId: string, platform: string, arch: string, runnerBuildKey: string): string;
export function classifyRolePath(relativePath: string): import('../../packages/runtime/src/manifest.ts').RolePathClass;
export function parseRuntimeMarker(
  value: unknown,
): RuntimeMarker | import('../../packages/runtime/src/manifest.ts').RoleRuntimeMarker | null;
export function parseRoleMarker(
  value: unknown,
  expectedRole: 'api' | 'web' | 'runner',
): import('../../packages/runtime/src/manifest.ts').RoleRuntimeMarker | null;
export function createReleaseManifest(input: CreateReleaseManifestInput): ReleaseManifest | null;
export function releaseManifestsEqual(a: ReleaseManifest, b: ReleaseManifest): boolean;
export function parseReleaseManifest(value: unknown, options?: { expectedDirName?: string }): ReleaseManifest | null;
export function readReleaseManifest(releaseDir: string): ReleaseManifest | null;

export function hashTreeContent(
  hash: Hash,
  root: string,
  options?: { exclude?: ReadonlySet<string>; prefix?: string },
): Hash;

export function normalizedLinkTarget(root: string, file: string, linkTarget: string, pathApi?: PathApi): string;

export function nodeKeyFor(nodeVersion: string, platform: string, arch: string): string;
export function nodeBinaryPath(platform: string): string;
export function readNodeMarker(directory: string): NodeRuntimeMarker | null;
export function readRuntimeMarker(buildDir: string): RuntimeMarker | null;

export function stageManifest(input: {
  stageRoot: string;
  targetPlatform: string;
  targetArch: string;
  builtAt?: string;
  version?: string;
  launcher?: RuntimeLauncher;
  nodeKey?: string;
  nodeVersion?: string;
  roleLayout?: boolean;
}): StageManifest;

export function readStageManifest(stageRoot: string): StageManifest | null;
export function resolveStageManifest(stageRoot: string, platform?: string, arch?: string): StageManifest;
