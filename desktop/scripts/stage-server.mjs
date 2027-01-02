/**
 * Builds a portable stage directory (default `desktop/stage`): everything the
 * server needs to run with either the bundled Node runtime or Electron's Node,
 * with no links back into the repository.
 *
 *   node scripts/stage-server.mjs --arch=arm64
 *   node scripts/stage-server.mjs --platform=linux --arch=x64 \
 *     --stage-dir=desktop/stage-x64 --skip-web-build
 *
 *   <stage>/server       pnpm deploy of @hermit/server
 *   <stage>/web/dist     the built UI
 *   <stage>/node         pinned Node runtime (bin/node or node.exe + LICENSE)
 *
 * The three relative paths the server relies on then resolve inside the stage:
 *   server/src/index.ts        ../../web/dist
 *   server/src/http/api.ts     ../../package.json
 *   server/src/claude/*.ts     ./settings-probe.worker.mjs
 *   server/src/read-model/*.ts ./store-worker.mjs
 */
import { execFileSync } from 'node:child_process';
import {
  accessSync,
  chmodSync,
  constants,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  readSync,
  openSync,
  closeSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  argValue,
  binaryMatchesFormat,
  describeBinaryFormat,
  resolveTargetArch,
  resolveTargetPlatform,
} from './arch.mjs';
import { fetchNodeRuntime } from './fetch-node.mjs';
import {
  NODE_MARKER_FILE,
  RELEASE_MARKER_FILE,
  STAGE_MANIFEST_FILE,
  createReleaseManifest,
  nodeBinaryPath,
  nodeKeyFor,
  readNodeMarker,
  stageManifest,
} from './stage-manifest.mjs';
import { roleLayoutOn } from '../../server/src/feature-flags.ts';
import {
  classifyPlatformPackage,
  claudeBinaryName,
  esbuildBinaryRelativePath,
  findForeignPlatformLeftovers,
  isTargetNodePtyPrebuild,
  pnpmEntryPackageName,
  shouldRemovePnpmEntry,
} from './stage-rules.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const desktopDir = path.join(repoRoot, 'desktop');

const targetArch = resolveTargetArch(process.argv, 'stage');
const targetPlatform = resolveTargetPlatform(process.argv, 'stage');
const targetArchLabel = `${targetPlatform}-${targetArch}`;
const desktopPackage = JSON.parse(readFileSync(path.join(desktopDir, 'package.json'), 'utf8'));
const stageVersion = desktopPackage.version;
if (typeof stageVersion !== 'string' || stageVersion.length === 0) {
  console.error('[stage] desktop/package.json 缺少 version');
  process.exit(1);
}

// Parallel builds get one stage per architecture; the default path stays
// `desktop/stage` for single-architecture builds. `--skip-web-build` lets
// dist-all build the web bundle once and share it.
const stageArg = argValue(process.argv, 'stage-dir');
const stage = stageArg ? path.resolve(repoRoot, stageArg) : path.join(repoRoot, 'desktop', 'stage');

// stage is removed with rmSync below. Only allow directories under desktop/:
// this rejects `--stage-dir=..` and accidental source dirs like `server`.
const stageRelative = path.relative(desktopDir, stage);
if (!stageRelative || stageRelative.startsWith('..') || path.isAbsolute(stageRelative)) {
  console.error(`[stage:${targetArch}] stage 目录必须在 ${desktopDir} 下：${stage}`);
  process.exit(1);
}

const stageServer = path.join(stage, 'server');
const stageNode = path.join(stage, 'node');
const skipWebBuild = process.argv.includes('--skip-web-build');
const log = (message) => console.log(`[stage:${targetArch}] ${message}`);

function run(command, args, cwd = repoRoot) {
  execFileSync(command, args, { cwd, stdio: 'inherit' });
}

function executable(file) {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function makeExecutable(file) {
  if (targetPlatform === 'win32') return;
  try {
    chmodSync(file, 0o755);
  } catch {
    /* permission failures are reported by the executable() checks */
  }
}

function removeDeployJunk() {
  let removed = 0;
  const walk = (relativeDir) => {
    const dir = relativeDir ? path.join(stageServer, relativeDir) : stageServer;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const relative = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      const isTestData = entry.isDirectory() && entry.name === 'testdata';
      const isDeployDesktop = entry.isDirectory() && relative === 'desktop';
      const isBinDir = entry.isDirectory() && entry.name === '.bin';
      const isTestFile = entry.isFile() && entry.name.endsWith('.test.ts');
      if (isTestData || isDeployDesktop || isBinDir || isTestFile) {
        rmSync(full, { recursive: true, force: true });
        removed += 1;
        continue;
      }
      if (entry.isDirectory() && !entry.isSymbolicLink()) walk(relative);
    }
  };
  walk('');
  if (removed > 0) log(`移除 ${removed} 个测试/本地残留`);
}

function listSymlinks(root) {
  const links = [];
  const walk = (relativeDir) => {
    const dir = relativeDir ? path.join(root, relativeDir) : root;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const relative = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        links.push(full);
      } else if (entry.isDirectory()) {
        walk(relative);
      }
    }
  };
  walk('');
  return links;
}

function cleanEscapingLinks() {
  const links = listSymlinks(path.join(stageServer, 'node_modules'));
  let removed = 0;
  for (const link of links) {
    let real;
    try {
      real = realpathSync(link);
    } catch {
      real = null; // dangling
    }
    if (real === null || !(real === stageServer || real.startsWith(stageServer + path.sep))) {
      try {
        unlinkSync(link);
        removed += 1;
      } catch {
        /* raced or already gone */
      }
    }
  }
  if (removed > 0) log(`移除 ${removed} 个指向仓库的链接`);
}

function walkTree(root, visitor) {
  const visit = (relativeDir) => {
    const dir = relativeDir ? path.join(root, relativeDir) : root;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const relative = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      const descend = visitor({ full, relative, entry });
      if (descend !== false && entry.isDirectory() && !entry.isSymbolicLink()) {
        visit(relative);
      }
    }
  };
  visit('');
}

function findNeedleLeaks(root, needles) {
  const needleBuffers = needles.filter(Boolean).map((needle) => ({ needle, bytes: Buffer.from(needle) }));
  const maxNeedle = Math.max(0, ...needleBuffers.map((item) => item.bytes.length));
  const leaks = [];
  const scanFile = (file, relative) => {
    let fd;
    try {
      fd = openSync(file, 'r');
      const chunkSize = 1 << 20;
      const buffer = Buffer.allocUnsafe(chunkSize + maxNeedle);
      let tailLength = 0;
      let first = true;
      for (;;) {
        const read = readSync(fd, buffer, tailLength, chunkSize, null);
        if (read === 0) break;
        const length = tailLength + read;
        const slice = buffer.subarray(0, length);
        if (first) {
          first = false;
          // `grep -I` skips binaries; the signed claude binary contains many
          // strings but not the builder's home path.
          if (slice.includes(0)) return;
        }
        for (const item of needleBuffers) {
          if (slice.includes(item.bytes)) {
            leaks.push({ relative, needle: item.needle });
            return;
          }
        }
        tailLength = Math.min(maxNeedle - 1, length);
        if (tailLength > 0) buffer.copy(buffer, 0, length - tailLength, length);
      }
    } catch {
      /* unreadable file: nothing to leak */
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          /* ignore */
        }
      }
    }
  };
  walkTree(root, ({ full, relative, entry }) => {
    if (entry.isSymbolicLink()) return false;
    if (entry.isFile()) {
      scanFile(full, relative);
      return false;
    }
    return true;
  });
  return leaks;
}

function findPackageDir(pnpmStore, entries, family) {
  for (const entry of entries) {
    const meta = classifyPlatformPackage(entry, pnpmEntryPackageName(entry));
    if (!meta || meta.family !== family) continue;
    if (meta.os !== targetPlatform || meta.arch !== targetArch) continue;
    if (family === 'claude-agent-sdk' && meta.flavor !== '') continue;
    if (family === 'esbuild' && meta.flavor !== '') continue;
    if (family === 'rollup') {
      const expected = targetPlatform === 'linux' ? 'gnu' : targetPlatform === 'win32' ? 'msvc' : '';
      if (meta.flavor !== expected) continue;
    }
    const packageName =
      family === 'claude-agent-sdk'
        ? `@anthropic-ai/claude-agent-sdk-${targetPlatform}-${targetArch}`
        : family === 'esbuild'
          ? `@esbuild/${targetPlatform}-${targetArch}`
          : `@rollup/rollup-${meta.os}-${meta.arch}${meta.flavor ? `-${meta.flavor}` : ''}`;
    const dir = path.join(pnpmStore, entry, 'node_modules', packageName);
    if (existsSync(dir)) return dir;
  }
  return null;
}

function nodePtyRoots(pnpmStore, entries) {
  const roots = new Set();
  const topLevel = path.join(stageServer, 'node_modules', 'node-pty');
  try {
    roots.add(realpathSync(topLevel));
  } catch {
    /* not installed at top level or dangling */
  }
  for (const entry of entries) {
    if (pnpmEntryPackageName(entry) !== 'node-pty') continue;
    const dir = path.join(pnpmStore, entry, 'node_modules', 'node-pty');
    if (existsSync(dir)) roots.add(dir);
  }
  return [...roots];
}

console.log(`[stage:${targetArch}] 清理 ${stage}`);
rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });

if (skipWebBuild) {
  const built = path.join(repoRoot, 'web', 'dist', 'index.html');
  if (!existsSync(built)) {
    console.error(`[stage:${targetArch}] --skip-web-build 但缺少 ${built}`);
    process.exit(1);
  }
  // Reusing web/dist still has to verify @hermit/export build-time assets.
  run(process.execPath, [path.join(repoRoot, 'packages', 'export', 'scripts', 'build-assets.mjs'), '--check']);
  log('跳过 web 构建（复用现有 web/dist，已校验 @hermit/export 资源）');
} else {
  log('构建 web');
  run('pnpm', ['-C', 'web', 'build']);
}

log('复制 web/dist');
cpSync(path.join(repoRoot, 'web', 'dist'), path.join(stage, 'web', 'dist'), {
  recursive: true,
});

log('pnpm deploy server');
run('pnpm', ['--filter', '@hermit/server', 'deploy', '--legacy', '--prod', stageServer]);

removeDeployJunk();

// pnpm writes the build machine's store path into .modules.yaml. The server
// starts with `<node> --import tsx`, resolving executables through packages.
rmSync(path.join(stageServer, 'node_modules', '.modules.yaml'), { force: true });

// The pinned Node runtime is obtained, hash-verified and slimmed to
// bin/node + LICENSE, then validated against the target platform/arch.
log(`准备 Node 运行时（${targetPlatform}-${targetArch}）`);
const nodeRuntime = await fetchNodeRuntime({
  platform: targetPlatform,
  arch: targetArch,
  destDir: stageNode,
  log: (line) => log(`node: ${line}`),
});
if (!nodeRuntime?.nodeKey) throw new Error('Node 运行时准备失败：缺少 nodeKey');
log(`Node v${nodeRuntime.nodeVersion} ${nodeRuntime.nodeKey}`);

// Keep only target platform/arch native packages; removed packages can leave
// dangling links under .pnpm, cleaned below.
const pnpmStore = path.join(stageServer, 'node_modules', '.pnpm');
let pnpmEntries = existsSync(pnpmStore) ? readdirSync(pnpmStore) : [];
const removedPackages = pnpmEntries.filter((entry) => shouldRemovePnpmEntry(entry, targetPlatform, targetArch));
for (const entry of removedPackages) {
  rmSync(path.join(pnpmStore, entry), { recursive: true, force: true });
}
if (removedPackages.length > 0) {
  log(`移除 ${removedPackages.length} 个非 ${targetArchLabel} 平台包`);
}
pnpmEntries = existsSync(pnpmStore) ? readdirSync(pnpmStore) : [];
const leftovers = findForeignPlatformLeftovers(pnpmEntries, targetPlatform, targetArch);
if (leftovers.length > 0) {
  log(`警告：以下包仍含非 ${targetArchLabel} 二进制，未在清理列表中：${leftovers.join(', ')}`);
}

// node-pty prebuilds carry one directory per os/arch. Keep only the target and
// restore spawn-helper's executable bit (POSIX only; win32 has no helper).
const ptyRoots = nodePtyRoots(pnpmStore, pnpmEntries);
const spawnHelpers = [];
for (const root of ptyRoots) {
  const prebuilds = path.join(root, 'prebuilds');
  if (!existsSync(prebuilds)) continue;
  for (const entry of readdirSync(prebuilds, { withFileTypes: true })) {
    const full = path.join(prebuilds, entry.name);
    if (!isTargetNodePtyPrebuild(entry.name, targetPlatform, targetArch)) {
      rmSync(full, { recursive: true, force: true });
      continue;
    }
    if (targetPlatform !== 'win32') {
      const helper = path.join(full, 'spawn-helper');
      if (existsSync(helper)) {
        makeExecutable(helper);
        spawnHelpers.push(helper);
      }
    }
  }
}

// Writer-lock native probe: macOS requires a real target-arch .node; Linux
// tries to build and degrades to unknown; Windows ships without it.
function formatMatches(file) {
  return binaryMatchesFormat(file, targetPlatform, targetArch);
}

function tryBuildWriterLock() {
  try {
    run(process.execPath, [
      path.join(repoRoot, 'server', 'scripts', 'build-writer-lock.mjs'),
      `--arch=${targetArch}`,
      `--platform=${targetPlatform}`,
    ]);
    return true;
  } catch (error) {
    log(`writer-lock 构建失败（${error?.message?.split('\n')[0] ?? error}）`);
    return false;
  }
}

{
  const writerLockRoot = path.join(stageServer, 'native', 'writer-lock');
  const prebuilds = path.join(writerLockRoot, 'prebuilds');
  const targetKey = `${targetPlatform}-${targetArch}`;
  const targetDir = path.join(prebuilds, targetKey);
  const targetFile = path.join(targetDir, 'writer_lock.node');
  if (targetPlatform === 'darwin') {
    if (!existsSync(targetFile)) {
      log(`构建 writer-lock ${targetKey}`);
      const builtOk = tryBuildWriterLock();
      const built = path.join(repoRoot, 'server', 'native', 'writer-lock', 'prebuilds', targetKey, 'writer_lock.node');
      if (builtOk && existsSync(built)) {
        mkdirSync(targetDir, { recursive: true });
        cpSync(built, targetFile);
      }
    }
    if (!existsSync(targetFile)) throw new Error(`缺少 writer-lock ${targetKey}`);
    if (!formatMatches(targetFile)) {
      throw new Error(
        `writer-lock 架构不符：期望 ${targetPlatform}-${targetArch}，实际 ${describeBinaryFormat(targetFile)}`,
      );
    }
    for (const entry of existsSync(prebuilds) ? readdirSync(prebuilds) : []) {
      if (entry !== targetKey) rmSync(path.join(prebuilds, entry), { recursive: true, force: true });
    }
    rmSync(path.join(writerLockRoot, 'build'), { recursive: true, force: true });
    log(`保留 writer-lock ${targetKey}（${targetPlatform}-${targetArch}）`);
  } else if (targetPlatform === 'linux') {
    let usable = existsSync(targetFile) && formatMatches(targetFile);
    if (!usable) {
      log(`尝试构建 writer-lock ${targetKey}`);
      const builtOk = tryBuildWriterLock();
      const built = path.join(repoRoot, 'server', 'native', 'writer-lock', 'prebuilds', targetKey, 'writer_lock.node');
      if (builtOk && existsSync(built)) {
        mkdirSync(targetDir, { recursive: true });
        cpSync(built, targetFile);
        usable = formatMatches(targetFile);
      }
    }
    if (usable) {
      for (const entry of existsSync(prebuilds) ? readdirSync(prebuilds) : []) {
        if (entry !== targetKey) rmSync(path.join(prebuilds, entry), { recursive: true, force: true });
      }
      rmSync(path.join(writerLockRoot, 'build'), { recursive: true, force: true });
      log(`保留 writer-lock ${targetKey}`);
    } else {
      rmSync(writerLockRoot, { recursive: true, force: true });
      log('警告：writer-lock Linux 构建失败，已省略并降级为 unknown');
    }
  } else {
    rmSync(writerLockRoot, { recursive: true, force: true });
    log('Windows 不打包 writer-lock，运行时降级为 unknown');
  }
}

// Workspace links under `.pnpm/node_modules` can still point at the repo
// (`@hermit/server` -> repo/server). Remove every link that escapes the stage.
cleanEscapingLinks();

// Deploy copies package files; make sure non-TS runtime files are present.
const worker = path.join(stageServer, 'src', 'claude', 'settings-probe.worker.mjs');
const parseWorker = path.join(stageServer, 'src', 'costs', 'parse-worker.mjs');
const indexerWorker = path.join(stageServer, 'src', 'costs', 'indexer-worker.mjs');
const storeWorker = path.join(stageServer, 'src', 'read-model', 'store-worker.mjs');

const claudeDir = findPackageDir(pnpmStore, pnpmEntries, 'claude-agent-sdk');
const claudeBinary = claudeDir ? path.join(claudeDir, claudeBinaryName(targetPlatform)) : null;
if (claudeBinary && existsSync(claudeBinary)) makeExecutable(claudeBinary);

const esbuildDir = findPackageDir(pnpmStore, pnpmEntries, 'esbuild');
const esbuildBinary = esbuildDir ? path.join(esbuildDir, esbuildBinaryRelativePath(targetPlatform)) : null;
if (esbuildBinary && existsSync(esbuildBinary)) makeExecutable(esbuildBinary);

// The staged Node binary must exist, have the target executable format, and a
// marker whose formula agrees with its fields.
const nodeMarker = readNodeMarker(stageNode);
const stagedNodeBinary = path.join(stageNode, nodeBinaryPath(targetPlatform));
const expectedNodeKey = nodeMarker
  ? nodeKeyFor(nodeMarker.nodeVersion, nodeMarker.platform, nodeMarker.arch)
  : nodeRuntime.nodeKey;
if (nodeMarker && stagedNodeBinary && existsSync(stagedNodeBinary) && targetPlatform !== 'win32') {
  makeExecutable(stagedNodeBinary);
}

const exportPackage = path.join(stageServer, 'node_modules', '@hermit', 'export');
const platformPackage = path.join(stageServer, 'node_modules', '@hermit', 'platform');
const runtimePackage = path.join(stageServer, 'node_modules', '@hermit', 'runtime');
const exportResources = [
  ['@hermit/export 源码', path.join(exportPackage, 'src', 'index.ts')],
  ['@hermit/export 生成样式模块', path.join(exportPackage, 'src', 'generated', 'styles.ts')],
  ['@hermit/export 生成 locale 模块', path.join(exportPackage, 'src', 'generated', 'locales.ts')],
  ['@hermit/export 生成文案描述符', path.join(exportPackage, 'src', 'generated', 'copy.ts')],
  ['@hermit/export zh-CN.po', path.join(exportPackage, 'locales', 'zh-CN.po')],
  ['@hermit/export en.po', path.join(exportPackage, 'locales', 'en.po')],
  ['@hermit/export zh-TW.po', path.join(exportPackage, 'locales', 'zh-TW.po')],
];

const checks = [
  ['server/src/index.ts', path.join(stageServer, 'src', 'index.ts')],
  ['server/src/server-boot.ts', path.join(stageServer, 'src', 'server-boot.ts')],
  ['server/src/roles/api-main.ts', path.join(stageServer, 'src', 'roles', 'api-main.ts')],
  ['server/src/supervisor/main.ts', path.join(stageServer, 'src', 'supervisor', 'main.ts')],
  ['server/src/ipc/paths.ts', path.join(stageServer, 'src', 'ipc', 'paths.ts')],
  ...exportResources,
  ['esbuild 平台包', esbuildBinary],
  ['settings-probe.worker.mjs', worker],
  ['costs/parse-worker.mjs', parseWorker],
  ['costs/indexer-worker.mjs', indexerWorker],
  ['read-model/store-worker.mjs', storeWorker],
  ['scripts/fix-node-pty.mjs', path.join(stageServer, 'scripts', 'fix-node-pty.mjs')],
  ['tsx package', path.join(stageServer, 'node_modules', 'tsx', 'package.json')],
  ['@hermit/protocol 源码', path.join(stageServer, 'node_modules', '@hermit', 'protocol', 'src', 'index.ts')],
  ['@hermit/platform 源码', path.join(platformPackage, 'src', 'index.ts')],
  ['@hermit/runtime 源码', path.join(runtimePackage, 'src', 'index.ts')],
  ['@hermit/web-shell 源码', path.join(stageServer, 'node_modules', '@hermit', 'web-shell', 'src', 'index.ts')],
  ['web/dist/index.html', path.join(stage, 'web', 'dist', 'index.html')],
  ['claude 二进制', claudeBinary],
  ['Node 二进制', stagedNodeBinary],
  ['Node 标记', path.join(stageNode, NODE_MARKER_FILE)],
];

const problems = [];
for (const [name, file] of checks) {
  if (!file || !existsSync(file)) problems.push(`缺失：${name}（${file ?? '未找到'}）`);
}
if (claudeBinary && existsSync(claudeBinary) && !executable(claudeBinary)) {
  problems.push('不可执行：claude 二进制');
}
if (esbuildBinary && existsSync(esbuildBinary) && !executable(esbuildBinary)) {
  problems.push('不可执行：esbuild 二进制');
}
if (targetPlatform !== 'win32' && !executable(stagedNodeBinary)) {
  if (!existsSync(stagedNodeBinary)) {
    // Already reported as missing above.
  } else {
    problems.push(`不可执行：Node 二进制（${stagedNodeBinary}）`);
  }
}

// Validate the stage node marker against the target and its formula.
if (!nodeMarker) {
  problems.push(`Node 标记无效或缺失（${path.join(stageNode, NODE_MARKER_FILE)}）`);
} else {
  if (nodeMarker.platform !== targetPlatform || nodeMarker.arch !== targetArch) {
    problems.push(`Node 标记平台不符：期望 ${targetArchLabel}，实际 ${nodeMarker.platform}-${nodeMarker.arch}`);
  }
  if (nodeMarker.nodeKey !== expectedNodeKey) {
    problems.push(`Node 标记 nodeKey 公式不符：期望 ${expectedNodeKey}，实际 ${nodeMarker.nodeKey}`);
  }
  if (nodeMarker.nodeVersion !== nodeRuntime.nodeVersion) {
    problems.push(`Node 标记版本不符：期望 ${nodeRuntime.nodeVersion}，实际 ${nodeMarker.nodeVersion}`);
  }
}
if (existsSync(stagedNodeBinary) && !formatMatches(stagedNodeBinary)) {
  problems.push(
    `Node 二进制格式不符：期望 ${targetArchLabel}，实际 ${describeBinaryFormat(stagedNodeBinary)}（${stagedNodeBinary}）`,
  );
}
if (existsSync(stagedNodeBinary) && targetPlatform === process.platform && targetArch === process.arch) {
  try {
    const versionOut = execFileSync(stagedNodeBinary, ['--version'], { encoding: 'utf8' }).trim();
    if (versionOut !== `v${nodeMarker?.nodeVersion ?? nodeRuntime.nodeVersion}`) {
      problems.push(`Node 版本不符：期望 v${nodeMarker?.nodeVersion ?? nodeRuntime.nodeVersion}，实际 ${versionOut}`);
    }
  } catch (error) {
    problems.push(`Node 无法运行：${error?.message ?? error}`);
  }
}

// tsx needs a working esbuild; prove the exact runtime invocation when the
// target matches this host (cross builds are covered by static format checks).
const tsxPackage = path.join(stageServer, 'node_modules', 'tsx', 'package.json');
const hostTarget = targetPlatform === process.platform && targetArch === process.arch;
if (existsSync(tsxPackage) && hostTarget && existsSync(stagedNodeBinary)) {
  try {
    const output = execFileSync(
      stagedNodeBinary,
      ['--import', 'tsx', '-e', 'const n: number = 40 + 2; console.log(n)'],
      { encoding: 'utf8', cwd: stageServer },
    ).trim();
    if (output !== '42') problems.push(`tsx 转译异常：${output}`);
  } catch (error) {
    problems.push(`tsx 无法运行：${error?.message ?? error}`);
  }
} else if (existsSync(tsxPackage)) {
  log(`非宿主目标，跳过 tsx 运行校验（${targetArchLabel}）`);
}

// A workspace dependency must be copied, not left as a symlink into the repo.
for (const [name, dir] of [
  ['@hermit/protocol', path.join(stageServer, 'node_modules', '@hermit', 'protocol')],
  ['@hermit/export', exportPackage],
  ['@hermit/web-shell', path.join(stageServer, 'node_modules', '@hermit', 'web-shell')],
  ['@hermit/platform', platformPackage],
  ['@hermit/runtime', runtimePackage],
]) {
  if (existsSync(dir)) {
    let real;
    try {
      real = realpathSync(dir);
    } catch {
      problems.push(`${name} 是悬空链接，部署物不可移植`);
      continue;
    }
    if (!(real === stageServer || real.startsWith(stageServer + path.sep))) {
      problems.push(`${name} 指向仓库（${real}），部署物不可移植`);
    }
    if (!statSync(real).isDirectory()) {
      problems.push(`${name} 不是复制目录`);
    }
  }
}

if (targetPlatform === 'win32') {
  log('Windows 平台无 node-pty spawn-helper，跳过检查');
  for (const root of ptyRoots) {
    const targetPrebuild = path.join(root, 'prebuilds', `${targetPlatform}-${targetArch}`);
    if (!existsSync(targetPrebuild)) problems.push(`未找到 node-pty prebuilds/${targetPlatform}-${targetArch}`);
  }
} else {
  if (spawnHelpers.length === 0) problems.push(`未找到 node-pty spawn-helper（${targetArchLabel}）`);
  for (const helper of spawnHelpers) {
    makeExecutable(helper);
    if (!executable(helper)) problems.push(`spawn-helper 不可执行：${helper}`);
    if (!formatMatches(helper)) {
      problems.push(`spawn-helper 格式不符：${describeBinaryFormat(helper)}（${helper}）`);
    }
  }
}

// Staged export smoke: the deployed package must render through its compiled
// catalogs and generated stylesheet without the repository.
if (existsSync(exportPackage) && hostTarget && existsSync(stagedNodeBinary) && problems.length === 0) {
  try {
    const smoke = `import { renderSessionExport } from '@hermit/export';
import { EXPORT_COMPONENT_CSS, EXPORT_FAMILY_TOKEN_CSS } from '@hermit/export/css';
const detail = { summary: { id: 'smoke', projectId: 'p', projectPath: '/tmp', title: 'Smoke', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', messageCount: 1, model: null, permissionMode: null, costUsd: null, size: 0 }, items: [{ kind: 'user', id: 'u1', timestamp: null, text: 'hello' }] };
const en = renderSessionExport(detail, 'markdown', { locale: 'en', origin: 'https://example.test', themeFamily: 'graphite', theme: 'light', uiFontSize: 14, codeFontSize: 12 });
const zh = renderSessionExport(detail, 'markdown', { locale: 'zh-CN', origin: 'https://example.test', themeFamily: 'graphite', theme: 'light', uiFontSize: 14, codeFontSize: 12 });
if (!en.includes('**User**') || !zh.includes('**用户**')) throw new Error('locale render mismatch');
if (!EXPORT_FAMILY_TOKEN_CSS.graphite?.includes('--surface:') || !EXPORT_COMPONENT_CSS.includes('--bg:')) throw new Error('stylesheet missing tokens');
console.log('export-smoke-ok');`;
    const output = execFileSync(stagedNodeBinary, ['--import', 'tsx', '--input-type=module', '-e', smoke], {
      encoding: 'utf8',
      cwd: stageServer,
    }).trim();
    if (!output.includes('export-smoke-ok')) problems.push(`staged export smoke 输出异常：${output}`);
  } catch (error) {
    problems.push(`staged export smoke 失败：${error?.message ?? error}`);
  }
}

// A package can exist with the right name but the wrong binary inside; ask the
// file itself which architecture it was built for.
for (const [name, file] of [
  ['claude', claudeBinary],
  ['esbuild', esbuildBinary],
]) {
  if (!file || !existsSync(file)) continue;
  if (!formatMatches(file)) {
    problems.push(`${name} 二进制架构不符：期望 ${targetArchLabel}，实际 ${describeBinaryFormat(file)}（${file}）`);
  }
}

// A published app must not identify the machine that built it.
const leaks = findNeedleLeaks(stage, [os.homedir(), repoRoot]);
if (leaks.length > 0) {
  const lines = leaks.map((leak) => `  ${leak.relative}（含 ${leak.needle}）`).join('\n');
  throw new Error(`stage 仍包含构建机路径：\n${lines}`);
}

if (problems.length > 0) {
  console.error(`\n[stage:${targetArch}] 失败：`);
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}

/**
 * `.hermit-stage.json` lets the desktop shell copy the runtime out of the app
 * bundle without re-hashing the whole dependency tree at launch. The digest
 * covers the actual staged node_modules (including stage transforms), plus the
 * Node key, and carries the stage version used as the single build identity.
 */
const roleLayout = roleLayoutOn(process.env);
const builtAt = new Date().toISOString();
const manifest = stageManifest({
  stageRoot: stage,
  targetPlatform,
  targetArch,
  builtAt,
  version: stageVersion,
  roleLayout,
});
writeFileSync(path.join(stage, STAGE_MANIFEST_FILE), `${JSON.stringify(manifest)}\n`, { mode: 0o644 });
if (roleLayout) {
  if (!manifest.roleKeys) {
    console.error(`[stage:${targetArch}] F4a 已开启但 manifest 缺少 roleKeys`);
    process.exit(1);
  }
  const release = createReleaseManifest({
    buildId: `desktop@${stageVersion}`,
    appVersion: stageVersion,
    builtAt,
    platform: targetPlatform,
    arch: targetArch,
    roleKeys: manifest.roleKeys,
    depsKey: manifest.depsKey,
    nodeKey: manifest.nodeKey,
    runnerPresent: existsSync(path.join(stage, 'server', 'src', 'roles', 'runner-main.ts')),
  });
  if (!release) {
    console.error(`[stage:${targetArch}] 无法生成 ${RELEASE_MARKER_FILE}`);
    process.exit(1);
  }
  const releasePath = path.join(stage, RELEASE_MARKER_FILE);
  const tempRelease = `${releasePath}.${process.pid}.tmp`;
  writeFileSync(tempRelease, `${JSON.stringify(release)}\n`, { mode: 0o600 });
  chmodSync(tempRelease, 0o600);
  renameSync(tempRelease, releasePath);
}

console.log(`\n[stage:${targetArch}] 完成：`);
console.log(`  stage   ${stage}`);
console.log(`  server  ${stageServer}`);
console.log(`  web     ${path.join(stage, 'web', 'dist')}`);
console.log(`  node    ${stagedNodeBinary} (${nodeRuntime.nodeKey})`);
if (claudeBinary) console.log(`  claude  ${claudeBinary} (${Math.round(statSync(claudeBinary).size / 1024 / 1024)}MB)`);
