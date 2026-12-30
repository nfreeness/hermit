#!/usr/bin/env node
/**
 * 按改动范围决定 CI 要跑哪些验证。
 *
 * 输入：`git diff --name-only --no-renames origin/main...HEAD` 的文件列表（stdin，一行一个）。
 * 输出：GitHub Actions 的 `key=value` 行，由 workflow 追加到 `$GITHUB_OUTPUT`。
 *
 * 原则：默认全量。只有整批改动都能明确归类时才缩小范围；任何认不出的
 * 路径都按全量处理。文档用白名单判断，不做“看起来像文档”的猜测。
 * 调用方必须带 `--no-renames`：重命名会展开成旧路径与新路径，否则被移动的
 * 协议/检查脚本路径会在分类里消失。
 *
 * 用法：
 *   git diff --name-only --no-renames origin/main...HEAD | node scripts/ci-scope.mjs
 *   node scripts/ci-scope.mjs --force docs|server|web|desktop|full
 *
 * `--force` 只给 workflow_dispatch 调试用，正常门禁不传。
 */

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const DOCS = [/^docs\//, /^LICEN[CS]E(?:\.md)?$/i, /\.md$/i];
/**
 * 构建/测试配置与检查脚本：任意一层都算，防止改子包配置或检查脚本绕过 CI。
 * `tests/perf/**` 与 `tests/tsconfig*.json` 是门禁阈值/测试类型配置，也归这里。
 */
const INFRA = [
  /(?:^|\/)package\.json$/,
  /^pnpm-lock\.yaml$/,
  /^pnpm-workspace\.yaml$/,
  /(?:^|\/)tsconfig[^/]*\.json$/,
  /^biome\.jsonc?$/,
  /(?:^|\/)playwright\.config\./,
  /(?:^|\/)vite\.config\./,
  /(?:^|\/)lingui\.config\./,
  /^\.github\//,
  /(?:^|\/)scripts\//,
  /^\.claude\//,
  /^\.node-version$/,
  /^\.nvmrc$/,
  /^tests\/perf\//,
];
const PROTOCOL = [/^packages\/protocol\//];
const WEB = [
  /^web\//,
  // 由 web/tokens 与 web/src/styles 生成，web 构建会校验过期。
  /^packages\/export\/src\/generated\/styles\.ts$/,
];
const SERVER = [/^server\//];
const DESKTOP = [/^desktop\//, /^app\//];
/** 普通测试源码：本地合并门槛忽略它们，但门禁步骤仍按完整 diff 选检查。 */
const TEST_SOURCE = [/^tests\//, /\.(?:test|spec)\.[cm]?[jt]sx?$/];

/**
 * 纯分类：文件列表 → 运行项。`force` 只接受 --force 的取值。
 * 空列表按全量处理：没有 diff 说明判断依据缺失。
 */
export function classifyChanges(files, force = null) {
  if (force) return forcedFlags(force);

  const list = files.map(normalizePath).filter(Boolean);
  if (list.length === 0) return flags({ full: true });

  let docs = false;
  let infra = false;
  let protocol = false;
  let web = false;
  let server = false;
  let desktop = false;
  let unknown = false;

  for (const file of list) {
    if (matches(INFRA, file)) infra = true;
    else if (matches(PROTOCOL, file)) protocol = true;
    else if (matches(WEB, file)) web = true;
    else if (matches(SERVER, file)) server = true;
    else if (matches(DESKTOP, file)) desktop = true;
    else if (matches(DOCS, file)) docs = true;
    else unknown = true;
  }

  const docsOnly = docs && !infra && !protocol && !web && !server && !desktop && !unknown;
  return flags({ docsOnly, infra, protocol, web, server, desktop, unknown });
}

function flags({
  full = false,
  docsOnly = false,
  infra = false,
  protocol = false,
  web = false,
  server = false,
  desktop = false,
  unknown = false,
}) {
  if (full) {
    return {
      scope: 'full',
      run_check: true,
      run_typecheck: true,
      run_unit: true,
      run_server_tests: true,
      run_web_build: true,
      run_e2e: true,
    };
  }

  // 协议、根配置/检查脚本和认不出的路径都会影响运行时，按全量验证。
  const runtime = infra || protocol || unknown;
  const areas = [web, server, desktop].filter(Boolean).length;
  const scope = docsOnly
    ? 'docs'
    : runtime
      ? 'full'
      : areas > 1
        ? 'mixed'
        : web
          ? 'web'
          : server
            ? 'server'
            : desktop
              ? 'desktop'
              : 'full';

  return {
    scope,
    run_check: true,
    run_typecheck: !docsOnly,
    run_unit: !docsOnly,
    run_server_tests: !docsOnly && (server || runtime),
    run_web_build: !docsOnly && (web || runtime),
    run_e2e: !docsOnly && (web || runtime),
  };
}

/**
 * `merge:local` 门槛：说明文件与普通测试源码跟随被测代码，不计入范围；
 * 构建/测试配置与检查脚本（INFRA）优先匹配、永不忽略。没有生产文件时放行
 * （例如只改文档或只补回归测试）。返回拒绝原因，null 表示允许本地合并。
 */
export function localMergeBlockReason(files) {
  const list = files.map(normalizePath).filter(Boolean);
  const production = list.filter((file) => !isLocalMergeIgnored(file));
  if (production.length === 0) return null;

  const { scope } = classifyChanges(production);
  if (scope === 'full') {
    return '改动触及协议、验证基础设施、共享包或无法归类的路径';
  }
  if (scope === 'mixed') {
    return '改动跨多个包';
  }
  return null;
}

function isLocalMergeIgnored(file) {
  if (matches(INFRA, file)) return false;
  if (matches(DOCS, file)) return true;
  return matches(TEST_SOURCE, file);
}

function forcedFlags(force) {
  switch (force) {
    case 'docs':
      return flags({ docsOnly: true });
    case 'server':
      return flags({ server: true });
    case 'web':
      return flags({ web: true });
    case 'desktop':
      return flags({ desktop: true });
    case 'full':
      return flags({ full: true });
    default:
      throw new Error(`未知的 --force 取值：${force}；可用 docs|server|web|desktop|full`);
  }
}

function matches(patterns, file) {
  return patterns.some((pattern) => pattern.test(file));
}

function normalizePath(file) {
  return String(file).replace(/\\/g, '/').replace(/^\.\//, '');
}

function main() {
  const args = process.argv.slice(2);
  const forceIndex = args.indexOf('--force');
  const force = forceIndex >= 0 ? args[forceIndex + 1] : null;
  const files = force ? [] : readStdin();
  const result = classifyChanges(files, force);
  for (const [key, value] of Object.entries(result)) {
    process.stdout.write(`${key}=${value}\n`);
  }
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
