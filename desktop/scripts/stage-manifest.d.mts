import type { Hash } from 'node:crypto';

export interface StageManifest {
  format: 1;
  depsKey: string;
  buildKey: string;
  /** ISO build time; not part of the content hash. */
  builtAt?: string;
}

export interface PathApi {
  resolve(...paths: string[]): string;
  relative(from: string, to: string): string;
  dirname(value: string): string;
  isAbsolute(value: string): boolean;
  readonly sep: string;
}

export function hashTreeContent(
  hash: Hash,
  root: string,
  options?: { exclude?: ReadonlySet<string>; prefix?: string },
): Hash;

export function normalizedLinkTarget(root: string, file: string, linkTarget: string, pathApi?: PathApi): string;

export function stageManifest(input: {
  stageRoot: string;
  targetPlatform: string;
  targetArch: string;
  builtAt?: string;
}): StageManifest;
