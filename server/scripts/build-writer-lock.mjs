#!/usr/bin/env node
/**
 * Build the Codex writer-lock native probe for one target architecture.
 *
 *   node scripts/build-writer-lock.mjs [--arch=arm64|x64] [--platform=darwin]
 *
 * Output: native/writer-lock/prebuilds/<platform>-<arch>/writer_lock.node.
 * Prebuilds are not committed; desktop staging builds or selects one.
 */
import { execFileSync } from 'node:child_process';
import { accessSync, constants, cpSync, existsSync, mkdirSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.resolve(scriptDir, '..');
const nativeDir = path.join(serverDir, 'native', 'writer-lock');

function argValue(argv, name) {
  const prefix = `--${name}=`;
  const found = argv.find((arg) => arg.startsWith(prefix));
  return found ? found.slice(prefix.length) : undefined;
}

const arch = argValue(process.argv, 'arch') ?? process.arch;
const platform = argValue(process.argv, 'platform') ?? process.platform;
if (!/^(arm64|x64)$/.test(arch)) {
  console.error(`[writer-lock] 不支持的架构：${arch}`);
  process.exit(1);
}
if (!/^(darwin|linux|win32)$/.test(platform)) {
  console.error(`[writer-lock] 不支持的平台：${platform}`);
  process.exit(1);
}

function resolveNodeGyp() {
  try {
    return require.resolve('node-gyp/bin/node-gyp.js', { paths: [serverDir] });
  } catch {
    // Fall back to the node-gyp bundled with the npm that launched us.
  }
  const candidates = [];
  const execDir = path.dirname(realpathSync(process.execPath));
  candidates.push(path.join(execDir, 'node_modules', 'npm', 'node_modules', 'node-gyp', 'bin', 'node-gyp.js'));
  candidates.push(
    path.join(execDir, '..', 'lib', 'node_modules', 'npm', 'node_modules', 'node-gyp', 'bin', 'node-gyp.js'),
  );
  if (process.env.npm_execpath) {
    const npmDir = path.dirname(path.dirname(realpathSync(process.env.npm_execpath)));
    candidates.push(path.join(npmDir, 'node_modules', 'node-gyp', 'bin', 'node-gyp.js'));
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function findNodedir() {
  const given = process.env.npm_config_nodedir || process.env.NODEDIR;
  if (given) {
    const resolved = path.resolve(given);
    if (existsSync(path.join(resolved, 'include', 'node', 'node_api.h'))) return resolved;
    console.error(`[writer-lock] npm_config_nodedir 缺少 include/node/node_api.h：${resolved}`);
    process.exit(1);
  }
  const exec = realpathSync(process.execPath);
  const execDir = path.dirname(exec);
  const candidates = [execDir, path.dirname(execDir), path.join(path.dirname(execDir), 'include', 'node')];
  for (const candidate of candidates) {
    if (existsSync(path.join(candidate, 'include', 'node', 'node_api.h'))) return candidate;
  }
  console.error('[writer-lock] 找不到 Node 头文件（include/node/node_api.h）；请设置 npm_config_nodedir');
  process.exit(1);
}

if (platform !== 'darwin' && platform !== 'linux') {
  // macOS requires the native probe; Linux tries to build and degrades in
  // stage-server when the toolchain is unavailable; Windows omits it.
  console.log(`[writer-lock] 跳过平台：${platform}-${arch}`);
  process.exit(0);
}

const nodeGyp = resolveNodeGyp();
if (!nodeGyp) {
  console.error('[writer-lock] 找不到 node-gyp；请安装 devDependency 或使用自带 node-gyp 的 npm');
  process.exit(1);
}
const nodedir = findNodedir();
const args = [nodeGyp, 'rebuild', `--nodedir=${nodedir}`, `--arch=${arch}`, `--platform=${platform}`];
execFileSync(process.execPath, args, { cwd: nativeDir, stdio: 'inherit' });

const built = path.join(nativeDir, 'build', 'Release', 'writer_lock.node');
if (!existsSync(built)) {
  console.error(`[writer-lock] 构建产物缺失：${built}`);
  process.exit(1);
}
const outDir = path.join(nativeDir, 'prebuilds', `${platform}-${arch}`);
mkdirSync(outDir, { recursive: true });
const out = path.join(outDir, 'writer_lock.node');
cpSync(built, out);
try {
  accessSync(out, constants.R_OK);
} catch {
  console.error(`[writer-lock] 无法读取构建产物：${out}`);
  process.exit(1);
}
console.log(`[writer-lock] 构建完成：${path.relative(serverDir, out)}`);
