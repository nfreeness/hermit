import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// `pnpm dev` 前的依赖守卫：拉取新增 workspace 依赖的提交后，锁文件会更新但
// node_modules 不会；解析不到 workspace 包时 Vite 只报一句 Rollup failed to
// resolve import，看不出根因。这里只读检查，不自动安装：多个 worktree 并行
// dev 时自动 install 会长时间卡住启动。

export const FIX_HINT = '当前工作区运行 pnpm install --frozen-lockfile';

/** 展开 pnpm-workspace.yaml 的 packages 列表（只支持字面路径与末尾 `/*`）。 */
export function workspacePackageDirs(root) {
  const dirs = [root];
  const workspaceFile = path.join(root, 'pnpm-workspace.yaml');
  if (!existsSync(workspaceFile)) return dirs;
  const lines = readFileSync(workspaceFile, 'utf8').split('\n');
  let inPackages = false;
  for (const line of lines) {
    if (!inPackages) {
      if (/^packages:\s*(?:#.*)?$/.test(line)) inPackages = true;
      continue;
    }
    const item = line.match(/^\s+-\s*['"]?([^'"#\s]+)['"]?\s*(?:#.*)?$/);
    if (!item) {
      if (line.trim() && !line.trimStart().startsWith('#')) inPackages = false;
      continue;
    }
    const pattern = item[1].replace(/\/+$/, '');
    if (pattern.endsWith('/*')) {
      const base = path.join(root, pattern.slice(0, -2));
      if (!existsSync(base)) continue;
      for (const entry of readdirSync(base).sort()) {
        const dir = path.join(base, entry);
        if (existsSync(path.join(dir, 'package.json'))) dirs.push(dir);
      }
    } else {
      const dir = path.join(root, pattern);
      if (existsSync(path.join(dir, 'package.json'))) dirs.push(dir);
    }
  }
  return dirs;
}

function workspaceDeps(dir) {
  const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
  const deps = [];
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    for (const [name, spec] of Object.entries(pkg[field] ?? {})) {
      if (typeof spec === 'string' && spec.startsWith('workspace:')) deps.push(name);
    }
  }
  return deps;
}

/** 返回阻塞启动的问题列表；空数组表示依赖完整。 */
export function checkDeps(root) {
  const problems = [];
  const installedLock = path.join(root, 'node_modules', '.pnpm', 'lock.yaml');
  const repoLock = path.join(root, 'pnpm-lock.yaml');
  if (!existsSync(path.join(root, 'node_modules')) || !existsSync(installedLock)) {
    problems.push('node_modules 不存在或不完整');
    return problems;
  }
  if (existsSync(repoLock)) {
    const expected = readFileSync(repoLock);
    const installed = readFileSync(installedLock);
    if (!expected.equals(installed)) {
      problems.push('pnpm-lock.yaml 比已安装的依赖新（node_modules/.pnpm/lock.yaml 与它不一致）');
    }
  }
  for (const dir of workspacePackageDirs(root)) {
    const rel = path.relative(root, dir) || '.';
    for (const name of workspaceDeps(dir)) {
      const link = path.join(dir, 'node_modules', name);
      if (!existsSync(link) || !lstatSync(link).isSymbolicLink()) {
        problems.push(`${rel} 缺少 workspace 依赖 ${name} 的链接`);
      }
    }
  }
  return problems;
}

const entry = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (entry === fileURLToPath(import.meta.url)) {
  const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
  const problems = checkDeps(root);
  if (problems.length > 0) {
    console.error('[ensure-deps] 依赖不完整，无法启动 dev：');
    for (const problem of problems) console.error(`  - ${problem}`);
    console.error(`[ensure-deps] ${FIX_HINT}`);
    process.exit(1);
  }
}
