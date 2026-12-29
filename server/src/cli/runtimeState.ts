import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  nodeBinaryPath,
  nodeKeyFor,
  readNodeMarker,
  readStageManifest,
  type StageManifest,
} from '@hermit/runtime/manifest';
import {
  layoutFromDescriptor,
  layoutFromRuntimeDir,
  runtimeDirForBuildDir,
  runtimeDirName,
  type RuntimeLayout,
} from '@hermit/runtime/runtime';
import type { RuntimeDescriptor } from '@hermit/runtime/upgradePolicy';
import { readUpgradeState, type UpgradeStateV1 } from '@hermit/runtime/upgradeState';
import { CLI_EXIT, CliError } from './errors.js';
import type { CliContext } from './context.js';

const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/;

export interface ArchiveSource {
  root: string;
  manifest: StageManifest & { launcher: 'node'; nodeKey: string; nodeVersion: string };
  version: string;
  buildId: string;
  descriptor: RuntimeDescriptor;
}

export interface CliHealth {
  app?: string;
  version?: string;
  buildId?: string;
  runtimeBuildKey?: string;
  runtimeBuiltAt?: string;
  runtimePlatform?: string;
  runtimeArch?: string;
  runtimeLauncher?: 'node' | 'electron';
  pid?: number;
  port?: number;
  bootId?: string;
  owner?: string;
  startedAt?: string;
  activeRuns?: number;
  activeTasks?: number;
  activeTerminals?: number;
}

export interface HealthProbe {
  state: 'running' | 'unauthorized' | 'foreign' | 'down';
  reachable: boolean;
  health?: CliHealth;
}

export function readTokenInMemory(tokenFile: string): string | null {
  try {
    const value = readFileSync(tokenFile, 'utf8').trim();
    return value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

/** Probe `/api/health` with the local token; never exposes the token. */
export async function probeHealth(paths: { port: number; tokenFile: string }, timeoutMs = 1500): Promise<HealthProbe> {
  const token = readTokenInMemory(paths.tokenFile);
  try {
    const response = await fetch(`http://127.0.0.1:${paths.port}/api/health`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status === 401 || response.status === 403) {
      return { state: 'unauthorized', reachable: true };
    }
    if (!response.ok) return { state: 'down', reachable: true };
    const body = (await response.json()) as Record<string, unknown>;
    if (body.app !== 'hermit') return { state: 'foreign', reachable: true };
    const health: CliHealth = {
      app: 'hermit',
      ...(typeof body.version === 'string' ? { version: body.version } : {}),
      ...(typeof body.buildId === 'string' ? { buildId: body.buildId } : {}),
      ...(typeof body.runtimeBuildKey === 'string' ? { runtimeBuildKey: body.runtimeBuildKey } : {}),
      ...(typeof body.runtimeBuiltAt === 'string' ? { runtimeBuiltAt: body.runtimeBuiltAt } : {}),
      ...(typeof body.runtimePlatform === 'string' ? { runtimePlatform: body.runtimePlatform } : {}),
      ...(typeof body.runtimeArch === 'string' ? { runtimeArch: body.runtimeArch } : {}),
      ...(body.runtimeLauncher === 'node' || body.runtimeLauncher === 'electron'
        ? { runtimeLauncher: body.runtimeLauncher }
        : {}),
      ...(typeof body.pid === 'number' ? { pid: body.pid } : {}),
      ...(typeof body.port === 'number' ? { port: body.port } : {}),
      ...(typeof body.bootId === 'string' ? { bootId: body.bootId } : {}),
      ...(typeof body.owner === 'string' ? { owner: body.owner } : {}),
      ...(typeof body.startedAt === 'string' ? { startedAt: body.startedAt } : {}),
      ...(typeof body.activeRuns === 'number' ? { activeRuns: body.activeRuns } : {}),
      ...(typeof body.activeTasks === 'number' ? { activeTasks: body.activeTasks } : {}),
      ...(typeof body.activeTerminals === 'number' ? { activeTerminals: body.activeTerminals } : {}),
    };
    return { state: 'running', reachable: true, health };
  } catch {
    return { state: 'down', reachable: false };
  }
}

export function readCliInstanceSummary(home: string): Record<string, unknown> | null {
  try {
    const raw = JSON.parse(readFileSync(path.join(home, 'server.json'), 'utf8')) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object' || raw.app !== 'hermit') return null;
    return {
      ...(typeof raw.pid === 'number' ? { pid: raw.pid } : {}),
      ...(typeof raw.port === 'number' ? { port: raw.port } : {}),
      ...(typeof raw.buildId === 'string' ? { buildId: raw.buildId } : {}),
      ...(typeof raw.bootId === 'string' ? { bootId: raw.bootId } : {}),
      ...(typeof raw.runtimeBuildKey === 'string' ? { runtimeBuildKey: raw.runtimeBuildKey } : {}),
      ...(typeof raw.runtimePlatform === 'string' ? { runtimePlatform: raw.runtimePlatform } : {}),
      ...(typeof raw.runtimeArch === 'string' ? { runtimeArch: raw.runtimeArch } : {}),
      ...(raw.runtimeLauncher === 'node' || raw.runtimeLauncher === 'electron'
        ? { runtimeLauncher: raw.runtimeLauncher }
        : {}),
    };
  } catch {
    return null;
  }
}

export function currentLinkLayout(ctx: Pick<CliContext, 'paths' | 'io'>): RuntimeLayout | null {
  const current = path.join(ctx.paths.home, 'runtime', 'current');
  let resolved: string;
  try {
    resolved = realpathSync(current);
  } catch {
    return null;
  }
  const runtimeDir = runtimeDirForBuildDir(ctx.paths.home, resolved);
  if (!runtimeDir) return null;
  return layoutFromRuntimeDir(ctx.paths.home, runtimeDir, { platform: ctx.io.platform, arch: ctx.io.arch });
}

export function readCliUpgradeState(home: string): UpgradeStateV1 | null {
  return readUpgradeState(home).state;
}

/**
 * Resolve the installed layout the CLI selects for start/status: persisted
 * active first, then the `runtime/current` link. Missing means not installed;
 * a present-but-incomplete entry is an error instead of silently falling back.
 */
export function loadInstalledLayout(ctx: Pick<CliContext, 'paths' | 'io'>): RuntimeLayout | null {
  const state = readCliUpgradeState(ctx.paths.home);
  if (state?.active) {
    const layout = layoutFromDescriptor(ctx.paths.home, state.active, {
      platform: ctx.io.platform,
      arch: ctx.io.arch,
    });
    if (layout) return layout;
    throw new CliError('runtime_incomplete', '已安装的运行时损坏、缺少依赖或与当前平台不兼容', CLI_EXIT.FAILED, {
      reason: 'runtime_incomplete',
    });
  }
  const current = currentLinkLayout(ctx);
  if (current) return current;
  let currentExists = false;
  try {
    currentExists = existsSync(path.join(ctx.paths.home, 'runtime', 'current'));
  } catch {
    currentExists = false;
  }
  if (currentExists) {
    throw new CliError('runtime_incomplete', '运行时链接 runtime/current 指向不完整或不兼容的构建', CLI_EXIT.FAILED, {
      reason: 'runtime_incomplete',
    });
  }
  return null;
}

export function readVersionFile(root: string): string | null {
  try {
    const raw = readFileSync(path.join(root, 'VERSION'), 'utf8').trim();
    if (!raw) return null;
    return raw.startsWith('desktop@') ? raw.slice('desktop@'.length) : raw;
  } catch {
    return null;
  }
}

const ARCHIVE_SUMS_FILE = 'SHA256SUMS';
const SHA256_LINE_PATTERN = /^([0-9a-fA-F]{64}) {2}(.+)$/;

function archiveIntegrityError(reason: string): CliError {
  return new CliError(
    'archive_integrity_failed',
    `归档完整性校验失败（${reason}）；请重新下载或解压完整归档`,
    CLI_EXIT.FAILED,
    { reason },
  );
}

function fsErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

function validateSumsRelativePath(relative: string): void {
  if (
    relative.length === 0 ||
    relative === ARCHIVE_SUMS_FILE ||
    relative.startsWith('/') ||
    relative.includes('\\') ||
    relative.includes('\0') ||
    relative.includes('\r') ||
    relative.includes('\n') ||
    relative.includes(':')
  ) {
    throw archiveIntegrityError('path_unsafe');
  }
  const segments = relative.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') throw archiveIntegrityError('path_unsafe');
  }
}

function verifySumsEntry(root: string, relative: string, expectedSha256: string): void {
  const segments = relative.split('/');
  let current = root;
  for (let index = 0; index < segments.length; index += 1) {
    current = path.join(current, segments[index] as string);
    let stats;
    try {
      stats = lstatSync(current);
    } catch (error) {
      throw archiveIntegrityError(fsErrorCode(error) === 'ENOENT' ? 'file_missing' : 'file_missing');
    }
    if (stats.isSymbolicLink()) throw archiveIntegrityError('symlink_escape');
    if (index < segments.length - 1) {
      if (!stats.isDirectory()) throw archiveIntegrityError('file_missing');
    } else if (!stats.isFile()) {
      throw archiveIntegrityError('not_regular_file');
    }
  }
  let content: Buffer;
  try {
    content = readFileSync(current);
  } catch {
    throw archiveIntegrityError('file_unreadable');
  }
  const actual = createHash('sha256').update(content).digest('hex');
  if (actual !== expectedSha256) throw archiveIntegrityError('checksum_mismatch');
}

function walkArchiveTree(root: string, relativeDir: string, listed: Set<string>): void {
  const directory = relativeDir ? path.join(root, relativeDir) : root;
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch {
    throw archiveIntegrityError('file_unreadable');
  }
  names.sort();
  for (const name of names) {
    const relative = relativeDir ? `${relativeDir}/${name}` : name;
    if (!relativeDir && name === ARCHIVE_SUMS_FILE) continue;
    const full = path.join(directory, name);
    let stats;
    try {
      stats = lstatSync(full);
    } catch {
      throw archiveIntegrityError('file_missing');
    }
    if (stats.isSymbolicLink()) continue;
    if (stats.isDirectory()) {
      walkArchiveTree(root, relative, listed);
    } else if (stats.isFile()) {
      if (!listed.has(relative)) throw archiveIntegrityError('unlisted_file');
    } else {
      throw archiveIntegrityError('unsupported_entry');
    }
  }
}

/**
 * Verify an extracted archive against its generated SHA256SUMS. Only regular
 * files are checksummed (symlinks/directories follow the archive generator's
 * semantics); any listed path that traverses or resolves to a symlink is
 * rejected, and every regular file other than root SHA256SUMS must be listed.
 */
export function verifyArchiveIntegrity(root: string): void {
  const sumsPath = path.join(root, ARCHIVE_SUMS_FILE);
  let sumsStats;
  try {
    sumsStats = lstatSync(sumsPath);
  } catch (error) {
    if (fsErrorCode(error) === 'ENOENT') throw archiveIntegrityError('sums_missing');
    throw archiveIntegrityError('sums_invalid');
  }
  if (sumsStats.isSymbolicLink()) throw archiveIntegrityError('symlink_escape');
  if (!sumsStats.isFile()) throw archiveIntegrityError('sums_invalid');
  let buffer: Buffer;
  try {
    buffer = readFileSync(sumsPath);
  } catch {
    throw archiveIntegrityError('sums_invalid');
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    throw archiveIntegrityError('sums_invalid');
  }
  if (text.includes('\0') || text.includes('\r')) throw archiveIntegrityError('sums_invalid');
  const rawLines = text.split('\n');
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop();
  if (rawLines.length === 0) throw archiveIntegrityError('sums_invalid');
  const entries = new Map<string, string>();
  for (const line of rawLines) {
    if (line.length === 0) throw archiveIntegrityError('sums_invalid');
    const match = SHA256_LINE_PATTERN.exec(line);
    if (!match) throw archiveIntegrityError('sums_invalid');
    const expected = (match[1] as string).toLowerCase();
    const relative = match[2] as string;
    validateSumsRelativePath(relative);
    if (entries.has(relative)) throw archiveIntegrityError('duplicate_entry');
    entries.set(relative, expected);
  }
  for (const [relative, expected] of entries) {
    verifySumsEntry(root, relative, expected);
  }
  walkArchiveTree(root, '', new Set(entries.keys()));
}

/**
 * Validate a stage directory (extracted archive or stage root) as a CLI
 * upgrade/install source: archive integrity, manifest, VERSION agreement,
 * Node launcher fields.
 */
export function resolveArchiveSource(
  input: string | undefined,
  defaultRoot: string,
  platform: string,
  arch: string,
): ArchiveSource {
  const rawTarget = input ?? defaultRoot;
  if (!rawTarget) {
    throw new CliError('archive_invalid', '未找到归档目录；请在解压后的归档内运行，或显式传入目录', CLI_EXIT.FAILED, {
      reason: 'archive_missing',
    });
  }
  const root = path.resolve(rawTarget);
  let isDir = false;
  try {
    isDir = statSync(root).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) {
    if (existsSync(root)) {
      throw new CliError('archive_invalid', '请先解压归档，并把解压后的目录作为安装源', CLI_EXIT.FAILED, {
        reason: 'not_a_directory',
      });
    }
    throw new CliError('archive_invalid', '归档目录不存在', CLI_EXIT.FAILED, { reason: 'archive_missing' });
  }
  verifyArchiveIntegrity(root);
  if (!existsSync(path.join(root, 'server', 'src', 'index.ts'))) {
    throw new CliError('archive_invalid', '归档缺少 server/src/index.ts', CLI_EXIT.FAILED, {
      reason: 'server_missing',
    });
  }
  const manifest = readStageManifest(root);
  if (!manifest) {
    throw new CliError('archive_invalid', '归档缺少有效的 .hermit-stage.json', CLI_EXIT.FAILED, {
      reason: 'manifest_invalid',
    });
  }
  const versionFile = readVersionFile(root);
  const version = versionFile ?? manifest.version;
  if (!version) {
    throw new CliError('archive_invalid', '归档缺少 VERSION 或 manifest.version', CLI_EXIT.FAILED, {
      reason: 'version_missing',
    });
  }
  if (!VERSION_PATTERN.test(version)) {
    throw new CliError('archive_invalid', '归档版本号格式无效', CLI_EXIT.FAILED, { reason: 'version_invalid' });
  }
  if (versionFile && manifest.version && versionFile !== manifest.version) {
    throw new CliError(
      'archive_invalid',
      `VERSION（${versionFile}）与 stage manifest 版本（${manifest.version}）不一致`,
      CLI_EXIT.FAILED,
      {
        reason: 'version_mismatch',
      },
    );
  }
  if (manifest.launcher !== 'node' || !manifest.nodeKey || !manifest.nodeVersion) {
    throw new CliError(
      'runtime_launcher_unavailable',
      '该归档只有 Electron 启动器；CLI 仅支持 Node 运行时（请使用新归档或桌面壳）',
      CLI_EXIT.UNSUPPORTED,
      { reason: 'electron_only' },
    );
  }
  const expectedNodeKey = nodeKeyFor(manifest.nodeVersion, platform, arch);
  if (manifest.nodeKey !== expectedNodeKey) {
    throw new CliError('runtime_node_incompatible', '归档的 Node 运行时与当前平台/架构不匹配', CLI_EXIT.FAILED, {
      reason: 'node_platform_mismatch',
    });
  }
  const nodeDir = path.join(root, 'node');
  const nodeMarker = readNodeMarker(nodeDir);
  if (!nodeMarker || nodeMarker.nodeKey !== manifest.nodeKey || nodeMarker.nodeVersion !== manifest.nodeVersion) {
    throw new CliError('runtime_node_incompatible', '归档的 Node marker 无效或与 manifest 不一致', CLI_EXIT.FAILED, {
      reason: 'node_marker_invalid',
    });
  }
  if (nodeMarker.platform !== platform || nodeMarker.arch !== arch) {
    throw new CliError('runtime_node_incompatible', '归档的 Node 运行时不属于当前平台/架构', CLI_EXIT.FAILED, {
      reason: 'node_platform_mismatch',
    });
  }
  if (!existsSync(path.join(nodeDir, nodeBinaryPath(platform)))) {
    throw new CliError('runtime_node_missing', '归档缺少 Node 可执行文件', CLI_EXIT.FAILED, {
      reason: 'node_binary_missing',
    });
  }
  const buildId = `desktop@${version}`;
  const descriptor: RuntimeDescriptor = {
    buildKey: manifest.buildKey,
    depsKey: manifest.depsKey,
    buildId,
    appVersion: version,
    builtAt: manifest.builtAt ?? null,
    platform,
    arch,
    runtimeDir: `runtime/${runtimeDirName(buildId, platform, arch, manifest.buildKey)}`,
  };
  return {
    root,
    manifest: { ...manifest, launcher: 'node', nodeKey: manifest.nodeKey, nodeVersion: manifest.nodeVersion },
    version,
    buildId,
    descriptor,
  };
}
