import { execFileSync, spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 一次构建多个架构，并让每个架构的 stage / electron-builder 输出互相隔离。
 *
 *   node scripts/dist-all.mjs                 # arm64 + x64
 *   node scripts/dist-all.mjs --arch=arm64    # 只构建一个
 *   node scripts/dist-all.mjs --no-notarize   # 跳过公证
 *   node scripts/dist-all.mjs --fast          # 不公证、不打 dmg，只留 Hermit.app
 *   node scripts/dist-all.mjs --keep-work     # 保留 stage-<arch> / dist-<arch>
 *   node scripts/dist-all.mjs --serial        # 串行构建（notarytool 并发会崩）
 *
 * web 与 Electron main 只构建一次，两个架构并行跑 dist.mjs。每个架构用
 * `stage-<arch>` 与 `dist-<arch>`，避免 electron-builder 的图标缓存、
 * builder-debug.yml 等中间文件互相覆盖；成功后 dmg 汇总到 desktop/dist，
 * 中间目录默认删除。
 *
 * `--fast` 是本地验证模式：它同时等于 `--no-notarize` 和给子进程的 `--no-dmg`，
 * 没有 dmg 可汇总，于是把每个架构的 `Hermit.app` 放进 `dist/mac-<arch>/`，
 * `desktop:install` 可以直接装。
 */
const desktop = fileURLToPath(new URL('..', import.meta.url));
const repoRoot = path.dirname(desktop);
const appVersion = JSON.parse(readFileSync(path.join(desktop, 'package.json'), 'utf8')).version;

const ARCHES = ['arm64', 'x64'];
const fast = process.argv.includes('--fast');
const skipNotarize = fast || process.argv.includes('--no-notarize');
const keepWork = process.argv.includes('--keep-work');
/** notarytool 并发提交会 SIGBUS；--serial 或 HERMIT_DIST_SERIAL=1 改为逐架构构建。 */
const serial = process.argv.includes('--serial') || process.env.HERMIT_DIST_SERIAL === '1';

function parseArches(argv) {
  const values = [];
  let sawArch = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    let value = null;
    if (arg.startsWith('--arch=')) {
      value = arg.slice('--arch='.length);
    } else if (arg === '--arch') {
      value = argv[++i];
    } else {
      continue;
    }

    sawArch = true;
    if (!value) {
      console.error('[dist-all] --arch 需要一个值（arm64 / x64，或逗号分隔）');
      process.exit(1);
    }
    values.push(...value.split(','));
  }

  if (!sawArch) return ARCHES;
  const unique = [...new Set(values.filter(Boolean))];
  if (unique.length === 0) {
    console.error('[dist-all] --arch 没有解析出任何架构');
    process.exit(1);
  }
  for (const arch of unique) {
    if (!ARCHES.includes(arch)) {
      console.error(`[dist-all] 不支持的架构：${arch}（只支持 arm64 / x64）`);
      process.exit(1);
    }
  }
  return unique;
}

const arches = parseArches(process.argv);
const startedAt = Date.now();

function step(command, args) {
  execFileSync(command, args, { cwd: repoRoot, stdio: 'inherit' });
}

console.log(`[dist-all] 架构 ${arches.join(' + ')}`);
console.log('[dist-all] 构建 web（两个架构共用）');
step('pnpm', ['-C', 'web', 'build']);

console.log('[dist-all] 编译 Electron main（两个架构共用）');
step(process.execPath, [path.join(desktop, 'scripts', 'build-main.mjs')]);

mkdirSync(path.join(desktop, 'dist'), { recursive: true });

function buildArch(arch) {
  const stageDir = path.join(desktop, `stage-${arch}`);
  const outputDir = path.join(desktop, `dist-${arch}`);
  const logFile = path.join(desktop, 'dist', `build-${arch}.log`);
  const args = [
    path.join(desktop, 'scripts', 'dist.mjs'),
    `--arch=${arch}`,
    `--stage-dir=${stageDir}`,
    `--output-dir=${outputDir}`,
    '--skip-web-build',
    '--skip-main-build',
  ];
  if (skipNotarize) args.push('--no-notarize');
  if (fast) {
    args.push('--no-dmg');
    args.push('--no-zip');
  }

  // 上一次失败可能留下半个 app；每次从干净的输出目录开始，避免陈旧的
  // 文件混进新的签名和公证。stage 由 stage-server 自己重建。
  rmSync(outputDir, { recursive: true, force: true });

  console.log(`[dist-all] 启动 ${arch}，日志 ${path.relative(repoRoot, logFile)}`);
  const fd = openSync(logFile, 'w');
  let child;
  try {
    child = spawn(process.execPath, args, {
      cwd: repoRoot,
      env: process.env,
      stdio: ['ignore', fd, fd],
    });
  } catch (error) {
    closeSync(fd);
    return Promise.resolve({ arch, code: 1, signal: null, error, stageDir, outputDir, logFile });
  }
  closeSync(fd);

  return new Promise((resolve) => {
    child.on('error', (error) => resolve({ arch, code: 1, signal: null, error, stageDir, outputDir, logFile }));
    child.on('exit', (code, signal) => resolve({ arch, code, signal, stageDir, outputDir, logFile }));
  });
}

const results = [];
if (serial) {
  console.log('[dist-all] 串行构建（公证工具并发会崩）');
  for (const arch of arches) results.push(await buildArch(arch));
} else {
  results.push(...(await Promise.all(arches.map(buildArch))));
}

let failed = false;
for (const result of results) {
  if (result.code !== 0) {
    failed = true;
    console.error(`\n[dist-all] ${result.arch} 失败（${result.signal ?? result.code}）`);
    if (result.error) console.error(result.error.message);
    if (existsSync(result.logFile)) {
      const lines = readFileSync(result.logFile, 'utf8').trimEnd().split('\n');
      console.error(`[dist-all] ${result.arch} 日志末尾：`);
      for (const line of lines.slice(-25)) console.error(`  ${line}`);
    }
    continue;
  }

  if (fast) {
    const appDir = path.join(result.outputDir, `mac-${result.arch}`);
    if (!existsSync(appDir)) {
      failed = true;
      console.error(`\n[dist-all] ${result.arch} 已退出但缺少 ${appDir}`);
      continue;
    }
    // 本地验证装的是 .app，放进 dist/mac-<arch> 让 desktop:install 直接可用。
    const target = path.join(desktop, 'dist', `mac-${result.arch}`);
    rmSync(target, { recursive: true, force: true });
    renameSync(appDir, target);
    console.log(`[dist-all] ${result.arch} 完成：${path.relative(repoRoot, path.join(target, 'Hermit.app'))}`);
    continue;
  }

  const dmg = path.join(result.outputDir, `Hermit-${appVersion}-${result.arch}.dmg`);
  if (!existsSync(dmg)) {
    failed = true;
    console.error(`\n[dist-all] ${result.arch} 已退出但缺少 ${dmg}`);
    continue;
  }
  const metaFile = path.join(result.outputDir, `update-mac-${result.arch}.json`);
  if (!existsSync(metaFile)) {
    failed = true;
    console.error(`\n[dist-all] ${result.arch} 已退出但缺少 ${metaFile}`);
    continue;
  }
  const meta = JSON.parse(readFileSync(metaFile, 'utf8'));
  const archive = path.join(result.outputDir, meta.file);
  const blockmap = `${archive}.blockmap`;
  if (!existsSync(archive) || !existsSync(blockmap)) {
    failed = true;
    console.error(`\n[dist-all] ${result.arch} 缺少更新归档或 blockmap：${archive}`);
    continue;
  }
  const target = path.join(desktop, 'dist', `Hermit-${appVersion}-${result.arch}.dmg`);
  renameSync(dmg, target);
  renameSync(archive, path.join(desktop, 'dist', meta.file));
  renameSync(blockmap, path.join(desktop, 'dist', `${meta.file}.blockmap`));
  renameSync(metaFile, path.join(desktop, 'dist', `update-mac-${result.arch}.json`));
  console.log(`[dist-all] ${result.arch} 完成：${path.relative(repoRoot, target)} + ${meta.file}`);
}

if (!keepWork) {
  for (const result of results) {
    // 失败时保留现场，便于查看日志和复现；成功才清理中间目录。
    if (result.code !== 0) continue;
    rmSync(result.stageDir, { recursive: true, force: true });
    rmSync(result.outputDir, { recursive: true, force: true });
  }
} else {
  console.log('[dist-all] --keep-work：保留 stage-<arch> / dist-<arch>');
}

const seconds = Math.round((Date.now() - startedAt) / 1000);
if (failed) {
  console.error(`\n[dist-all] 有架构失败，耗时 ${seconds}s；失败架构的中间目录已保留`);
  process.exit(1);
}

if (!fast) {
  step(process.execPath, [path.join(desktop, 'scripts', 'update-manifest.mjs')]);
}

console.log(`\n[dist-all] 全部完成，耗时 ${seconds}s：`);
for (const arch of arches) {
  if (fast) {
    const app = path.join(desktop, 'dist', `mac-${arch}`, 'Hermit.app');
    if (existsSync(app)) console.log(`  ${arch}  ${path.relative(repoRoot, app)}`);
    continue;
  }
  const file = path.join(desktop, 'dist', `Hermit-${appVersion}-${arch}.dmg`);
  if (existsSync(file)) {
    console.log(`  ${arch}  ${path.relative(repoRoot, file)} (${Math.round(statSync(file).size / 1024 / 1024)}MB)`);
  }
}
if (!fast) {
  const manifest = path.join(desktop, 'dist', 'latest-mac.yml');
  if (existsSync(manifest)) console.log(`  feed ${path.relative(repoRoot, manifest)}`);
}
