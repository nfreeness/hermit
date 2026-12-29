export interface NodeRuntimeAsset {
  url: string;
  sha256: string;
}

export interface NodeRuntimeConfig {
  format: number;
  version: string;
  assets: Record<string, NodeRuntimeAsset>;
}

export interface FetchNodeRuntimeOptions {
  platform?: string;
  arch?: string;
  env?: Record<string, string | undefined>;
  config?: NodeRuntimeConfig;
  configPath?: string;
  cacheRoot?: string;
  destDir?: string;
  offline?: boolean;
  allowUnverified?: boolean;
  nodeBinary?: string;
  download?: (url: string, destFile: string) => Promise<void>;
  fetchText?: (url: string) => Promise<string>;
  log?: (line: string) => void;
  warn?: (line: string) => void;
}

export interface FetchNodeRuntimeResult {
  nodeKey: string;
  nodeVersion: string;
  version: string;
  platform: string;
  arch: string;
  binaryPath: string;
  licensePath: string;
  markerPath: string;
  nodeDir: string;
  cacheDir: string;
  compressedBytes: number;
  extractedBytes: number;
  reused: boolean;
  cached: boolean;
  unverified: boolean;
}

export const DESKTOP_DIR: string;
export const DEFAULT_CONFIG_PATH: string;
export const DEFAULT_CACHE_ROOT: string;
export function loadNodeRuntimeConfig(configPath?: string): NodeRuntimeConfig;
export function parseShasums(text: string, fileName: string): string | null;
export function nodeArchiveName(version: string, platform: string, arch: string): string;
export function validateArchiveListing(listing: string, rootName: string): void;
export function fetchNodeRuntime(options?: FetchNodeRuntimeOptions): Promise<FetchNodeRuntimeResult>;
