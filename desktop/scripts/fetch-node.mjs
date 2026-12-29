/**
 * Downloads, verifies and caches the pinned official Node runtime.
 *
 *   desktop/node-runtime.json is the single source of truth for the fixed
 *   version and per-platform asset URL + SHA-256.
 *   desktop/.cache/node-runtime/<version>-<platform>-<arch>/ holds the slim
 *   runtime: only bin/node (win32: node.exe), LICENSE and .hermit-node.json.
 *
 * Production staging never skips the pinned version or SHA-256 check. The
 * `--offline` flag / `HERMIT_NODE_BINARY` local binary are only honored with
 * the explicit `--allow-unverified-node` debug/offline-acceptance switch and
 * print an unverified warning.
 */
import { createHash } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { readSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { NODE_MARKER_FILE, nodeBinaryPath, nodeKeyFor, readNodeMarker } from '../../packages/runtime/src/manifest.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
export const DESKTOP_DIR = path.resolve(here, '..');
export const DEFAULT_CONFIG_PATH = path.join(DESKTOP_DIR, 'node-runtime.json');
export const DEFAULT_CACHE_ROOT = path.join(DESKTOP_DIR, '.cache', 'node-runtime');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function log(message) {
  console.log(`[fetch-node] ${message}`);
}

function warn(message) {
  console.warn(`[fetch-node] ${message}`);
}

function fail(message) {
  throw Object.assign(new Error(message), { code: 'runtime_node_missing' });
}

export function loadNodeRuntimeConfig(configPath = DEFAULT_CONFIG_PATH) {
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  if (!config || typeof config !== 'object') throw new Error(`Node runtime 配置无效：${configPath}`);
  if (typeof config.version !== 'string' || !/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(config.version)) {
    throw new Error(`Node runtime 配置缺少有效版本：${configPath}`);
  }
  if (!config.assets || typeof config.assets !== 'object') {
    throw new Error(`Node runtime 配置缺少 assets：${configPath}`);
  }
  return config;
}

export function parseShasums(text, fileName) {
  for (const line of String(text ?? '').split('\n')) {
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$/.exec(line.trim());
    if (!match) continue;
    if (match[2] === fileName || path.basename(match[2]) === fileName) return match[1].toLowerCase();
  }
  return null;
}

function archivePlatform(platform) {
  return platform === 'win32' ? 'win' : platform;
}

export function nodeArchiveName(version, platform, arch) {
  const root = `node-v${version}-${archivePlatform(platform)}-${arch}`;
  return `${root}${platform === 'win32' ? '.zip' : '.tar.gz'}`;
}

function sha256File(file) {
  const hash = createHash('sha256');
  const fd = openSync(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(1 << 20);
    let read = readSync(fd, buffer, 0, buffer.length, null);
    while (read > 0) {
      hash.update(buffer.subarray(0, read));
      read = readSync(fd, buffer, 0, buffer.length, null);
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

function directorySize(directory) {
  let total = 0;
  const visit = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      try {
        if (entry.isDirectory()) visit(full);
        else if (entry.isFile()) total += statSync(full).size;
      } catch {
        /* racing removal */
      }
    }
  };
  visit(directory);
  return total;
}

function runTar(args, options = {}) {
  const result = spawnSync('tar', args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`tar 失败（${result.status}）：${(result.stderr || result.stdout || '').trim()}`);
  }
  return result.stdout ?? '';
}

/** Reject absolute paths, drive letters, and `..` segments before extraction. */
export function validateArchiveListing(listing, rootName) {
  const entries = String(listing ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (entries.length === 0) throw new Error('Node 归档为空');
  for (const entry of entries) {
    const normalized = entry.replace(/\\/g, '/').replace(/\/+$/, '');
    if (!normalized) continue;
    if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
      throw new Error(`Node 归档包含绝对路径：${entry}`);
    }
    const segments = normalized.split('/');
    if (segments.some((segment) => segment === '..')) {
      throw new Error(`Node 归档包含目录穿越：${entry}`);
    }
    if (normalized !== rootName && !normalized.startsWith(`${rootName}/`)) {
      throw new Error(`Node 归档条目不在根目录 ${rootName} 下：${entry}`);
    }
  }
  return entries;
}

function extractArchive(archive, extractDir, platform) {
  if (platform === 'win32') {
    try {
      runTar(['-xf', archive, '-C', extractDir]);
      return;
    } catch (error) {
      const result = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-Command',
          `Expand-Archive -LiteralPath '${archive.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`,
        ],
        { encoding: 'utf8' },
      );
      if (result.error || result.status !== 0) {
        throw new Error(`解压 Node zip 失败：${(result.stderr || error.message || '').trim()}`);
      }
    }
    return;
  }
  runTar(['-xzf', archive, '-C', extractDir]);
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function readLockOwner(file) {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'));
    if (value && typeof value.pid === 'number' && Number.isInteger(value.pid) && value.pid > 0) return value;
  } catch {
    /* unreadable lock */
  }
  return null;
}

async function acquireCacheLock(lockFile, { timeoutMs = 300_000 } = {}) {
  mkdirSync(path.dirname(lockFile), { recursive: true, mode: 0o700 });
  const nonce = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const fd = openSync(lockFile, 'wx', 0o600);
      try {
        writeSync(fd, `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), nonce })}\n`);
      } finally {
        closeSync(fd);
      }
      return {
        file: lockFile,
        nonce,
        release() {
          const owner = readLockOwner(lockFile);
          if (owner && owner.nonce === nonce) {
            try {
              unlinkSync(lockFile);
            } catch {
              /* raced */
            }
          }
        },
      };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      const owner = readLockOwner(lockFile);
      if (!owner || !pidAlive(owner.pid)) {
        try {
          unlinkSync(lockFile);
        } catch {
          /* raced */
        }
        continue;
      }
      if (Date.now() >= deadline) throw new Error(`Node 下载缓存锁超时：${path.basename(lockFile)}`);
      await sleep(100);
    }
  }
}

function verifyHostExecution(binaryPath, version, { strict }) {
  let result;
  try {
    result = spawnSync(binaryPath, ['--version'], { encoding: 'utf8', timeout: 10_000 });
  } catch (error) {
    if (strict) throw new Error(`Node 二进制无法执行：${error?.message ?? error}`);
    return { ok: false, output: String(error?.message ?? error) };
  }
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
  const expected = `v${version}`;
  if (result.error || result.status !== 0 || !output.includes(expected)) {
    if (strict) {
      throw new Error(
        `Node 版本不匹配：期望 ${expected}，实际 ${output || result.error?.message || `退出码 ${result.status}`}`,
      );
    }
    return { ok: false, output: output || String(result.error?.message ?? result.status) };
  }
  return { ok: true, output: expected };
}

function isHostTarget(platform, arch) {
  return process.platform === platform && process.arch === arch;
}

function cacheDirReady(cacheDir, { version, platform, arch, nodeKey }) {
  const marker = readNodeMarker(cacheDir);
  if (
    !marker ||
    marker.nodeKey !== nodeKey ||
    marker.nodeVersion !== version ||
    marker.platform !== platform ||
    marker.arch !== arch
  ) {
    return false;
  }
  const binary = path.join(cacheDir, nodeBinaryPath(platform));
  try {
    if (!statSync(binary).isFile() || statSync(binary).size === 0) return false;
    if (platform !== 'win32') accessSync(binary, constants.X_OK);
  } catch {
    return false;
  }
  if (isHostTarget(platform, arch)) {
    try {
      verifyHostExecution(binary, version, { strict: true });
    } catch {
      return false;
    }
  }
  return true;
}

function writeRuntimeFiles(targetDir, { binarySource, licenseSource, version, platform, arch, nodeKey }) {
  mkdirSync(targetDir, { recursive: true });
  const relativeBinary = nodeBinaryPath(platform);
  const binaryTarget = path.join(targetDir, relativeBinary);
  mkdirSync(path.dirname(binaryTarget), { recursive: true });
  copyFileSync(binarySource, binaryTarget);
  if (platform !== 'win32') chmodSync(binaryTarget, 0o755);
  if (licenseSource && existsSync(licenseSource)) {
    writeFileSync(path.join(targetDir, 'LICENSE'), readFileSync(licenseSource), { mode: 0o644 });
  } else {
    writeFileSync(path.join(targetDir, 'LICENSE'), 'Node.js runtime (unverified local binary)\n', { mode: 0o644 });
  }
  writeFileSync(
    path.join(targetDir, NODE_MARKER_FILE),
    `${JSON.stringify({ format: 1, nodeKey, nodeVersion: version, platform, arch })}\n`,
    { mode: 0o600 },
  );
  return {
    binaryPath: binaryTarget,
    licensePath: path.join(targetDir, 'LICENSE'),
    markerPath: path.join(targetDir, NODE_MARKER_FILE),
  };
}

function copyRuntimeDirectory(sourceDir, destDir, platform) {
  mkdirSync(destDir, { recursive: true });
  const binary = nodeBinaryPath(platform);
  const targetBinary = path.join(destDir, binary);
  mkdirSync(path.dirname(targetBinary), { recursive: true });
  copyFileSync(path.join(sourceDir, binary), targetBinary);
  if (platform !== 'win32') chmodSync(targetBinary, 0o755);
  copyFileSync(path.join(sourceDir, 'LICENSE'), path.join(destDir, 'LICENSE'));
  copyFileSync(path.join(sourceDir, NODE_MARKER_FILE), path.join(destDir, NODE_MARKER_FILE));
  return {
    binaryPath: targetBinary,
    licensePath: path.join(destDir, 'LICENSE'),
    markerPath: path.join(destDir, NODE_MARKER_FILE),
  };
}

async function defaultDownload(url, destFile) {
  const response = await fetch(url, { redirect: 'follow' });
  if (!response.ok || !response.body) {
    throw new Error(`下载 Node 失败：HTTP ${response.status} ${url}`);
  }
  await pipeline(Readable.fromWeb(response.body), createWriteStream(destFile));
}

async function resolveExpectedSha(asset, fileName, version, fetchText) {
  if (typeof asset.sha256 === 'string' && /^[0-9a-fA-F]{64}$/.test(asset.sha256)) {
    return asset.sha256.toLowerCase();
  }
  const shasumsUrl = `https://nodejs.org/dist/v${version}/SHASUMS256.txt`;
  const text = await fetchText(shasumsUrl);
  const sha = parseShasums(text, fileName);
  if (!sha) throw new Error(`SHASUMS256.txt 中缺少 ${fileName}`);
  return sha;
}

/**
 * Ensure the pinned Node runtime exists in the cache and optionally copy the
 * slim layout to `destDir` (the stage's `node/` directory).
 */
export async function fetchNodeRuntime(options = {}) {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const env = options.env ?? process.env;
  const config = options.config ?? loadNodeRuntimeConfig(options.configPath ?? DEFAULT_CONFIG_PATH);
  const version = config.version;
  const assetKey = `${platform}-${arch}`;
  const asset = config.assets?.[assetKey];
  if (!asset || typeof asset.url !== 'string') {
    fail(`Node runtime 缺少 ${assetKey} 资产配置（desktop/node-runtime.json）`);
  }
  const nodeKey = nodeKeyFor(version, platform, arch);
  const cacheRoot = options.cacheRoot ?? DEFAULT_CACHE_ROOT;
  const destDir = options.destDir ? path.resolve(options.destDir) : null;
  const emit = options.log ?? log;
  const warnFn = options.warn ?? warn;
  const suppliedBinary = options.nodeBinary ?? (env.HERMIT_NODE_BINARY || undefined);
  const offline = Boolean(options.offline);
  const allowUnverified = Boolean(options.allowUnverified);

  if ((suppliedBinary || offline) && !allowUnverified) {
    throw new Error(
      '生产 stage 不允许跳过 Node 版本与 SHA-256 校验；--offline / HERMIT_NODE_BINARY 仅在显式 --allow-unverified-node 本地调试开关下可用',
    );
  }

  const baseResult = {
    nodeKey,
    nodeVersion: version,
    version,
    platform,
    arch,
  };

  if (allowUnverified && (suppliedBinary || offline)) {
    warnFn(
      '警告：使用未校验的本地 Node（--allow-unverified-node / --offline / HERMIT_NODE_BINARY），仅限本地调试与离线验收',
    );
    if (suppliedBinary) {
      const source = path.resolve(suppliedBinary);
      if (!existsSync(source)) fail(`HERMIT_NODE_BINARY 不存在：${source}`);
      const root = destDir ?? path.join(cacheRoot, 'unverified', `${version}-${platform}-${arch}`);
      const licenseCandidates = [
        path.join(path.dirname(source), 'LICENSE'),
        path.join(path.dirname(path.dirname(source)), 'LICENSE'),
      ];
      const licenseSource = licenseCandidates.find((candidate) => existsSync(candidate));
      const files = writeRuntimeFiles(root, {
        binarySource: source,
        licenseSource,
        version,
        platform,
        arch,
        nodeKey,
      });
      if (platform !== 'win32') {
        try {
          accessSync(files.binaryPath, constants.X_OK);
        } catch {
          fail(`Node 二进制不可执行：${files.binaryPath}`);
        }
      }
      const checked = verifyHostExecution(files.binaryPath, version, { strict: false });
      if (!checked.ok && isHostTarget(platform, arch)) {
        warnFn(`警告：本地 Node 版本与固定版本 v${version} 不一致（${checked.output}）`);
      }
      const binarySize = statSync(files.binaryPath).size;
      emit(`使用未校验二进制 ${files.binaryPath}（${(binarySize / 1024 / 1024).toFixed(1)}MB）`);
      return {
        ...baseResult,
        ...files,
        nodeDir: root,
        cacheDir: root,
        compressedBytes: 0,
        extractedBytes: binarySize,
        reused: false,
        cached: false,
        unverified: true,
      };
    }
    const offlineDir = path.join(cacheRoot, `${version}-${platform}-${arch}`);
    if (!cacheDirReady(offlineDir, { version, platform, arch, nodeKey })) {
      fail(`--offline 需要已缓存的 Node v${version} ${platform}-${arch}：${offlineDir}`);
    }
    let files;
    if (destDir) files = copyRuntimeDirectory(offlineDir, destDir, platform);
    else
      files = {
        binaryPath: path.join(offlineDir, nodeBinaryPath(platform)),
        licensePath: path.join(offlineDir, 'LICENSE'),
        markerPath: path.join(offlineDir, NODE_MARKER_FILE),
      };
    const binarySize = statSync(files.binaryPath).size;
    emit(`离线使用未校验缓存 ${offlineDir}`);
    return {
      ...baseResult,
      ...files,
      nodeDir: destDir ?? offlineDir,
      cacheDir: offlineDir,
      compressedBytes: 0,
      extractedBytes: binarySize,
      reused: true,
      cached: true,
      unverified: true,
    };
  }

  const cacheDir = path.join(cacheRoot, `${version}-${platform}-${arch}`);
  if (cacheDirReady(cacheDir, { version, platform, arch, nodeKey })) {
    let files;
    if (destDir) files = copyRuntimeDirectory(cacheDir, destDir, platform);
    else
      files = {
        binaryPath: path.join(cacheDir, nodeBinaryPath(platform)),
        licensePath: path.join(cacheDir, 'LICENSE'),
        markerPath: path.join(cacheDir, NODE_MARKER_FILE),
      };
    const extractedBytes = directorySize(destDir ?? cacheDir);
    emit(`复用已校验的 Node v${version} ${platform}-${arch} 缓存（${(extractedBytes / 1024 / 1024).toFixed(1)}MB）`);
    return {
      ...baseResult,
      ...files,
      nodeDir: destDir ?? cacheDir,
      cacheDir,
      compressedBytes: 0,
      extractedBytes,
      reused: true,
      cached: true,
      unverified: false,
    };
  }

  const lock = await acquireCacheLock(path.join(cacheRoot, '.locks', `${version}-${platform}-${arch}.lock`));
  let downloadedBytes = 0;
  let fromCache = false;
  try {
    if (cacheDirReady(cacheDir, { version, platform, arch, nodeKey })) {
      fromCache = true;
    } else {
      const fileName = nodeArchiveName(version, platform, arch);
      const expectedSha = await resolveExpectedSha(
        asset,
        fileName,
        version,
        options.fetchText ??
          (async (url) => {
            const response = await fetch(url, { redirect: 'follow' });
            if (!response.ok) throw new Error(`下载 SHASUMS256.txt 失败：HTTP ${response.status}`);
            return response.text();
          }),
      );
      const tempArchive = path.join(
        cacheRoot,
        `.download-${process.pid}-${Date.now().toString(36)}.${platform === 'win32' ? 'zip' : 'tar.gz'}`,
      );
      mkdirSync(cacheRoot, { recursive: true });
      try {
        const download = options.download ?? defaultDownload;
        await download(asset.url, tempArchive);
        downloadedBytes = statSync(tempArchive).size;
        const actualSha = sha256File(tempArchive);
        if (actualSha !== expectedSha) {
          throw new Error(`Node 归档 SHA-256 不匹配：${fileName} 期望 ${expectedSha}，实际 ${actualSha}`);
        }
        const rootName = `node-v${version}-${archivePlatform(platform)}-${arch}`;
        const listing = runTar(['-tf', tempArchive]);
        validateArchiveListing(listing, rootName);

        const extractDir = mkdtempSync(path.join(cacheRoot, `.extract-${version}-${platform}-${arch}-`));
        const stagingDir = path.join(
          cacheRoot,
          `.tmp-${version}-${platform}-${arch}-${process.pid}-${Date.now().toString(36)}`,
        );
        try {
          extractArchive(tempArchive, extractDir, platform);
          const extractedRoot = path.join(extractDir, rootName);
          const extractedStats = lstatSync(extractedRoot);
          if (extractedStats.isSymbolicLink() || !extractedStats.isDirectory()) {
            throw new Error(`Node 归档根目录不是普通目录：${rootName}`);
          }
          const relativeBinary = nodeBinaryPath(platform);
          const binarySource = path.join(extractedRoot, relativeBinary);
          const licenseSource = path.join(extractedRoot, 'LICENSE');
          for (const [label, candidate] of [
            ['node 二进制', binarySource],
            ['LICENSE', licenseSource],
          ]) {
            const stats = lstatSync(candidate);
            if (stats.isSymbolicLink() || !stats.isFile()) {
              throw new Error(`Node 归档缺少普通文件 ${label}`);
            }
          }
          const files = writeRuntimeFiles(stagingDir, {
            binarySource,
            licenseSource,
            version,
            platform,
            arch,
            nodeKey,
          });
          if (platform !== 'win32') {
            try {
              accessSync(files.binaryPath, constants.X_OK);
            } catch {
              throw new Error('Node 二进制缺少可执行位');
            }
          }
          if (isHostTarget(platform, arch)) verifyHostExecution(files.binaryPath, version, { strict: true });
          rmSync(cacheDir, { recursive: true, force: true });
          renameSync(stagingDir, cacheDir);
        } finally {
          rmSync(extractDir, { recursive: true, force: true });
          rmSync(stagingDir, { recursive: true, force: true });
        }
      } finally {
        rmSync(tempArchive, { force: true });
      }
    }
  } finally {
    lock.release();
  }

  let files;
  if (destDir) files = copyRuntimeDirectory(cacheDir, destDir, platform);
  else
    files = {
      binaryPath: path.join(cacheDir, nodeBinaryPath(platform)),
      licensePath: path.join(cacheDir, 'LICENSE'),
      markerPath: path.join(cacheDir, NODE_MARKER_FILE),
    };
  const extractedBytes = directorySize(destDir ?? cacheDir);
  emit(
    fromCache
      ? `复用已校验的 Node v${version} ${platform}-${arch} 缓存（${(extractedBytes / 1024 / 1024).toFixed(1)}MB）`
      : `Node v${version} ${platform}-${arch} 已校验：压缩 ${(downloadedBytes / 1024 / 1024).toFixed(1)}MB，解压 ${(extractedBytes / 1024 / 1024).toFixed(1)}MB`,
  );
  return {
    ...baseResult,
    ...files,
    nodeDir: destDir ?? cacheDir,
    cacheDir,
    compressedBytes: downloadedBytes,
    extractedBytes,
    reused: fromCache,
    cached: fromCache,
    unverified: false,
  };
}

function argValue(argv, name) {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg.startsWith(`--${name}=`)) return arg.slice(`--${name}=`.length);
    if (arg === `--${name}`) return argv[index + 1] ?? '';
  }
  return null;
}

async function main() {
  const argv = process.argv.slice(2);
  const platform = argValue(argv, 'platform') ?? process.platform;
  const arch = argValue(argv, 'arch') ?? process.arch;
  const dest = argValue(argv, 'dest');
  const cacheRoot = argValue(argv, 'cache-dir') ?? DEFAULT_CACHE_ROOT;
  const configPath = argValue(argv, 'config') ?? DEFAULT_CONFIG_PATH;
  const allowUnverified = argv.includes('--allow-unverified-node');
  const offline = argv.includes('--offline');
  const result = await fetchNodeRuntime({
    platform,
    arch,
    destDir: dest ? path.resolve(dest) : undefined,
    cacheRoot,
    configPath,
    allowUnverified,
    offline,
  });
  if (argv.includes('--json')) process.stdout.write(`${JSON.stringify(result)}\n`);
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
const modulePath = fileURLToPath(import.meta.url);
if (invokedPath === modulePath) {
  main().catch((error) => {
    console.error(`[fetch-node] ${error?.message ?? error}`);
    process.exit(1);
  });
}
