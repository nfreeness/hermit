#!/usr/bin/env node
/**
 * 合并前门禁：推分支 → 对分支跑全量 CI → 绿了才 ff 合并进 main。
 *
 * 不发 PR 也能用：`workflow_dispatch` 对任意 ref 生效，跑的是和 PR 完全
 * 相同的 verify + 全量 e2e。main 只在合并后跑一次确认，不再当试验场。
 *
 * 用法：
 *   node scripts/merge-to-main.mjs                 # 合并当前分支
 *   node scripts/merge-to-main.mjs feat/foo        # 合并指定分支
 *   node scripts/merge-to-main.mjs --dry-run       # 只打印会执行的写操作
 *   node scripts/merge-to-main.mjs --skip-ci       # 已在本地跑过全量，跳过远端
 *
 * 前置条件：分支已提交、工作区干净、当前分支不是 main、gh 已登录。
 * 合并前会确认主工作区在 main 且干净；不做 rebase，落后时提示先 rebase。
 */

import { execFileSync } from 'node:child_process';
import { classifyChanges } from './ci-scope.mjs';

const CI_TIMEOUT_MS = 45 * 60 * 1000;
const POLL_MS = 20 * 1000;

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const skipCi = args.includes('--skip-ci');
const branchArg = args.find((arg) => !arg.startsWith('--'));

main();

function main() {
  const branch = branchArg || git(['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branch === 'main') fail('当前在 main 上；合并门禁只对功能分支生效。');
  if (branch === 'HEAD') fail('当前是 detached HEAD；先切到功能分支。');
  if (!branchArg && git(['status', '--porcelain'])) fail('工作区有未提交改动；先提交再合并。');

  const mainWorktree = findMainWorktree();
  if (!mainWorktree) fail('找不到 main 的工作区；无法 ff 合并。');
  if (!isAncestor(mainWorktree, 'main', branch)) {
    fail(`${branch} 落后 main；先在分支上 rebase main，再跑合并门禁。`);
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

  step('确认主工作区可合并');
  if (gitAt(mainWorktree, ['rev-parse', '--abbrev-ref', 'HEAD']) !== 'main') {
    fail(`主工作区 ${mainWorktree} 不在 main 上；先切回 main。`);
  }
  if (gitAt(mainWorktree, ['status', '--porcelain'])) {
    fail(`主工作区 ${mainWorktree} 有未提交改动；先处理干净。`);
  }

  step(`ff 合并 ${branch} → main`);
  write(['git', '-C', mainWorktree, 'merge', '--ff-only', branch]);

  step('推送 main');
  write(['git', '-C', mainWorktree, 'push', 'origin', 'main']);

  step('完成。收尾建议：');
  console.log(`  git -C ${mainWorktree} worktree remove ${git(['rev-parse', '--show-toplevel'])}`);
  console.log(`  git -C ${mainWorktree} branch -d ${branch}`);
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
