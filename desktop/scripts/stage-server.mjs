/**
 * Builds a stage directory (default `desktop/stage`): everything the server
 * needs to run under Electron's Node, with no links back into the repository.
 *
 *   node scripts/stage-server.mjs --arch=arm64
 *   node scripts/stage-server.mjs --arch=x64 --stage-dir=desktop/stage-x64 \
 *     --skip-web-build
 *
 *   <stage>/server       pnpm deploy of @hermit/server (with tsx + claude binary)
 *   <stage>/web/dist     the built UI
 *
 * The three relative paths the server relies on then resolve inside the stage:
 *   server/src/index.ts        ../../web/dist
 *   server/src/http/api.ts     ../../package.json
 *   server/src/claude/*.ts     ./settings-probe.worker.mjs
 *   server/src/read-model/*.ts ./store-worker.mjs
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import os from 'node:os';
import {
  accessSync,
  chmodSync,
  constants,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
  unlinkSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { argValue, machOFor, platformFor, resolveTargetArch } from './arch.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

// 产物按目标架构区分：Apple Silicon 上也能给 Intel Mac 打包。`pnpm deploy`
// 会保留两套平台包（见 pnpm-workspace.yaml 的 supportedArchitectures），这里
// 只留下目标架构的那一份，否则每个包都会多带一份约 260MB 的 claude 二进制。
const targetArch = resolveTargetArch(process.argv, 'stage');
const targetPlatform = platformFor(targetArch);
const expectedMachO = machOFor(targetArch);
const otherArch = targetArch === 'arm64' ? 'x64' : 'arm64';

// 并行构建时每个架构一份 stage；默认路径保持单架构构建的原样。
// `--skip-web-build` 让 dist-all 只构建一次 web，两个 stage 共享产物。
const stageArg = argValue(process.argv, 'stage-dir');
const stage = stageArg ? path.resolve(repoRoot, stageArg) : path.join(repoRoot, 'desktop', 'stage');

// 下面会 rmSync(stage)。只允许 desktop/ 下的子目录：既能挡住 `--stage-dir=..`，
// 也能挡住 `--stage-dir=server` 这种把源码目录删掉的误用；electron-builder 的
// extraResources 也只接受 desktop 下的相对路径。
const desktopDir = path.join(repoRoot, 'desktop');
const stageRelative = path.relative(desktopDir, stage);
if (!stageRelative || stageRelative.startsWith('..') || path.isAbsolute(stageRelative)) {
  console.error(`[stage:${targetArch}] stage 目录必须在 ${desktopDir} 下：${stage}`);
  process.exit(1);
}

const stageServer = path.join(stage, 'server');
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

function findClaudeBinary(root) {
  const nodeModules = path.join(root, 'node_modules');
  if (!existsSync(nodeModules)) return null;
  try {
    const entries = execFileSync(
      'find',
      [nodeModules, '-maxdepth', '6', '-path', `*claude-agent-sdk-${targetPlatform}*`, '-name', 'claude', '-type', 'f'],
      { encoding: 'utf8' },
    )
      .trim()
      .split('\n')
      .filter(Boolean);
    return entries[0] ?? null;
  } catch {
    return null;
  }
}

log(`清理 ${stage}`);
rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });

if (skipWebBuild) {
  const built = path.join(repoRoot, 'web', 'dist', 'index.html');
  if (!existsSync(built)) {
    console.error(`[stage:${targetArch}] --skip-web-build 但缺少 ${built}`);
    process.exit(1);
  }
  // 复用 web/dist 时仍必须校验 @hermit/export 的构建期资源：缺失或与源不一致就失败，
  // 不能静默打包上一轮留下的旧 CSS / 旧 locale 模块。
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

// `pnpm deploy` copies the whole package. Local stage leftovers under
// server/desktop and test fixtures are not part of the runtime, and the tests
// carry paths that only make sense on a development machine.
const deployJunk = execFileSync(
  'find',
  [
    stageServer,
    '(',
    '-name',
    '*.test.ts',
    '-o',
    '-name',
    'testdata',
    '-o',
    '-path',
    path.join(stageServer, 'desktop'),
    ')',
    '-print',
  ],
  { encoding: 'utf8' },
)
  .trim()
  .split('\n')
  .filter(Boolean);
for (const entry of deployJunk) rmSync(entry, { recursive: true, force: true });
if (deployJunk.length > 0) log(`移除 ${deployJunk.length} 个测试/本地残留`);

// pnpm writes the build machine's store path into .modules.yaml and the .bin
// shims. The server starts with `node --import tsx` and resolves executables
// through packages, so neither is read at runtime.
rmSync(path.join(stageServer, 'node_modules', '.modules.yaml'), { force: true });
const binDirs = execFileSync('find', [stageServer, '-type', 'd', '-name', '.bin'], { encoding: 'utf8' })
  .trim()
  .split('\n')
  .filter(Boolean);
for (const dir of binDirs) rmSync(dir, { recursive: true, force: true });

// 只保留目标架构的原生包。删掉的包会让 .pnpm 里的符号链接悬空，后面的
// 链接清理会一并移除它们。
const pnpmStore = path.join(stageServer, 'node_modules', '.pnpm');
const pnpmEntries = existsSync(pnpmStore) ? readdirSync(pnpmStore) : [];
const platformPackages = ['@anthropic-ai+claude-agent-sdk-darwin-', '@esbuild+darwin-', '@rollup+rollup-darwin-'];
const removedPackages = pnpmEntries.filter(
  (entry) => platformPackages.some((prefix) => entry.startsWith(prefix)) && entry.includes(`-${otherArch}@`),
);
for (const entry of removedPackages) {
  rmSync(path.join(pnpmStore, entry), { recursive: true, force: true });
}
if (removedPackages.length > 0) {
  log(`移除 ${removedPackages.length} 个非 ${targetArch} 平台包`);
}

// 前缀列表只覆盖当前已知的原生依赖；新增这类依赖时至少让人看见它没被清理。
const leftovers = pnpmEntries.filter(
  (entry) => entry.includes(`darwin-${otherArch}@`) && !removedPackages.includes(entry),
);
if (leftovers.length > 0) {
  log(`警告：以下包仍含 ${otherArch} 二进制，未在清理列表中：${leftovers.join(', ')}`);
}

log('恢复 node-pty spawn-helper 权限');
run(process.execPath, [path.join(stageServer, 'scripts', 'fix-node-pty.mjs')]);

// Writer-lock native probe: keep only the target architecture; macOS stages a
// real .node (building it when missing) and verifies the Mach-O architecture.
{
  const writerLockRoot = path.join(stageServer, 'native', 'writer-lock');
  const prebuilds = path.join(writerLockRoot, 'prebuilds');
  if (targetPlatform === 'darwin') {
    const targetKey = `darwin-${targetArch}`;
    const targetDir = path.join(prebuilds, targetKey);
    const targetFile = path.join(targetDir, 'writer_lock.node');
    if (!existsSync(targetFile)) {
      log(`构建 writer-lock ${targetKey}`);
      run(process.execPath, [
        path.join(repoRoot, 'server', 'scripts', 'build-writer-lock.mjs'),
        `--arch=${targetArch}`,
        '--platform=darwin',
      ]);
      const built = path.join(repoRoot, 'server', 'native', 'writer-lock', 'prebuilds', targetKey, 'writer_lock.node');
      if (!existsSync(built)) throw new Error(`writer-lock 构建产物缺失：${built}`);
      mkdirSync(targetDir, { recursive: true });
      cpSync(built, targetFile);
    }
    if (!existsSync(targetFile)) throw new Error(`缺少 writer-lock ${targetKey}`);
    const fileInfo = execFileSync('file', ['-b', targetFile], { encoding: 'utf8' }).trim();
    if (!fileInfo.includes(expectedMachO)) {
      throw new Error(`writer-lock 架构不符（期望 ${expectedMachO}）：${fileInfo}`);
    }
    for (const entry of existsSync(prebuilds) ? readdirSync(prebuilds) : []) {
      if (entry !== targetKey) rmSync(path.join(prebuilds, entry), { recursive: true, force: true });
    }
    rmSync(path.join(writerLockRoot, 'build'), { recursive: true, force: true });
    log(`保留 writer-lock ${targetKey}（${expectedMachO}）`);
  } else {
    rmSync(writerLockRoot, { recursive: true, force: true });
    log('非 macOS 平台不打包 writer-lock，运行时降级为 unknown');
  }
}

// `pnpm deploy` hoists workspace links under `.pnpm/node_modules` that still
// resolve relative to the repo (`@hermit/server` → `../../../../../../../server`,
// i.e. the repo's own server/). Here they look valid, but electron-builder
// copies the stage deeper into `Contents/Resources`, where they dangle — and a
// dangling symlink invalidates the bundle's signature: `codesign --verify`
// fails with "No such file or directory" even though the binary is signed.
const links = execFileSync('find', [path.join(stageServer, 'node_modules'), '-type', 'l'], { encoding: 'utf8' })
  .trim()
  .split('\n')
  .filter(Boolean);
const escaping = links.filter((link) => {
  let real;
  try {
    real = realpathSync(link);
  } catch {
    return true; // already dangling
  }
  return !(real === stageServer || real.startsWith(stageServer + path.sep));
});
for (const link of escaping) unlinkSync(link);
if (escaping.length > 0) log(`移除 ${escaping.length} 个指向仓库的链接`);

// Deploy copies package files; make sure the non-TS files the runtime needs
// are present even if a future `files` field narrows the package.
const worker = path.join(stageServer, 'src', 'claude', 'settings-probe.worker.mjs');
if (!existsSync(worker)) {
  throw new Error(`缺少 ${worker}`);
}
const parseWorker = path.join(stageServer, 'src', 'costs', 'parse-worker.mjs');
if (!existsSync(parseWorker)) {
  throw new Error(`缺少 ${parseWorker}`);
}
const indexerWorker = path.join(stageServer, 'src', 'costs', 'indexer-worker.mjs');
if (!existsSync(indexerWorker)) {
  throw new Error(`缺少 ${indexerWorker}`);
}
const storeWorker = path.join(stageServer, 'src', 'read-model', 'store-worker.mjs');
if (!existsSync(storeWorker)) {
  throw new Error(`缺少 ${storeWorker}`);
}

const claudeBinary = findClaudeBinary(stageServer);
if (claudeBinary) {
  execFileSync('chmod', ['755', claudeBinary]);
}

// tsx runs TypeScript through esbuild at startup, so the target arch's esbuild
// must be inside the bundle — the one in node_modules is the host's.
const esbuildPackage = pnpmEntries.find((entry) => entry.startsWith(`@esbuild+darwin-${targetArch}@`));
const esbuildBinary = esbuildPackage
  ? path.join(pnpmStore, esbuildPackage, 'node_modules', '@esbuild', `darwin-${targetArch}`, 'bin', 'esbuild')
  : null;

// A published app must not identify the machine that built it. `grep -I`
// skips binaries: the signed claude executable contains many strings, but not
// the builder's home path.
for (const needle of [os.homedir(), repoRoot]) {
  let leaked = '';
  try {
    leaked = execFileSync('grep', ['-rlIF', needle, stage], { encoding: 'utf8' }).trim();
  } catch {
    // grep exits 1 when nothing matches.
  }
  if (leaked) throw new Error(`stage 仍包含构建机路径 ${needle}：\n${leaked}`);
}

const exportPackage = path.join(stageServer, 'node_modules', '@hermit', 'export');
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
  ...exportResources,
  ['esbuild 平台包', esbuildBinary],
  ['settings-probe.worker.mjs', worker],
  ['costs/parse-worker.mjs', parseWorker],
  ['costs/indexer-worker.mjs', indexerWorker],
  ['read-model/store-worker.mjs', storeWorker],
  ['scripts/fix-node-pty.mjs', path.join(stageServer, 'scripts', 'fix-node-pty.mjs')],
  ['tsx package', path.join(stageServer, 'node_modules', 'tsx', 'package.json')],
  ['@hermit/protocol 源码', path.join(stageServer, 'node_modules', '@hermit', 'protocol', 'src', 'index.ts')],
  ['web/dist/index.html', path.join(stage, 'web', 'dist', 'index.html')],
  ['claude 二进制', claudeBinary],
];

const problems = [];
for (const [name, file] of checks) {
  if (!file || !existsSync(file)) problems.push(`缺失：${name}（${file ?? '未找到'}）`);
}
if (claudeBinary && !executable(claudeBinary)) problems.push(`不可执行：claude 二进制`);
// Same class of bug as node-pty's spawn-helper: the bit can be lost in the
// pnpm store, and a cross-build skips the only runtime check below.
if (esbuildBinary && existsSync(esbuildBinary) && !executable(esbuildBinary)) {
  problems.push('不可执行：esbuild 二进制');
}

// tsx needs a working esbuild; prove the exact runtime invocation the desktop
// shell uses, instead of guessing at esbuild's path inside the pnpm store.
// Only meaningful for the host arch: a cross-build has no matching Node to run
// the target arch's esbuild, and the file check below covers that case.
const tsxPackage = path.join(stageServer, 'node_modules', 'tsx', 'package.json');
if (existsSync(tsxPackage) && targetArch === process.arch) {
  try {
    const output = execFileSync(
      process.execPath,
      ['--import', 'tsx', '-e', 'const n: number = 40 + 2; console.log(n)'],
      { encoding: 'utf8', cwd: stageServer },
    ).trim();
    if (output !== '42') problems.push(`tsx 转译异常：${output}`);
  } catch (error) {
    problems.push(`tsx 无法运行：${error?.message ?? error}`);
  }
} else if (existsSync(tsxPackage)) {
  log(`跨架构构建，跳过 tsx 运行校验（${targetArch}）`);
}

// A workspace dependency must be copied, not left as a symlink into the repo.
for (const [name, dir] of [
  ['@hermit/protocol', path.join(stageServer, 'node_modules', '@hermit', 'protocol')],
  ['@hermit/export', exportPackage],
]) {
  if (existsSync(dir)) {
    const real = realpathSync(dir);
    if (!real.startsWith(stageServer + path.sep)) {
      problems.push(`${name} 指向仓库（${real}），部署物不可移植`);
    }
  }
}

// node-pty's spawn-helper for the *target* platform must be executable or the
// terminal dies at spawn. Cross-arch prebuilds ship without the bit, and the
// package's own postinstall only fixes the running machine's arch.
const spawnHelpers = execFileSync(
  'find',
  [path.join(stageServer, 'node_modules'), '-path', `*prebuilds/${targetPlatform}/spawn-helper`],
  { encoding: 'utf8' },
)
  .trim()
  .split('\n')
  .filter(Boolean);
if (spawnHelpers.length === 0) problems.push(`未找到 node-pty spawn-helper（${targetPlatform}）`);
for (const helper of spawnHelpers) {
  chmodSync(helper, 0o755);
  if (!executable(helper)) problems.push(`spawn-helper 不可执行：${helper}`);
}

// Staged export smoke: the deployed package must render through its compiled
// catalogs and generated stylesheet without the repository.
if (existsSync(exportPackage) && targetArch === process.arch && problems.length === 0) {
  try {
    const smoke = `import { renderSessionExport } from '@hermit/export';
import { EXPORT_COMPONENT_CSS, EXPORT_TOKEN_CSS } from '@hermit/export/css';
const detail = { summary: { id: 'smoke', projectId: 'p', projectPath: '/tmp', title: 'Smoke', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', messageCount: 1, model: null, permissionMode: null, costUsd: null, size: 0 }, items: [{ kind: 'user', id: 'u1', timestamp: null, text: 'hello' }] };
const en = renderSessionExport(detail, 'markdown', { locale: 'en', origin: 'https://example.test', themeFamily: 'graphite', theme: 'light', uiFontSize: 14, codeFontSize: 12 });
const zh = renderSessionExport(detail, 'markdown', { locale: 'zh-CN', origin: 'https://example.test', themeFamily: 'graphite', theme: 'light', uiFontSize: 14, codeFontSize: 12 });
if (!en.includes('**User**') || !zh.includes('**用户**')) throw new Error('locale render mismatch');
if (!EXPORT_TOKEN_CSS.includes('--surface:') || !EXPORT_COMPONENT_CSS.includes('--bg:')) throw new Error('stylesheet missing tokens');
console.log('export-smoke-ok');`;
    const output = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', smoke], {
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
  const description = execFileSync('file', ['-b', file], { encoding: 'utf8' });
  if (!description.includes(expectedMachO)) {
    problems.push(`${name} 二进制架构不符：期望 ${expectedMachO}，实际 ${description.trim()}`);
  }
}

if (problems.length > 0) {
  console.error(`\n[stage:${targetArch}] 失败：`);
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}

/**
 * `.hermit-stage.json` lets the desktop shell copy the runtime out of the app
 * bundle without re-hashing the whole dependency tree at launch:
 *   depsKey  changes when the production dependency payload changes
 *            (lockfile, workspace packages, target platform/arch);
 *   buildKey changes when the staged server code or web build changes.
 * A fast rebuild with the same lockfile therefore reuses the copied deps and
 * only copies the small code/web tree (format shared with desktop runtime.ts).
 */
function hashTreeContent(hash, root, { exclude = new Set(), prefix = '' } = {}) {
  const visit = (relativeDir) => {
    const dir = relativeDir ? path.join(root, relativeDir) : root;
    let entries = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const rel = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      if (exclude.has(rel)) continue;
      const full = path.join(dir, entry.name);
      const stats = lstatSync(full);
      if (stats.isSymbolicLink()) {
        hash.update(`${prefix}l:${rel}:${readlinkSync(full)}\n`);
      } else if (stats.isDirectory()) {
        hash.update(`${prefix}d:${rel}\n`);
        visit(rel);
      } else if (stats.isFile()) {
        hash.update(`${prefix}f:${rel}:${stats.size}\n`);
        hash.update(readFileSync(full));
        hash.update('\n');
      }
    }
  };
  visit('');
  return hash;
}

function stageManifest() {
  const depsHash = createHash('sha256');
  depsHash.update(`${targetPlatform}-${targetArch}\0`);
  for (const file of ['pnpm-lock.yaml', 'pnpm-workspace.yaml', 'server/package.json']) {
    const full = path.join(repoRoot, file);
    if (existsSync(full)) {
      depsHash.update(`${file}\n`);
      depsHash.update(readFileSync(full));
      depsHash.update('\n');
    }
  }
  for (const dir of ['packages/protocol', 'packages/export']) {
    const full = path.join(repoRoot, dir);
    if (existsSync(full)) {
      depsHash.update(`${dir}\n`);
      hashTreeContent(depsHash, full, {
        exclude: new Set(['node_modules', 'dist', 'build']),
      });
    }
  }
  const depsKey = depsHash.digest('hex').slice(0, 24);
  const buildHash = createHash('sha256');
  buildHash.update(`${targetPlatform}-${targetArch}\0${depsKey}\0`);
  hashTreeContent(buildHash, stage, {
    exclude: new Set(['server/node_modules', '.hermit-stage.json']),
  });
  const buildKey = buildHash.digest('hex').slice(0, 24);
  return { format: 1, depsKey, buildKey };
}

writeFileSync(path.join(stage, '.hermit-stage.json'), `${JSON.stringify(stageManifest())}\n`, { mode: 0o644 });

console.log(`\n[stage:${targetArch}] 完成：`);
console.log(`  stage   ${stage}`);
console.log(`  server  ${stageServer}`);
console.log(`  web     ${path.join(stage, 'web', 'dist')}`);
if (claudeBinary) console.log(`  claude  ${claudeBinary} (${Math.round(statSync(claudeBinary).size / 1024 / 1024)}MB)`);
