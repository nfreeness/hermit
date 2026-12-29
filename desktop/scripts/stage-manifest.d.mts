import type { Hash } from 'node:crypto';

export type RuntimeLauncher = 'electron' | 'node';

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

export interface PathApi {
  resolve(...paths: string[]): string;
  relative(from: string, to: string): string;
  dirname(value: string): string;
  isAbsolute(value: string): boolean;
  readonly sep: string;
}

export const STAGE_MANIFEST_FILE: string;
export const NODE_MARKER_FILE: string;
export const RUNTIME_ARCHIVE_ROOT_FILES: readonly string[];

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
}): StageManifest;

export function readStageManifest(stageRoot: string): StageManifest | null;
export function resolveStageManifest(stageRoot: string, platform?: string, arch?: string): StageManifest;
