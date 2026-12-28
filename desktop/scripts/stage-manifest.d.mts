import type { Hash } from 'node:crypto';

export interface StageManifest {
  format: 1;
  depsKey: string;
  buildKey: string;
}

export function hashTreeContent(
  hash: Hash,
  root: string,
  options?: { exclude?: ReadonlySet<string>; prefix?: string },
): Hash;

export function stageManifest(input: {
  stageRoot: string;
  targetPlatform: string;
  targetArch: string;
}): StageManifest;
