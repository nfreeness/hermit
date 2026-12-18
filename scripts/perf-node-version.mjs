/**
 * Guard shared by the frozen perf gates (`perf:ledger`, `perf:renderer`,
 * `perf:validate`, `perf:freeze`).
 *
 * The frozen baselines in `tests/perf/perf-budgets.json` were captured on a
 * fixed Node version (`.node-version` and `environment.node`). V8 heap,
 * ArrayBuffer and RSS figures differ across Node majors, so running the gates
 * on another Node produces deterministic false failures (or pollutes a
 * re-frozen baseline). Refuse to run unless the current runtime matches both
 * declared versions.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const defaultRepoRoot = fileURLToPath(new URL('..', import.meta.url)).replace(/\/+$/, '');

export function normalizeNodeVersion(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().replace(/^v/i, '');
  return /^\d+\.\d+\.\d+$/.test(trimmed) ? trimmed : null;
}

function readFileVersion(file, label) {
  if (!existsSync(file)) return { version: null, error: `missing ${label}: ${file}` };
  try {
    return { version: normalizeNodeVersion(readFileSync(file, 'utf8').split(/\r?\n/)[0]), error: null };
  } catch (error) {
    return { version: null, error: `cannot read ${label}: ${file} (${error.message})` };
  }
}

function readBudgetNodeVersion(budgetsFile) {
  if (!existsSync(budgetsFile)) {
    return { version: null, error: `missing perf budgets file: ${budgetsFile}` };
  }
  try {
    const budgets = JSON.parse(readFileSync(budgetsFile, 'utf8'));
    return { version: normalizeNodeVersion(budgets?.environment?.node), error: null };
  } catch (error) {
    return { version: null, error: `cannot read perf budgets file: ${budgetsFile} (${error.message})` };
  }
}

export function checkPerfNodeVersion({
  current = process.version,
  repoRoot = defaultRepoRoot,
  nodeVersionFile,
  budgetsFile,
} = {}) {
  const nodeFile = nodeVersionFile ?? path.join(repoRoot, '.node-version');
  const budgetFile = budgetsFile ?? path.join(repoRoot, 'tests', 'perf', 'perf-budgets.json');
  const currentVersion = normalizeNodeVersion(current);
  const declared = readFileVersion(nodeFile, '.node-version');
  const budget = readBudgetNodeVersion(budgetFile);
  const required = declared.version;
  const budgetsNode = budget.version;

  const problems = [];
  if (!currentVersion) problems.push(`无法解析当前 Node 版本：${String(current)}`);
  if (declared.error) problems.push(declared.error);
  else if (!required) problems.push(`.node-version 不是有效版本号：${nodeFile}`);
  if (budget.error) problems.push(budget.error);
  else if (!budgetsNode) problems.push(`perf-budgets.json 缺少有效的 environment.node：${budgetFile}`);
  if (required && budgetsNode && required !== budgetsNode) {
    problems.push(
      `冻结基线配置不一致：.node-version = ${required}，perf-budgets.json environment.node = ${budgetsNode}`,
    );
  }
  if (required && currentVersion && currentVersion !== required) {
    problems.push(`当前 Node 版本 ${currentVersion} 与要求的 ${required} 不一致`);
  }

  if (problems.length === 0) {
    return { ok: true, current: currentVersion, required, budgetsNode, message: null };
  }
  const lines = [
    '[perf-gate] Node 版本校验失败，已中止（未采样、未写入报告或基线）。',
    ...problems.map((problem) => `  - ${problem}`),
  ];
  if (required && currentVersion && currentVersion !== required) {
    lines.push(
      `冻结性能基线在 Node ${required} 采集；在其它 Node 版本上运行会产生假失败或污染基线。`,
      `当前：${current}，要求：${required}（${nodeFile} / ${budgetFile} 的 environment.node）。`,
      '请切换到要求的 Node 版本后重试，例如：',
      `  export PATH="$PWD/tmp/node22/bin:$PATH"`,
      `  node -v   # 应输出 v${required}`,
    );
  }
  return { ok: false, current: currentVersion ?? String(current), required, budgetsNode, message: lines.join('\n') };
}

export function enforcePerfNodeVersion(
  options = {},
  { exit = (code) => process.exit(code), stderr = console.error } = {},
) {
  const result = checkPerfNodeVersion(options);
  if (!result.ok) {
    stderr(result.message);
    exit(1);
  }
  return result;
}
