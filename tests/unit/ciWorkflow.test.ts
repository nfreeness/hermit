import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

/**
 * 自托管 Mac 只跑定时/手动重型门禁；PR 与合并 CI 必须留在托管 runner。
 * workflow 的触发条件与 job 形态是流程约束，改错不会让任何代码测试失败，
 * 所以在这里直接锁住关键结构。
 */

const root = process.cwd();
const ci = fs.readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8');
const desktop = fs.readFileSync(path.join(root, '.github/workflows/perf-desktop.yml'), 'utf8');

function jobBlock(yaml: string, name: string): string {
  const lines = yaml.split('\n');
  const start = lines.indexOf(`  ${name}:`);
  assert.ok(start >= 0, `找不到 job ${name}`);
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^ {2}[A-Za-z0-9_-]+:/.test(lines[index])) {
      end = index;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

test('perf-gate 只在每日定时或显式 perf 输入时触发', () => {
  const block = jobBlock(ci, 'perf-gate');
  assert.match(block, /github\.event_name == 'schedule'/);
  assert.match(block, /github\.event_name == 'workflow_dispatch' && inputs\.perf/);
  assert.doesNotMatch(block, /pull_request/);
  assert.doesNotMatch(block, /run_perf/);
  assert.match(ci, /^ {6}perf:\n {8}description: .*性能门禁/m);
});

test('desktop-gate 去掉 PR 触发，保留定时与手动', () => {
  assert.doesNotMatch(desktop, /pull_request:/);
  assert.doesNotMatch(desktop, /pull_request\./);
  assert.match(desktop, /^ {2}schedule:/m);
  assert.match(desktop, /^ {2}workflow_dispatch:/m);
});

test('changes 步骤保留重命名的旧路径，并输出 e2e 路由与矩阵', () => {
  const changes = jobBlock(ci, 'changes');
  assert.match(changes, /git diff --name-only --no-renames/);
  assert.match(changes, /e2e_mode: \$\{\{ steps\.route\.outputs\.e2e_mode \}\}/);
  assert.match(changes, /e2e_specs:/);
  assert.match(changes, /e2e_matrix:/);
  assert.match(changes, /--e2e/);
});

test('合并门禁可传 base SHA 作比对基线，并校验它是 HEAD 的祖先', () => {
  const changes = jobBlock(ci, 'changes');
  assert.match(ci, /^ {6}base:\n {8}description:.*\n {8}required: false\n {8}type: string/m);
  assert.match(changes, /BASE_SHA: \$\{\{ inputs\.base \}\}/);
  assert.match(changes, /E2E_SHARDS: \$\{\{ vars\.E2E_SHARDS \|\| '2' \}\}/);
  assert.match(changes, /git cat-file -e "\$\{BASE_SHA\}\^\{commit\}"/);
  assert.match(changes, /git merge-base --is-ancestor "\$BASE_SHA" HEAD/);
  assert.match(changes, /diff_base="\$BASE_SHA"/);
  assert.match(changes, /git diff --name-only --no-renames "\$diff_base"\.\.\.HEAD/);
});

test('macOS e2e 相关 job 缓存 Playwright 浏览器', () => {
  for (const name of ['e2e', 'e2e-single', 'main-full', 'flake-watch']) {
    const block = jobBlock(ci, name);
    assert.match(block, /actions\/cache@v6/, name);
    assert.match(block, /path: ~\/Library\/Caches\/ms-playwright/, name);
    assert.match(block, /key: playwright-\$\{\{ runner\.os \}\}-\$\{\{ hashFiles\('pnpm-lock\.yaml'\) \}\}/, name);
  }
});

test('静态检查、构建各只跑一次；平台测试矩阵 fail-fast 且只跑 Node 24', () => {
  const staticBlock = jobBlock(ci, 'static');
  assert.match(staticBlock, /runs-on: ubuntu-latest/);
  assert.doesNotMatch(staticBlock, /strategy:/);
  assert.match(staticBlock, /pnpm check\b/);
  assert.match(staticBlock, /pnpm check:docs/);
  assert.match(staticBlock, /pnpm typecheck/);
  assert.doesNotMatch(staticBlock, /pnpm test:server/);

  const tests = jobBlock(ci, 'tests');
  assert.match(tests, /fail-fast: true/);
  assert.match(tests, /vars\.MACOS_RUNNER \|\| 'macos-latest'/);
  assert.doesNotMatch(tests, /26\.15\.0/);
  assert.match(tests, /node-version-file: \.node-version/);
  assert.match(
    tests,
    /needs\.changes\.outputs\.run_unit == 'true' \|\| needs\.changes\.outputs\.run_server_tests == 'true'/,
  );
  assert.match(tests, /if: needs\.changes\.outputs\.run_unit == 'true'\s*\n\s*run: pnpm test:unit/);
  assert.match(tests, /if: needs\.changes\.outputs\.run_server_tests == 'true'\s*\n\s*run: pnpm test:server/);

  const build = jobBlock(ci, 'build');
  assert.match(build, /runs-on: ubuntu-latest/);
  assert.match(build, /lingui extract --clean/);
  assert.match(build, /pnpm -C web run build/);
  assert.match(build, /pnpm perf:check-release/);
});

test('e2e 等前置通过后才启动，全量分片并行，PR 按路由只跑受影响 spec', () => {
  const e2e = jobBlock(ci, 'e2e');
  assert.match(e2e, /needs: \[changes, static, tests, build\]/);
  assert.match(e2e, /needs\.static\.result != 'failure'/);
  assert.match(e2e, /needs\.tests\.result != 'cancelled'/);
  assert.match(e2e, /needs\.build\.result != 'failure'/);
  assert.match(e2e, /needs\.changes\.outputs\.e2e_mode != 'none'/);
  assert.match(e2e, /strategy:\s*\n\s*#.*\n\s*fail-fast: false/);
  assert.match(e2e, /matrix: \$\{\{ fromJSON\(needs\.changes\.outputs\.e2e_matrix\) \}\}/);
  assert.match(e2e, /--shard "\$E2E_SHARD\/\$E2E_TOTAL"/);
  assert.match(e2e, /--grep-invert @quarantine/);
  assert.match(e2e, /E2E_MODE.*affected/);
  assert.match(e2e, /name: e2e-test-results-\$\{\{ matrix\.shard \}\}/);
});

test('单 spec 调试是独立 job，不参与 required 汇总', () => {
  const single = jobBlock(ci, 'e2e-single');
  assert.match(single, /name: e2e \(single spec\)/);
  assert.match(single, /inputs\.spec/);
  assert.match(single, /pnpm test:e2e \$\{\{ inputs\.spec \}\}/);
  assert.doesNotMatch(jobBlock(ci, 'required'), /e2e-single/);
});

test('required 是唯一汇总门禁，总是评估且按范围核对每个 job 结果', () => {
  const required = jobBlock(ci, 'required');
  assert.match(required, /name: required/);
  assert.match(required, /always\(\)/);
  assert.match(required, /needs: \[changes, static, tests, build, e2e, pr-title\]/);
  assert.match(required, /node scripts\/ci-required\.mjs/);
  assert.match(required, /NEEDS_JSON: \$\{\{ toJSON\(needs\) \}\}/);
  assert.match(required, /RUN_UNIT: \$\{\{ needs\.changes\.outputs\.run_unit \}\}/);
  assert.match(ci, /^ {6}e2e:\n {8}description:.*\n {8}type: choice\n {8}options: \[auto, full, skip\]/m);
  assert.match(
    ci,
    /^ {6}scope:\n {8}description:.*\n {8}type: choice\n {8}options: \[auto, docs, ci, server, web, desktop, full\]/m,
  );
});

test('concurrency 不取消定时任务，macOS runner 默认 GitHub 托管并可由变量覆盖', () => {
  assert.match(ci, /cancel-in-progress: \$\{\{ github\.event_name != 'schedule' \}\}/);
  assert.doesNotMatch(ci, /runs-on: (?:namespace-profile-macos|macos-latest)\s*$/m);
  const macosRunsOn = ci.split('\n').filter((line) => /^\s*runs-on:/.test(line) && /macos|MACOS_RUNNER/.test(line));
  assert.ok(macosRunsOn.length >= 4, `macOS runs-on 行数不足：${macosRunsOn.length}`);
  for (const line of macosRunsOn) {
    assert.match(line, /vars\.MACOS_RUNNER \|\| 'macos-latest'/, line);
  }
});
