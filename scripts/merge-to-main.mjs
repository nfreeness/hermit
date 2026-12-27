#!/usr/bin/env node
/**
 * 合并前门禁：
 *   --local：不碰远端。在当前分支按 `git diff main...HEAD` 分类本地跑对应检查，
 *            全绿才 ff 合并进本地 main（日常合并，复用 ci-scope 的分类）。
 *   默认：推分支 → 对分支跑全量远端 CI → 绿了才 ff 合并并推 main（同步远端/发版）。
 *
 * 不发 PR 也能用：`workflow_dispatch` 对任意 ref 生效，跑的是和 PR 完全
 * 相同的 verify + 全量 e2e。main 只在合并后跑一次确认，不再当试验场。
 *
 * 用法：
 *   pnpm merge:local                              # 本地门禁后合并当前分支到本地 main
 *   node scripts/merge-to-main.mjs                # 远端 CI 门禁，合并并推 main
 *   node scripts/merge-to-main.mjs feat/foo       # 合并指定分支（远端门禁）
 *   node scripts/merge-to-main.mjs --dry-run      # 只打印会执行的写操作
 *   node scripts/merge-to-main.mjs --skip-ci      # 已在本地跑过全量，跳过远端
 *
 * 前置条件：分支已提交、工作区干净、当前分支不是 main、gh 已登录（远端模式）。
 * 合并前会确认主工作区在 main 且干净；不做 rebase，落后时提示先 rebase。
 */

import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { classifyChanges } from './ci-scope.mjs';

const CI_TIMEOUT_MS = 45 * 60 * 1000;
const POLL_MS = 20 * 1000;

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const skipCi = args.includes('--skip-ci');
const local = args.includes('--local');
const branchArg = args.find((arg) => !arg.startsWith('--'));

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();

function main() {
  if (local && skipCi) fail('--local 与 --skip-ci 只能二选一。');
  const headBranch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
  const branch = branchArg || headBranch;
  if (branch === 'main') fail('当前在 main 上；合并门禁只对功能分支生效。');
  if (branch === 'HEAD') fail('当前是 detached HEAD；先切到功能分支。');
  if (local && branch !== headBranch) {
    fail(`--local 在当前 checkout 上跑检查，需要 checkout ${branch}（当前 ${headBranch}）。`);
  }
  if ((local || !branchArg) && git(['status', '--porcelain'])) {
    fail('工作区有未提交改动；先提交再合并。');
  }

  const mainWorktree = findMainWorktree();
  if (!mainWorktree) fail('找不到 main 的工作区；无法 ff 合并。');
  if (!isAncestor(mainWorktree, 'main', branch)) {
    fail(`${branch} 落后 main；先在分支上 rebase main，再跑合并门禁。`);
  }

  if (local) {
    mergeLocal(branch, mainWorktree);
    return;
  }

  printScope(branch);
  checkHistory(branch);

  if (!skipCi) {
    step(`推送分支 ${branch}`);
    write(['git', 'push', '-u', 'origin', branch]);

    step('对分支跑全量 CI');
    if (dryRun) {
      console.log(`  gh workflow run CI --ref ${branch}`);
      console.log('  gh run list --workflow CI --branch …（等待全量 CI 完成）');
    } else {
      const known = new Set(listRuns(branch).map((entry) => entry.databaseId));
      run(['gh', 'workflow', 'run', 'CI', '--ref', branch]);
      const result = waitForCi(branch, known);
      if (result.conclusion !== 'success') {
        fail(`CI 未通过（${result.conclusion ?? result.status}）：${result.url ?? ''}`);
      }
      step(`CI 通过：${result.url ?? result.databaseId}`);
    }
  } else {
    step('跳过远端 CI（--skip-ci）');
  }

  confirmMainWorktree(mainWorktree);

  step(`ff 合并 ${branch} → main`);
  write(['git', '-C', mainWorktree, 'merge', '--ff-only', branch]);

  step('推送 main');
  write(['git', '-C', mainWorktree, 'push', 'origin', 'main']);

  printCleanup(branch, mainWorktree);
}

/** 本地门禁：按分支 diff 分类，逐项在本机跑完，全绿才 ff 合并进本地 main。 */
function mergeLocal(branch, mainWorktree) {
  const files = git(['diff', '--name-only', `main...${branch}`])
    .split('\n')
    .filter(Boolean);
  const scope = classifyChanges(files);
  step(`改动范围：${scope.scope}`);
  console.log(
    `  check=是  docs=是  typecheck=${yn(scope.run_typecheck)}  单测=${yn(scope.run_unit)}  server 测试=${yn(scope.run_server_tests)}  web 构建=${yn(scope.run_web_build)}  分片 e2e=${yn(scope.run_e2e)}  perf=${yn(scope.run_perf)}`,
  );
  checkHistory(branch);

  const steps = localGateSteps(scope);
  for (const [index, item] of steps.entries()) {
    step(`本地门禁 ${index + 1}/${steps.length}：${item.label}`);
    if (dryRun) {
      console.log(`  ${item.describe ?? item.command.join(' ')}`);
      continue;
    }
    const started = Date.now();
    runLocalStep(item);
    console.log(`  通过（${Math.round((Date.now() - started) / 1000)}s）`);
  }

  confirmMainWorktree(mainWorktree);

  step(`ff 合并 ${branch} → main（仅本地，不推送）`);
  write(['git', '-C', mainWorktree, 'merge', '--ff-only', branch]);

  if (dryRun) console.log('  （dry-run：以上检查与合并均未执行）');
  else console.log('  本地 main 已更新，未推送远端。');
  printCleanup(branch, mainWorktree);
}

/**
 * 与 .github/workflows/ci.yml 同一组检查，按 ci-scope 的标志裁剪。
 * perf 在 e2e 之前跑：它对机器负载敏感，不能被并行 Chromium 余热干扰。
 */
export function localGateSteps(scope) {
  const steps = [
    { label: '格式与 lint', command: ['pnpm', 'check'] },
    { label: '文档链接', command: ['pnpm', 'check:docs'] },
  ];
  if (scope.run_typecheck) {
    steps.push(
      { label: 'CSS 未引用选择器', command: ['pnpm', 'check:css'] },
      { label: '死代码', command: ['pnpm', 'deadcode'] },
      { label: '类型检查', command: ['pnpm', 'typecheck'] },
    );
  }
  if (scope.run_unit) steps.push({ label: '单元测试', command: ['pnpm', 'test:unit'] });
  if (scope.run_server_tests) steps.push({ label: '服务端测试', command: ['pnpm', 'test:server'] });
  if (scope.run_web_build) {
    steps.push({
      label: 'i18n catalog 同步',
      describe: 'pnpm -C web exec lingui extract --clean 且 web/src/locales 无改动',
      run: checkI18nCatalogs,
    });
    steps.push(
      { label: 'Web 构建', command: ['pnpm', '-C', 'web', 'run', 'build'] },
      { label: '发布构建剥离检查', command: ['pnpm', 'perf:check-release'] },
    );
  }
  if (scope.run_perf) {
    steps.push({
      label: '性能门禁（基准 main）',
      command: ['pnpm', 'perf:gate'],
      env: { PERF_GATE_BASE_REF: 'main' },
    });
  }
  if (scope.run_e2e) {
    steps.push({
      label: '全量 e2e（分片，与 CI 同档重试）',
      command: ['node', 'scripts/e2e-sharded.mjs'],
      // 与 CI 相同：首次失败重试一次并由 flaky reporter 点名（时序抖动
      // 不算回归，但 flake 仍可见）；不允许外部实例 URL 漏进来。
      env: { CI: '1', HERMIT_URL: '' },
    });
  }
  return steps;
}

function checkI18nCatalogs() {
  exec(['pnpm', '-C', 'web', 'exec', 'lingui', 'extract', '--clean'], {}, { capture: false });
  const dirty = exec(['git', 'status', '--porcelain', '--', 'web/src/locales'], {});
  if (dirty.trim()) {
    throw new Error(
      `locale catalogs 未同步：\n${dirty.trim()}\n运行 \`pnpm -C web exec lingui extract --clean\` 后提交，再重跑合并门禁。`,
    );
  }
}

function runLocalStep(item) {
  try {
    if (item.command) exec(item.command, item.env ?? {}, { capture: false });
    else item.run();
  } catch (error) {
    fail(`${item.label} 未通过，本地门禁中止；未合并。\n${error.message}`);
  }
}

function exec(command, extraEnv, { capture = true } = {}) {
  const env = { ...process.env };
  for (const [key, value] of Object.entries(extraEnv)) {
    if (value === '') delete env[key];
    else env[key] = value;
  }
  try {
    return capture
      ? execFileSync(command[0], command.slice(1), { encoding: 'utf8', env, stdio: 'pipe' })
      : execFileSync(command[0], command.slice(1), { env, stdio: 'inherit' });
  } catch (error) {
    const output = [error.stdout, error.stderr].filter(Boolean).join('');
    const detail = output.trim() || error.message;
    throw new Error(`命令失败：${command.join(' ')}\n${detail}`);
  }
}

function confirmMainWorktree(mainWorktree) {
  step('确认主工作区可合并');
  if (gitAt(mainWorktree, ['rev-parse', '--abbrev-ref', 'HEAD']) !== 'main') {
    fail(`主工作区 ${mainWorktree} 不在 main 上；先切回 main。`);
  }
  if (gitAt(mainWorktree, ['status', '--porcelain'])) {
    fail(`主工作区 ${mainWorktree} 有未提交改动；先处理干净。`);
  }
}

function printCleanup(branch, mainWorktree) {
  step('收尾建议：');
  console.log(`  git -C ${mainWorktree} worktree remove ${git(['rev-parse', '--show-toplevel'])}`);
  console.log(`  git -C ${mainWorktree} branch -d ${branch}`);
}

function yn(value) {
  return value ? '是' : '否';
}

/** 合并前检查线性历史与提交信息；只依赖 git，不解析命令行。 */
function checkHistory(branch) {
  const commits = git(['log', '--format=%h%x00%s', `main..${branch}`])
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [hash, subject] = line.split('\0');
      return { hash, subject };
    });
  if (commits.length === 0) fail(`${branch} 没有待合并提交。`);
  if (git(['rev-list', '--merges', `main..${branch}`])) {
    fail(`${branch} 包含 merge commit；先 rebase 整理成线性历史。`);
  }
  const conventional = /^(feat|fix|docs|refactor|test|chore|perf|build|ci|style|revert)(\([^)]+\))?!?: .+/;
  const invalid = commits.filter((commit) => !conventional.test(commit.subject));
  if (invalid.length > 0) {
    fail(
      `提交信息不符合 type(scope): 描述：\n${invalid.map((commit) => `  ${commit.hash} ${commit.subject}`).join('\n')}`,
    );
  }
}

/** 只作提示；CI 会按 origin/main 的实际 diff 重新计算。 */
function printScope(branch) {
  try {
    const files = git(['diff', '--name-only', `main...${branch}`])
      .split('\n')
      .filter(Boolean);
    const scope = classifyChanges(files);
    step(`改动范围：${scope.scope}`);
    console.log(`  e2e=${scope.run_e2e}  server 测试=${scope.run_server_tests}  web 构建=${scope.run_web_build}`);
  } catch {
    // 分类只用于提示，失败不阻塞合并。
  }
}

function findMainWorktree() {
  const out = git(['worktree', 'list', '--porcelain']);
  let current = null;
  for (const line of out.split('\n')) {
    if (line.startsWith('worktree ')) current = line.slice('worktree '.length);
    if (line === 'branch refs/heads/main' && current) return current;
  }
  return null;
}

/** main 是分支的祖先，ff 合并才成立。 */
function isAncestor(cwd, ancestor, descendant) {
  try {
    execFileSync('git', ['-C', cwd, 'merge-base', '--is-ancestor', ancestor, descendant], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

function listRuns(branch) {
  return JSON.parse(
    run([
      'gh',
      'run',
      'list',
      '--workflow',
      'CI',
      '--branch',
      branch,
      '--event',
      'workflow_dispatch',
      '--limit',
      '20',
      '--json',
      'databaseId,headSha,status,conclusion,createdAt,url',
    ]),
  );
}

function waitForCi(branch, known) {
  const head = git(['rev-parse', 'HEAD']);
  const startedAt = Date.now();
  let seen = null;
  while (Date.now() - startedAt < CI_TIMEOUT_MS) {
    const fresh = listRuns(branch).filter((entry) => entry.headSha === head && !known.has(entry.databaseId));
    const latest = fresh.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0] ?? null;
    if (latest) {
      seen = latest;
      if (latest.status === 'completed') return latest;
      process.stdout.write(`\r  等待 CI：${latest.status} ${latest.url ?? ''}   `);
    }
    sleep(POLL_MS);
  }
  fail(`等待 CI 超时（45 分钟）${seen ? `：${seen.url ?? ''}` : ''}`);
}

function git(argv) {
  return run(['git', ...argv]).trim();
}

function gitAt(cwd, argv) {
  return run(['git', '-C', cwd, ...argv]).trim();
}

/** 只读命令：dry-run 也执行，用来做前置检查。 */
function run(command) {
  try {
    return execFileSync(command[0], command.slice(1), { encoding: 'utf8', stdio: 'pipe' });
  } catch (error) {
    const detail = error.stderr ? String(error.stderr).trim() : error.message;
    fail(`命令失败：${command.join(' ')}\n${detail}`);
  }
}

/** 写操作：dry-run 只打印，不执行。 */
function write(command) {
  if (dryRun) {
    console.log(`  ${command.join(' ')}`);
    return;
  }
  try {
    execFileSync(command[0], command.slice(1), { stdio: 'inherit' });
  } catch (error) {
    fail(`命令失败：${command.join(' ')}\n${error.message}`);
  }
}

function step(message) {
  console.log(`\n== ${message}`);
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function fail(message) {
  console.error(`\n✗ ${message}`);
  process.exit(1);
}
