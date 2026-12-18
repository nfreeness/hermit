#!/usr/bin/env node
/**
 * 按改动范围决定 CI 要跑哪些验证。
 *
 * 输入：`git diff --name-only origin/main...HEAD` 的文件列表（stdin，一行一个）。
 * 输出：GitHub Actions 的 `key=value` 行，由 workflow 追加到 `$GITHUB_OUTPUT`。
 *
 * 原则：默认全量。只有整批改动都能明确归类时才缩小范围；任何认不出的
 * 路径都按全量处理。文档用白名单判断，不做“看起来像文档”的猜测。
 *
 * 用法：
 *   git diff --name-only origin/main...HEAD | node scripts/ci-scope.mjs
 *   node scripts/ci-scope.mjs --force docs|server|web|desktop|full
 *
 * `--force` 只给 workflow_dispatch 调试用，正常门禁不传。
 */

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const DOCS = [/^docs\//, /^LICEN[CS]E(?:\.md)?$/i, /\.md$/i];
const INFRA = [
  /^package\.json$/,
  /^pnpm-lock\.yaml$/,
  /^pnpm-workspace\.yaml$/,
  /^tsconfig[^/]*\.json$/,
  /^biome\.jsonc?$/,
  /^playwright\.config\./,
  /^vite\.config\./,
  /^lingui\.config\./,
  /^\.github\//,
  /^scripts\//,
  /^\.claude\//,
  /^\.node-version$/,
  /^\.nvmrc$/,
];
const PROTOCOL = [/^packages\/protocol\//];
const WEB = [/^web\//];
const SERVER = [/^server\//];
const DESKTOP = [/^desktop\//, /^app\//];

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
      run_perf: true,
    };
  }

  // 协议、根配置和认不出的路径都会影响运行时，按全量验证。
  const runtime = infra || protocol || unknown;
  const scope = docsOnly
    ? 'docs'
    : runtime
      ? 'full'
      : web && server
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
    // 观察构建与账本覆盖服务端指标，纯 server 改动也要跑；渲染器仍在
    // run_web_build 为真时执行（见 .github/workflows/ci.yml）。
    run_perf: !docsOnly && (web || server || runtime),
  };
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
