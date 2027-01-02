#!/usr/bin/env node
/**
 * 合并前门禁：
 *   --local：不碰远端。在当前分支按 `git diff main...HEAD` 分类本地跑非性能、
 *            非 e2e 检查，全绿才 ff 合并进本地 main（快车道）。跨包、协议、
 *            构建/测试配置与检查脚本（full/mixed）会被直接拒绝，提示走 merge:ci。
 *   --ci：推任务分支到远端，跑托管 CI（静态/平台测试/构建 + 按改动范围路由的
 *         e2e，不含性能），绿了只 ff 合并进本地 main，不推 main（标准/高风险档）。
 *   默认：同 --ci，但合并后还会推送 main（同步远端/发版，仅在明确要求时用）。
 *
 * 不走 PR 也能用：`workflow_dispatch` 对任意 ref 生效，与 PR 共用同一套改动
 * 范围路由（`scripts/ci-scope.mjs`、`scripts/e2e-scope.mjs`）：只跑受影响
 * e2e，共享层/未知路径回退全量；nightly `main-full` 始终全量兜底。门禁
 * dispatch 把当时本地 main 的 SHA 作为 `base` 传入，远端按该基线计算 diff；
 * 通过后若 main 已推进则拒绝合并，要求先 rebase 再重跑。
 *
 * 同一仓库的多个 worktree / 会话共用一把合并锁（主工作区 git common dir 下的
 * `hermit-merge-gate.lock`）：`merge:local`、`merge:ci`、`merge:main` 同时只允许
 * 一个门禁推进 main，后到者排队等待；持有进程已退出或锁超过 2 小时的陈旧锁
 * 会被自动清理。性能门禁、桌面门禁与 8h soak 只在自托管 Mac 定时或手动触发，
 * 见 docs/DEVELOPMENT.md#合并与验证分档。
 *
 * 用法：
 *   pnpm merge:local                              # 本地门禁后合并当前分支到本地 main
 *   pnpm merge:ci                                 # 远端 CI 门禁，只合并本地 main，不推 main
 *   node scripts/merge-to-main.mjs                # 远端 CI 门禁，合并并推 main
 *   node scripts/merge-to-main.mjs feat/foo       # 合并指定分支（远端门禁）
 *   node scripts/merge-to-main.mjs --dry-run      # 只打印会执行的写操作
 *   node scripts/merge-to-main.mjs --skip-ci      # 同一 commit 已跑过远端 CI 门禁，跳过远端
 *
 * 前置条件：分支已提交、工作区干净、当前分支不是 main、已基于最新 main、gh 已
 * 登录（远端模式）。合并前会确认主工作区在 main 且干净；不做 rebase，落后时
 * 提示先 rebase。门禁期间 main 若被外部推进，合并前会拒绝并提示 rebase 重跑。
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { classifyChanges, localMergeBlockReason } from './ci-scope.mjs';

const CI_TIMEOUT_MS = 100 * 60 * 1000;
const POLL_MS = 20 * 1000;
const LOCK_POLL_MS = 5 * 1000;
/** 超过最长 CI 等待（100 分钟）仍存在的锁视为陈旧，防止进程被强杀后永久阻塞。 */
const LOCK_STALE_MS = 2 * 60 * 60 * 1000;
/** 锁内容损坏/不可解析的宽限；锁内容原子发布，超过宽限仍损坏才当作陈旧。 */
const INVALID_LOCK_GRACE_MS = 10 * 1000;
/** `.clean` 清理互斥目录残留超过此时间视为清理者已崩溃。 */
const CLEAN_LOCK_STALE_MS = 30 * 1000;
const FAILED_CONCLUSIONS = new Set(['failure', 'timed_out', 'cancelled']);

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const skipCi = args.includes('--skip-ci');
const local = args.includes('--local');
const ciLocal = args.includes('--ci');
const branchArg = args.find((arg) => !arg.startsWith('--'));

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();

function main() {
  if ([local, ciLocal, skipCi].filter(Boolean).length > 1) {
    fail('--local、--ci、--skip-ci 只能选一个。');
  }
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

  const mode = local ? 'local' : skipCi ? 'skip-ci' : ciLocal ? 'ci' : 'main';
  if (!dryRun) acquireMainLock(mainWorktree, branch, mode);
  const baseSha = gitAt(mainWorktree, ['rev-parse', 'main']);
  if (!isAncestor(mainWorktree, 'main', branch)) {
    fail(`${branch} 落后 main；先在分支上 rebase main，再跑合并门禁。`);
  }

  if (local) {
    mergeLocal(branch, mainWorktree, baseSha);
    return;
  }

  printScope(branch);
  checkHistory(branch);

  if (!skipCi) {
    step(`推送分支 ${branch}`);
    write(['git', 'push', '-u', 'origin', branch]);

    step('对分支跑托管 CI（按改动范围路由）');
    if (dryRun) {
      console.log(`  gh workflow run CI --ref ${branch} -f base=${baseSha}`);
      console.log('  gh run list --workflow CI --branch …（等待 CI 完成）');
    } else {
      const known = new Set(listRuns(branch).map((entry) => entry.databaseId));
      run(['gh', 'workflow', 'run', 'CI', '--ref', branch, '-f', `base=${baseSha}`]);
      const result = waitForCi(branch, known);
      if (result.conclusion !== 'success') {
        const detail = result.failedJob
          ? `${result.conclusion ?? result.status}：${result.failedJob}`
          : (result.conclusion ?? result.status);
        fail(`CI 未通过（${detail}）：${result.url ?? ''}`);
      }
      step(`CI 通过：${result.url ?? result.databaseId}`);
    }
  } else {
    step('跳过远端 CI（--skip-ci）');
  }

  confirmMainWorktree(mainWorktree);
  assertMainUnchanged(mainWorktree, baseSha, branch);

  step(`ff 合并 ${branch} → main`);
  write(['git', '-C', mainWorktree, 'merge', '--ff-only', branch]);

  if (ciLocal) {
    step('本地 main 已更新，不推送远端');
    console.log('  本地 main 已更新，未推送远端。');
  } else {
    step('推送 main');
    write(['git', '-C', mainWorktree, 'push', 'origin', 'main']);
  }

  printCleanup(branch, mainWorktree);
}

/** 本地门禁：按分支 diff 分类，跑非性能、非 e2e 检查，全绿才 ff 合并进本地 main。 */
function mergeLocal(branch, mainWorktree, baseSha) {
  const files = git(['diff', '--name-only', '--no-renames', `main...${branch}`])
    .split('\n')
    .filter(Boolean);
  const block = localMergeBlockReason(files);
  if (block) {
    fail(`${block}；这类改动需要 \`pnpm merge:ci\` 走托管 CI。`);
  }
  const scope = classifyChanges(files);
  step(`改动范围：${scope.scope}`);
  console.log(
    `  check=是  docs=是  typecheck=${yn(scope.run_typecheck)}  单测=${yn(scope.run_unit)}  server 测试=${yn(scope.run_server_tests)}  web 构建=${yn(scope.run_web_build)}`,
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
  assertMainUnchanged(mainWorktree, baseSha, branch);

  step(`ff 合并 ${branch} → main（仅本地，不推送）`);
  write(['git', '-C', mainWorktree, 'merge', '--ff-only', branch]);

  if (dryRun) console.log('  （dry-run：以上检查与合并均未执行）');
  else console.log('  本地 main 已更新，未推送远端。');
  printCleanup(branch, mainWorktree);
}

/**
 * 本地快检：按 ci-scope 的标志裁剪格式、类型、单测、受影响包测试与构建。
 * 性能门禁与 e2e 不在本地合并门禁里：它们由托管 CI（merge:ci / PR）或
 * 夜间/发版前重型验证覆盖，避免每次合并等待数分钟到数十分钟。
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

/** 门禁开始后 main 若被外部推进（绕过合并锁的手工操作），分支基线已过期。 */
function assertMainUnchanged(mainWorktree, baseSha, branch) {
  const current = gitAt(mainWorktree, ['rev-parse', 'main']);
  if (current === baseSha) return;
  fail(
    `main 在门禁期间从 ${baseSha.slice(0, 8)} 推进到 ${current.slice(0, 8)}；先在 ${branch} 上 rebase main 再重跑合并门禁。`,
  );
}

/**
 * 仓库级合并锁：所有 worktree 共用主工作区的 git common dir，同一时刻只允许
 * 一个门禁推进 main。锁内容通过临时文件硬链接原子发布，读者不会看到半截
 * 内容；清理陈旧锁和释放都先在 `.clean` 原子互斥目录内重读确认，不会误删
 * 其他等待者刚拿到的锁。后到者轮询排队；持有 pid 已退出、锁内容损坏超过
 * 宽限或超过 staleMs 的陈旧锁会被清掉。返回释放函数（同时挂在进程退出与
 * SIGINT/SIGTERM）。
 */
export function acquireMergeLock(lockPath, owner, options = {}) {
  const { pollMs = LOCK_POLL_MS, staleMs = LOCK_STALE_MS, maxWaitMs = Infinity, log = console.log } = options;
  const waitStarted = Date.now();
  let announced = false;
  for (;;) {
    const startedAt = new Date().toISOString();
    if (createLockFile(lockPath, { ...owner, pid: process.pid, startedAt })) {
      if (announced) log(`\n  已获得合并锁（等待 ${Math.round((Date.now() - waitStarted) / 1000)}s）`);
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        try {
          removeOwnLock(lockPath, process.pid, startedAt);
        } catch {
          // 锁已被清理或不可写，无需处理。
        }
      };
      process.once('exit', release);
      process.once('SIGINT', () => {
        release();
        process.exit(130);
      });
      process.once('SIGTERM', () => {
        release();
        process.exit(143);
      });
      return release;
    }

    const current = readLock(lockPath);
    if (current === null) {
      // 锁刚被释放；重试创建，避免无意义空转。
      sleep(pollMs);
      continue;
    }
    if (isStaleLock(lockPath, current, staleMs)) {
      if (!tryCleanupStale(lockPath, staleMs)) sleep(pollMs);
      continue;
    }
    if (Date.now() - waitStarted >= maxWaitMs) {
      throw new Error(
        `等待合并锁超时：${current.branch ?? '未知分支'}（${current.mode ?? '未知模式'}，pid ${current.pid ?? '?'}）仍持有 ${lockPath}`,
      );
    }
    if (!announced) {
      announced = true;
      log(
        `\n  另一个合并门禁正在运行（${current.branch ?? '?'} · ${current.mode ?? '?'} · pid ${current.pid ?? '?'}），排队等待…`,
      );
    }
    sleep(pollMs);
  }
}

/** 先写临时文件再硬链接到锁路径：链接成功时内容已完整可见，目标已存在则 EEXIST。 */
function createLockFile(lockPath, owner) {
  const tmpPath = `${lockPath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(owner));
  try {
    fs.linkSync(tmpPath, lockPath);
    return true;
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  } finally {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // 临时文件已不存在或无权清理。
    }
  }
}

function readLock(lockPath) {
  let raw;
  try {
    raw = fs.readFileSync(lockPath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    return { invalid: true };
  }
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : { invalid: true };
  } catch {
    return { invalid: true };
  }
}

function isStaleLock(lockPath, owner, staleMs) {
  const started = Date.parse(owner?.startedAt ?? '');
  const validOwner = !owner?.invalid && Number.isInteger(owner?.pid) && owner.pid > 0 && Number.isFinite(started);
  if (!validOwner) {
    try {
      return Date.now() - fs.statSync(lockPath).mtimeMs > INVALID_LOCK_GRACE_MS;
    } catch {
      return true;
    }
  }
  if (Date.now() - started > staleMs) return true;
  try {
    process.kill(owner.pid, 0);
    return false;
  } catch (error) {
    return error.code === 'ESRCH';
  }
}

/** 原子进入 `.clean` 清理互斥目录；拿不到返回 null，残留过久则回收。 */
function enterCleanMutex(lockPath) {
  const cleanPath = `${lockPath}.clean`;
  try {
    fs.mkdirSync(cleanPath);
    return cleanPath;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    try {
      if (Date.now() - fs.statSync(cleanPath).mtimeMs > CLEAN_LOCK_STALE_MS) fs.rmdirSync(cleanPath);
    } catch {
      // 清理互斥刚被释放或仍由其他清理者持有。
    }
    return null;
  }
}

function leaveCleanMutex(cleanPath) {
  try {
    fs.rmdirSync(cleanPath);
  } catch {
    // 其他进程已接手回收。
  }
}

/** 在清理互斥内重读并删除陈旧锁，避免误删其他等待者刚创建的新锁。 */
function tryCleanupStale(lockPath, staleMs) {
  const cleanPath = enterCleanMutex(lockPath);
  if (!cleanPath) return false;
  try {
    const current = readLock(lockPath);
    if (current !== null && !isStaleLock(lockPath, current, staleMs)) return false;
    if (current !== null) {
      try {
        fs.unlinkSync(lockPath);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    return true;
  } finally {
    leaveCleanMutex(cleanPath);
  }
}

/** 释放时在清理互斥内确认仍是自己的锁才删除，避免超时被夺锁后删掉新持有者。 */
function removeOwnLock(lockPath, pid, startedAt) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const cleanPath = enterCleanMutex(lockPath);
    if (!cleanPath) {
      sleep(2);
      continue;
    }
    try {
      const current = readLock(lockPath);
      if (current?.pid === pid && current?.startedAt === startedAt) {
        try {
          fs.unlinkSync(lockPath);
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
      }
      return;
    } finally {
      leaveCleanMutex(cleanPath);
    }
  }
}

function acquireMainLock(mainWorktree, branch, mode) {
  const commonDir = path.resolve(mainWorktree, gitAt(mainWorktree, ['rev-parse', '--git-common-dir']));
  const lockPath = path.join(commonDir, 'hermit-merge-gate.lock');
  try {
    return acquireMergeLock(lockPath, { branch, mode });
  } catch (error) {
    fail(error.message);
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

/** 只作提示；CI 会按传入 base 的实际 diff 用同一套路由重新计算。 */
function printScope(branch) {
  try {
    const files = git(['diff', '--name-only', '--no-renames', `main...${branch}`])
      .split('\n')
      .filter(Boolean);
    const scope = classifyChanges(files);
    const e2eLabel = { full: '全量分片', affected: '受影响 spec', none: '跳过' }[scope.e2e_mode] ?? scope.e2e_mode;
    step(`改动范围：${scope.scope}`);
    console.log(`  server 测试=${scope.run_server_tests}  web 构建=${scope.run_web_build}  e2e=${e2eLabel}`);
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

/** 任一 job 失败或取消后整条 run 不可能再通过，不必等其余 job 跑完。 */
export function findFailedJob(jobs) {
  return (
    (Array.isArray(jobs) ? jobs : []).find(
      (job) => job?.status === 'completed' && FAILED_CONCLUSIONS.has(String(job.conclusion)),
    ) ?? null
  );
}

function firstFailedJob(runId) {
  try {
    const out = JSON.parse(
      execFileSync('gh', ['run', 'view', String(runId), '--json', 'jobs'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }),
    );
    return findFailedJob(out.jobs);
  } catch {
    // 查询失败不阻塞轮询，等 run 自己结束。
    return null;
  }
}

function cancelRun(runId) {
  try {
    execFileSync('gh', ['run', 'cancel', String(runId)], { encoding: 'utf8', stdio: 'ignore' });
  } catch {
    // 取消失败时 run 仍会自己跑完并报失败。
  }
}

function waitForCi(branch, known) {
  // 用分支 tip 而不是当前 HEAD：在主工作区带分支参数运行时 HEAD 是 main，会永远匹配不到分支的 run。
  const head = git(['rev-parse', `${branch}^{commit}`]);
  const startedAt = Date.now();
  let seen = null;
  while (Date.now() - startedAt < CI_TIMEOUT_MS) {
    const fresh = listRuns(branch).filter((entry) => entry.headSha === head && !known.has(entry.databaseId));
    const latest = fresh.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0] ?? null;
    if (latest) {
      seen = latest;
      if (latest.status === 'completed') return latest;
      const failed = firstFailedJob(latest.databaseId);
      if (failed) {
        step(`CI 已有 job 失败：${failed.name}（${failed.conclusion}），取消其余 job，避免空跑`);
        cancelRun(latest.databaseId);
        return { ...latest, status: 'completed', conclusion: 'failure', failedJob: failed.name };
      }
      process.stdout.write(`\r  等待 CI：${latest.status} ${latest.url ?? ''}   `);
    }
    sleep(POLL_MS);
  }
  fail(`等待 CI 超时（100 分钟）${seen ? `：${seen.url ?? ''}` : ''}`);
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
