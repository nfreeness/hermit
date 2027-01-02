#!/usr/bin/env node
/**
 * 按改动范围决定 CI 要跑哪些验证（行为契约）。
 *
 * 输入：`git diff --name-only --no-renames origin/main...HEAD` 的文件列表（stdin，一行一个）。
 * 输出：GitHub Actions 的 `key=value` 行，由 workflow 追加到 `$GITHUB_OUTPUT`。
 *
 * 原则：默认全量。只有整批改动都能明确归类时才缩小范围；任何认不出的
 * 路径都按全量处理。文档用白名单判断，不做“看起来像文档”的猜测。
 * 调用方必须带 `--no-renames`：重命名会展开成旧路径与新路径，否则被移动的
 * 协议/检查脚本路径会在分类里消失。
 *
 * 契约：
 * - docs：只改文档，跑格式与文档链接。
 * - ci：CI 配置、根目录验证/开发脚本、`.claude/` 与普通单测，跑格式、文档
 *   链接、类型与单测，不跑服务端测试、web 构建与 e2e（合并门禁仍拒绝本地合并）。
 * - server / web / desktop：对应包；`packages/export` 显式归共享包全量。
 * - mixed：跨包，或 `packages/runtime` / `packages/platform` / `packages/web-shell`
 *   这类只被服务端与桌面消费的共享包（跑服务端测试，不跑 web 构建与 e2e）。
 * - full：协议、根配置/锁文件、被引用的门禁脚本、共享包或认不出的路径。
 *
 * 用法：
 *   git diff --name-only --no-renames origin/main...HEAD | node scripts/ci-scope.mjs
 *   node scripts/ci-scope.mjs --force docs|ci|server|web|desktop|full
 *   node scripts/ci-scope.mjs --e2e full|skip
 *
 * `--force` 只给 workflow_dispatch 调试用，正常门禁不传；`--e2e full`
 * 强制全量 e2e（调试或显式覆盖路由），`--e2e skip` 显式跳过 e2e。
 */

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { classifyE2e } from './e2e-scope.mjs';

const DOCS = [/^docs\//, /^LICEN[CS]E(?:\.md)?$/i, /\.md$/i];
/**
 * 构建/测试配置与被引用的门禁脚本：任意层都算，防止改子包配置或检查脚本绕过 CI。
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
  /\/scripts\//,
  /^\.node-version$/,
  /^\.nvmrc$/,
  /^tests\/perf\//,
];
/**
 * CI 契约：workflow、`.claude/` 与根目录脚本。根 `scripts/` 里只有 e2e
 * 工具链会改变端到端运行，其余（检查、合并、开发服务器与依赖安装）都是
 * 静态/单测范围。
 */
const CI_PATHS = [/^\.github\//, /^\.claude\//, /^scripts\//];
const RUNTIME_SCRIPTS = [/^scripts\/e2e-(?:server|sharded)\.mjs$/];
const PROTOCOL = [/^packages\/protocol\//];
/** 共享导出包：服务端渲染与 web 客户端都消费，按全量运行时处理。 */
const EXPORT_PACKAGE = [/^packages\/export\//];
/** 仅服务端/桌面消费的共享包：web 不引用，不跑 web 构建与 e2e。 */
const SHARED_SERVER_PACKAGES = [/^packages\/(?:runtime|platform|web-shell)\//];
const WEB = [/^web\//, /^packages\/export\/src\/generated\/styles\.ts$/];
const SERVER = [/^server\//];
const DESKTOP = [/^desktop\//, /^app\//];
/**
 * 普通测试源码：本地合并门槛忽略它们；`tests/unit` 等非 e2e 测试只按 `ci`
 * 跑类型与单测，内联在包内的测试跟随所在包。
 */
const TEST_SOURCE = [/^tests\//, /\.(?:test|spec)\.[cm]?[jt]sx?$/];
const UNIT_TEST_ONLY = [/^tests\/(?!e2e\/)/];

/**
 * 纯分类：文件列表 → 运行项。`force` 只接受 --force 的取值。
 * 空列表按全量处理：没有 diff 说明判断依据缺失。
 */
export function classifyChanges(files, force = null, { e2eForce = 'auto' } = {}) {
  if (force) return withE2e(forcedFlags(force), [], e2eForce);

  const list = files.map(normalizePath).filter(Boolean);
  if (list.length === 0) return withE2e(flags({ full: true }), [], e2eForce);

  let docs = false;
  let ci = false;
  let infra = false;
  let protocol = false;
  let exportPackage = false;
  let sharedServerPackage = false;
  let web = false;
  let server = false;
  let desktop = false;
  let unknown = false;

  for (const file of list) {
    if (matches(INFRA, file)) infra = true;
    else if (matches(RUNTIME_SCRIPTS, file)) unknown = true;
    else if (matches(CI_PATHS, file)) ci = true;
    else if (matches(PROTOCOL, file)) protocol = true;
    else if (matches(WEB, file)) web = true;
    else if (matches(EXPORT_PACKAGE, file)) exportPackage = true;
    else if (matches(SHARED_SERVER_PACKAGES, file)) sharedServerPackage = true;
    else if (matches(SERVER, file)) server = true;
    else if (matches(DESKTOP, file)) desktop = true;
    else if (matches(DOCS, file)) docs = true;
    else if (matches(UNIT_TEST_ONLY, file)) ci = true;
    else unknown = true;
  }

  const docsOnly =
    docs &&
    !ci &&
    !infra &&
    !protocol &&
    !exportPackage &&
    !sharedServerPackage &&
    !web &&
    !server &&
    !desktop &&
    !unknown;
  return withE2e(
    flags({ docsOnly, ci, infra, protocol, exportPackage, sharedServerPackage, web, server, desktop, unknown }),
    list,
    e2eForce,
  );
}

function withE2e(base, files, e2eForce) {
  const e2e = classifyE2e(files, { runE2e: base.run_e2e, force: e2eForce });
  return { ...base, ...e2e, run_e2e: e2e.e2e_mode !== 'none' };
}

function flags({
  full = false,
  docsOnly = false,
  ci = false,
  infra = false,
  protocol = false,
  exportPackage = false,
  sharedServerPackage = false,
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

  // 协议、根配置/检查脚本、共享包和认不出的路径都会影响运行时，按全量验证。
  const runtime = infra || protocol || exportPackage || unknown;
  const areas = [web, server, desktop].filter(Boolean).length;
  const ciOnly = ci && !web && !server && !desktop && !sharedServerPackage;
  const scope = docsOnly
    ? 'docs'
    : runtime
      ? 'full'
      : ciOnly
        ? 'ci'
        : areas > 1 || sharedServerPackage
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
    run_server_tests: !docsOnly && (server || runtime || sharedServerPackage),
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

  if (production.some((file) => matches(CI_PATHS, file))) {
    return '改动触及 CI 配置或验证脚本（验证基础设施）';
  }

  const { scope } = classifyChanges(production);
  if (scope === 'full') {
    return '改动触及协议、验证基础设施、共享包或无法归类的路径';
  }
  if (scope === 'ci') {
    return '改动触及 CI 配置或验证脚本（验证基础设施）';
  }
  if (scope === 'mixed') {
    return '改动跨多个包或共享包';
  }
  return null;
}

function isLocalMergeIgnored(file) {
  if (matches(INFRA, file) || matches(CI_PATHS, file)) return false;
  if (matches(DOCS, file)) return true;
  return matches(TEST_SOURCE, file);
}

function forcedFlags(force) {
  switch (force) {
    case 'docs':
      return flags({ docsOnly: true });
    case 'ci':
      return flags({ ci: true });
    case 'server':
      return flags({ server: true });
    case 'web':
      return flags({ web: true });
    case 'desktop':
      return flags({ desktop: true });
    case 'full':
      return flags({ full: true });
    default:
      throw new Error(`未知的 --force 取值：${force}；可用 docs|ci|server|web|desktop|full`);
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
  const e2eIndex = args.indexOf('--e2e');
  const e2eForce = e2eIndex >= 0 ? args[e2eIndex + 1] : 'auto';
  if (!['auto', 'full', 'skip'].includes(e2eForce)) {
    throw new Error(`未知的 --e2e 取值：${e2eForce}；可用 auto|full|skip`);
  }
  const files = force ? [] : readStdin();
  const result = classifyChanges(files, force, { e2eForce });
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
