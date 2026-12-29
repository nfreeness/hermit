export interface PlatformPackageMeta {
  family: 'claude-agent-sdk' | 'esbuild' | 'rollup';
  os: string;
  arch: string;
  flavor: string;
}

export function pnpmEntryPackageName(entry: string): string;
export function classifyPlatformPackage(entry: string, packageName?: string): PlatformPackageMeta | null;
export function platformPackageMatchesTarget(meta: PlatformPackageMeta | null, platform: string, arch: string): boolean;
export function shouldRemovePnpmEntry(entry: string, platform: string, arch: string): boolean;
export function findForeignPlatformLeftovers(entries: string[], platform: string, arch: string): string[];
export function isTargetNodePtyPrebuild(name: string, platform: string, arch: string): boolean;
export function esbuildBinaryRelativePath(platform: string): string;
export function claudeBinaryName(platform: string): string;
