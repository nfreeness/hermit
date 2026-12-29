export const ARCHIVE_ROOT_FILES: string[];

export interface ArchiveEntry {
  path: string;
  type: 'file' | 'dir' | 'symlink';
  mode: number;
  sourcePath?: string;
  size?: number;
  linkTarget?: string;
  content?: Buffer;
}

export interface WriteRuntimeArchiveOptions {
  stageRoot: string;
  platform: string;
  arch: string;
  version: string;
  outputDir: string;
  log?: (line: string) => void;
}

export interface WriteRuntimeArchiveResult {
  archivePath: string;
  format: 'tar.gz' | 'zip';
  bytes: number;
  sha256: string;
  entries: ArchiveEntry[];
}

export function archiveFileName(version: string, platform: string, arch: string): string;
export function buildRuntimeArchiveEntries(
  stageRoot: string,
  options: { platform: string; version: string },
): ArchiveEntry[];
export function buildTarGz(entries: ArchiveEntry[]): Buffer;
export function buildZip(entries: ArchiveEntry[]): Buffer;
export function writeRuntimeArchive(options: WriteRuntimeArchiveOptions): WriteRuntimeArchiveResult;
