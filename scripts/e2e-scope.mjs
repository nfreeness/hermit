#!/usr/bin/env node
/**
 * 决定 CI 跑哪些 e2e spec。输入与 `scripts/ci-scope.mjs` 相同：`git diff
 * --name-only --no-renames` 的文件列表（stdin，一行一个）。
 *
 * 原则：只按能影响浏览器端到端的行为路由。桌面壳、原生 App、仅服务端/桌面
 * 共享的包、文档、普通单测与非 e2e 脚本/工具配置不会触发 e2e（返回 `none`）；
 * 整批改动都落在显式映射的叶子功能区（且没有触碰共享层、配置、服务端或
 * e2e 工具链）时缩小到该区域的 spec 加一组横切基础 spec；其余一律返回
 * `full`。PR 与合并门禁（`pnpm merge:ci`）用同一套路由，nightly `main-full`
 * 始终全量兜底；`--e2e full` 只用于调试或显式强制全量。
 *
 * 输出 `e2e_mode=full|affected|none`、`e2e_specs=...`（affected 时的空格
 * 分隔 spec 列表）和 `e2e_matrix=<json>`（GitHub Actions 矩阵）。
 *
 * 用法：
 *   git diff --name-only --no-renames origin/main...HEAD | node scripts/e2e-scope.mjs
 *   node scripts/e2e-scope.mjs --run-e2e false
 *   node scripts/e2e-scope.mjs --e2e full|skip
 */

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/**
 * 全量分片数：默认 2 片，CI 可用仓库变量 E2E_SHARDS 覆盖（1–8）；本地
 * `pnpm test:e2e:sharded` 默认仍为 4 片。
 */
const DEFAULT_E2E_SHARDS = 2;
const MIN_E2E_SHARDS = 1;
const MAX_E2E_SHARDS = 8;
export const E2E_SHARDS = resolveE2eShards(process.env.E2E_SHARDS);

function resolveE2eShards(raw) {
  if (raw === undefined || raw.trim() === '') return DEFAULT_E2E_SHARDS;
  const shards = Number(raw);
  if (!Number.isInteger(shards) || shards < MIN_E2E_SHARDS || shards > MAX_E2E_SHARDS) {
    fail(`E2E_SHARDS 需要 ${MIN_E2E_SHARDS}–${MAX_E2E_SHARDS} 的整数：${raw}`);
  }
  return shards;
}

/**
 * 每次受影响运行都带上的横切 spec：壳与基础布局、主要交互集合、侧栏导航、
 * 懒加载视图。叶子功能区的映射只补该区域特有的 spec。
 */
const BASE_SPECS = [
  'tests/e2e/smoke.spec.ts',
  'tests/e2e/features.spec.ts',
  'tests/e2e/sidebar-nav.spec.ts',
  'tests/e2e/lazy-view-skeleton.spec.ts',
];

/**
 * 叶子功能区 → 该区域特有的 spec。只收路径明确、与共享层隔离的组件目录；
 * 其余 web 路径（App、布局、侧栏、会话、消息、横切组件、状态、样式、i18n、
 * 设置页等）没有映射，一律回退全量。
 */
const AREAS = [
  {
    name: 'costs',
    paths: [/^web\/src\/components\/costs\//, /^web\/src\/components\/mobile\/MobileCosts/],
    specs: ['tests/e2e/costs-view.spec.ts'],
  },
  {
    name: 'diagnostics',
    paths: [/^web\/src\/diagnostics\//],
    specs: ['tests/e2e/diagnostics-log.spec.ts', 'tests/e2e/diagnostics-ui.spec.ts'],
  },
  {
    name: 'extensions',
    paths: [/^web\/src\/components\/extensions\//],
    specs: [],
  },
  {
    name: 'remote',
    paths: [/^web\/src\/components\/remote\//],
    specs: ['tests/e2e/remote-loading.spec.ts'],
  },
  {
    name: 'terminal',
    paths: [/^web\/src\/components\/terminal\//],
    specs: ['tests/e2e/terminal-owner.spec.ts', 'tests/e2e/multi-window.spec.ts'],
  },
  {
    name: 'export',
    // 只收 web 导出视图；packages/export 是 server 与 web 共用的共享包，走全量。
    paths: [/^web\/src\/export\//],
    specs: [],
  },
];

const SPEC_FILE = /^tests\/e2e\/[^/]+\.spec\.ts$/;

/** e2e 工具链：改它会改变所有 spec 的运行方式，按全量处理。 */
const E2E_TOOLING = [/^scripts\/e2e-(?:server|sharded)\.mjs$/];

/**
 * 与浏览器 e2e 无关的路径：桌面壳 / 原生 App 不参与 Playwright；服务端与桌面
 * 共享的运行时包不被 web 引用；文档、普通单测、根目录/子包检查脚本与工具配置
 * 不改变 web 渲染与 e2e 运行环境。根与 web 的 package.json 也只是脚本/依赖
 * 清单：依赖变化必须同时改 pnpm-lock.yaml（仍回退全量），未同步的改动用
 * `--frozen-lockfile` 安装即失败。命中这些路径不回退全量，只忽略。
 */
const E2E_IGNORED = [
  /^desktop\//,
  /^app\//,
  /^packages\/(?:runtime|platform|web-shell)\//,
  /^docs\//,
  /^LICEN[CS]E(?:\.md)?$/i,
  /\.md$/i,
  /^\.github\//,
  /^\.claude\//,
  /^biome\.jsonc?$/,
  /(?:^|\/)tsconfig[^/]*\.json$/,
  /^package\.json$/,
  /^web\/package\.json$/,
  /^scripts\//,
  /^web\/scripts\//,
  /^tests\/(?!e2e\/)/,
  /\.(?:test|spec)\.[cm]?[jt]sx?$/,
];

/**
 * 纯分类：文件列表 → e2e 运行模式。
 * `force`：`auto` 按文件列表；`full` 强制全量（调试/显式强制）；`skip` 强制跳过。
 */
export function classifyE2e(files, { runE2e = true, force = 'auto' } = {}) {
  if (force === 'skip') return e2eResult('none');
  if (force === 'full') return e2eResult('full');
  if (!runE2e) return e2eResult('none');

  const list = files.map(normalizePath).filter(Boolean);
  if (list.length === 0) return e2eResult('full');

  const specs = new Set(BASE_SPECS);
  let matchedAny = false;
  for (const file of list) {
    if (SPEC_FILE.test(file)) {
      specs.add(file);
      matchedAny = true;
      continue;
    }
    if (matches(E2E_TOOLING, file)) return e2eResult('full');
    if (matches(E2E_IGNORED, file)) continue;
    const area = AREAS.find((candidate) => matches(candidate.paths, file));
    if (!area) return e2eResult('full');
    for (const spec of area.specs) specs.add(spec);
    matchedAny = true;
  }
  if (!matchedAny) return e2eResult('none');
  return e2eResult('affected', [...specs].sort());
}

function e2eResult(mode, specs = []) {
  if (mode === 'none') {
    return { e2e_mode: 'none', e2e_specs: '', e2e_matrix: matrix(E2E_SHARDS) };
  }
  if (mode === 'affected') {
    return { e2e_mode: 'affected', e2e_specs: specs.join(' '), e2e_matrix: matrix(1) };
  }
  return { e2e_mode: 'full', e2e_specs: '', e2e_matrix: matrix(E2E_SHARDS) };
}

function matrix(total) {
  return JSON.stringify({
    include: Array.from({ length: total }, (_, index) => ({ shard: index + 1, total })),
  });
}

function matches(patterns, file) {
  return patterns.some((pattern) => pattern.test(file));
}

function normalizePath(file) {
  return String(file).replace(/\\/g, '/').replace(/^\.\//, '');
}

function main() {
  const args = process.argv.slice(2);
  const force = argValue(args, '--e2e') ?? 'auto';
  if (!['auto', 'full', 'skip'].includes(force)) {
    fail(`未知的 --e2e 取值：${force}；可用 auto|full|skip`);
  }
  const runE2eArg = argValue(args, '--run-e2e');
  const runE2e = runE2eArg === null || runE2eArg === '' ? true : runE2eArg === 'true';
  const files = readStdin();
  const result = classifyE2e(files, { runE2e, force });
  for (const [key, value] of Object.entries(result)) {
    process.stdout.write(`${key}=${value}\n`);
  }
}

function argValue(args, flag) {
  const index = args.indexOf(flag);
  if (index < 0) return null;
  return args[index + 1] ?? '';
}

function readStdin() {
  try {
    return readFileSync(0, 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}

/** 供测试与 ci-scope 读取的映射表；不要在外部修改。 */
export const E2E_AREAS = AREAS;
export const E2E_BASE_SPECS = BASE_SPECS;
