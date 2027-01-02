#!/usr/bin/env node
/**
 * 本地 e2e 预检：按 `main...HEAD` 的改动复用 `scripts/e2e-scope.mjs` 路由，
 * 在推远端/合并前先跑可能受影响的 Playwright spec，提前发现文案或选择器断言
 * 失效。它不替代 CI / nightly：CI 仍按同一路由在干净 runner 上验证，nightly
 * `main-full` 全量兜底；默认也不挂进 `merge:ci`，避免每次合并重复跑 e2e。
 *
 * 路由结果：
 * - `none`：改动不影响浏览器 e2e，直接跳过。
 * - `affected`：跑受影响区域 spec + 横切基础 spec。
 * - `full`（共享层/未知路径）：默认只跑基础 spec 并提示；`--full` 才跑全量
 *   （经 `scripts/e2e-sharded.mjs`，默认 4 片，可用 `HERMIT_E2E_SHARDS` 覆盖）。
 *
 * 用法：
 *   pnpm test:e2e:changed
 *   pnpm test:e2e:changed -- --base origin/main
 *   pnpm test:e2e:changed -- --full
 *   pnpm test:e2e:changed -- --dry-run
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { E2E_BASE_SPECS, classifyE2e } from './e2e-scope.mjs';

const QUARANTINE_ARGS = ['--grep-invert', '@quarantine'];
const repoRoot = process.cwd();

/**
 * 纯规划：路由结果 + `--full` → 要执行的命令（或跳过）。
 * `full` 时走分片脚本跑全量，否则回退 full 只跑基础 spec。
 */
export function planE2eChanged(route, { full = false } = {}) {
  if (full) {
    return {
      kind: 'run',
      message: 'e2e 路由：全量（--full）',
      command: 'pnpm',
      args: ['test:e2e:sharded'],
    };
  }
  if (route.e2e_mode === 'none') {
    return { kind: 'skip', message: 'e2e 路由：跳过（改动不影响浏览器 e2e）' };
  }
  if (route.e2e_mode === 'full') {
    return {
      kind: 'run',
      message: 'e2e 路由：共享层/未知路径回退 full；本地预检先跑基础 spec（完整全量用 --full，或交给 CI / nightly）',
      command: 'pnpm',
      args: ['test:e2e', ...E2E_BASE_SPECS, ...QUARANTINE_ARGS],
    };
  }
  const specs = route.e2e_specs.split(' ').filter(Boolean);
  return {
    kind: 'run',
    message: `e2e 路由：受影响 spec（${specs.length} 条）`,
    command: 'pnpm',
    args: ['test:e2e', ...specs, ...QUARANTINE_ARGS],
  };
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log('用法：pnpm test:e2e:changed [--base <ref>] [--full] [--dry-run]');
    return;
  }
  const base = argValue(args, '--base') ?? 'main';
  const full = args.includes('--full');
  const dryRun = args.includes('--dry-run');

  let files;
  try {
    files = execFileSync('git', ['diff', '--name-only', '--no-renames', `${base}...HEAD`], {
      cwd: repoRoot,
      encoding: 'utf8',
    })
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
  } catch (error) {
    fail(`无法计算 ${base}...HEAD 的改动：${(error.stderr || error.message || '').toString().trim()}`);
  }

  const plan = planE2eChanged(classifyE2e(files, { force: full ? 'full' : 'auto' }), { full });
  console.log(`改动文件 ${files.length} 个；${plan.message}`);
  if (plan.kind === 'skip') return;
  console.log(`  ${[plan.command, ...plan.args].join(' ')}`);
  if (dryRun) return;

  const result = spawnSync(plan.command, plan.args, { cwd: repoRoot, stdio: 'inherit' });
  if (result.error) fail(`启动失败：${result.error.message}`);
  process.exitCode = result.status ?? 1;
}

function argValue(args, flag) {
  const index = args.indexOf(flag);
  if (index < 0) return null;
  const value = args[index + 1];
  if (!value || value.startsWith('--')) fail(`${flag} 需要参数`);
  return value;
}

function fail(message) {
  console.error(`✗ ${message}`);
  process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
