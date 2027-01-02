import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { E2E_AREAS, E2E_BASE_SPECS, classifyE2e } from '../../scripts/e2e-scope.mjs';

/**
 * PR 的 e2e 路由只覆盖能影响浏览器端到端的行为：显式映射的叶子区域缩小
 * 到受影响 spec，共享层/未知路径回退全量，与 e2e 无关的路径直接跳过。
 * 映射里的 spec 必须真实存在，避免改名后静默漏跑。
 */

const script = path.join(process.cwd(), 'scripts/e2e-scope.mjs');
const allSpecs = [...E2E_BASE_SPECS, ...E2E_AREAS.flatMap((area) => area.specs)];

test('every mapped spec and base spec exists on disk', () => {
  for (const spec of new Set(allSpecs)) {
    assert.ok(fs.existsSync(path.join(process.cwd(), spec)), spec);
  }
});

test('each area has at least one source directory that exists', () => {
  const samples: Record<string, string> = {
    costs: 'web/src/components/costs/CostsView.tsx',
    diagnostics: 'web/src/diagnostics/clientLog.ts',
    extensions: 'web/src/components/extensions/ExtensionsView.tsx',
    remote: 'web/src/components/remote/RemoteView.tsx',
    terminal: 'web/src/components/terminal/TerminalPanel.tsx',
    export: 'web/src/export/session-export.ts',
  };
  for (const area of E2E_AREAS) {
    const sample = samples[area.name];
    assert.ok(sample, area.name);
    assert.ok(fs.existsSync(path.join(process.cwd(), sample)), sample);
    assert.ok(
      area.paths.some((pattern) => pattern.test(sample)),
      area.name,
    );
  }
});

test('shared web paths, server, config and e2e helpers fall back to full', () => {
  for (const file of [
    'web/src/App.tsx',
    'web/src/components/Sidebar.tsx',
    'web/src/components/ui/Button.tsx',
    'web/src/components/layout/AppShell.tsx',
    'web/src/components/settings/SettingsView.tsx',
    'web/src/styles/tokens.css',
    'web/tokens/color.json',
    'web/src/locales/zh-CN.po',
    'web/src/state/clientStore.ts',
    'server/src/agent/run.ts',
    'packages/protocol/src/index.ts',
    'playwright.config.ts',
    'pnpm-lock.yaml',
    'tests/e2e/corpus.ts',
    'packages/export/src/meta.ts',
    'packages/export/src/generated/styles.ts',
    'packages/export/src/generated/locales.ts',
    'scripts/e2e-server.mjs',
    'scripts/e2e-sharded.mjs',
  ]) {
    assert.equal(classifyE2e([file]).e2e_mode, 'full', file);
  }
});

test('changes that cannot affect browser e2e are skipped instead of forcing full', () => {
  for (const file of [
    'desktop/electron/main.ts',
    'desktop/electron/shellPolicy.ts',
    'app/ios/HermitApp.swift',
    'packages/runtime/src/localeCore.ts',
    'packages/platform/src/identity.ts',
    'packages/web-shell/src/index.ts',
    'docs/DEVELOPMENT.md',
    'README.md',
    'biome.json',
    'package.json',
    'web/package.json',
    'web/tsconfig.json',
    '.github/workflows/ci.yml',
    '.claude/settings.json',
    'scripts/dev-server.mjs',
    'scripts/dev-server-lib.mjs',
    'scripts/ensure-deps.mjs',
    'scripts/ci-scope.mjs',
    'web/scripts/check-i18n.mjs',
    'tests/unit/desktopLifecycle.test.ts',
    'tests/perf/perf-budgets.json',
    'web/src/components/costs/CostsView.test.tsx',
    'server/src/agent/run.test.ts',
  ]) {
    assert.equal(classifyE2e([file]).e2e_mode, 'none', file);
  }
});

test('irrelevant files do not widen a leaf area or hide a shared web change', () => {
  const leaf = classifyE2e([
    'desktop/electron/main.ts',
    'packages/runtime/src/localeCore.ts',
    'scripts/dev-server.mjs',
    'docs/DEVELOPMENT.md',
    'tests/unit/desktopLifecycle.test.ts',
    'web/src/components/costs/CostsView.tsx',
  ]);
  assert.equal(leaf.e2e_mode, 'affected');
  assert.ok(leaf.e2e_specs.split(' ').includes('tests/e2e/costs-view.spec.ts'));

  const shared = classifyE2e(['desktop/electron/main.ts', 'web/src/components/Sidebar.tsx']);
  assert.equal(shared.e2e_mode, 'full');
});

test('mapped leaf areas run their specs plus the cross-cutting base set on one shard', () => {
  const result = classifyE2e(['web/src/components/costs/CostsView.tsx']);
  assert.equal(result.e2e_mode, 'affected');
  const specs = result.e2e_specs.split(' ');
  assert.ok(specs.includes('tests/e2e/costs-view.spec.ts'));
  for (const base of E2E_BASE_SPECS) assert.ok(specs.includes(base), base);
  assert.match(result.e2e_matrix, /"total":1/);
});

test('changes across multiple mapped areas union their specs; any unmapped file returns full', () => {
  const union = classifyE2e([
    'web/src/components/costs/CostsView.tsx',
    'web/src/components/terminal/TerminalPanel.tsx',
  ]);
  assert.equal(union.e2e_mode, 'affected');
  assert.ok(union.e2e_specs.includes('tests/e2e/costs-view.spec.ts'));
  assert.ok(union.e2e_specs.includes('tests/e2e/terminal-owner.spec.ts'));

  const mixed = classifyE2e(['web/src/components/costs/CostsView.tsx', 'web/src/components/Sidebar.tsx']);
  assert.equal(mixed.e2e_mode, 'full');
});

test('changing only e2e spec files runs those specs plus the base set', () => {
  const result = classifyE2e(['tests/e2e/costs-view.spec.ts']);
  assert.equal(result.e2e_mode, 'affected');
  assert.ok(result.e2e_specs.split(' ').includes('tests/e2e/costs-view.spec.ts'));
});

test('skip, no e2e, force full and empty diffs behave as documented', () => {
  assert.equal(classifyE2e(['web/src/components/costs/CostsView.tsx'], { runE2e: false }).e2e_mode, 'none');
  assert.equal(classifyE2e(['web/src/components/costs/CostsView.tsx'], { force: 'skip' }).e2e_mode, 'none');
  const full = classifyE2e(['web/src/components/costs/CostsView.tsx'], { force: 'full' });
  assert.equal(full.e2e_mode, 'full');
  assert.match(full.e2e_matrix, /"total":2/);
  // 显式 --e2e full（调试或强制全量）不能被执行范围短路，否则 docs/ci/server 改动会静默跳过 e2e。
  for (const files of [['server/src/agent/run.ts'], ['scripts/ci-scope.mjs'], ['docs/DEVELOPMENT.md']]) {
    const forced = classifyE2e(files, { runE2e: false, force: 'full' });
    assert.equal(forced.e2e_mode, 'full', files.join(','));
    assert.match(forced.e2e_matrix, /"total":2/, files.join(','));
  }
  assert.equal(
    classifyE2e(['web/src/components/costs/CostsView.tsx'], { force: 'skip', runE2e: true }).e2e_mode,
    'none',
  );
  assert.equal(classifyE2e([]).e2e_mode, 'full');
});

test('CLI prints key=value lines for the workflow', () => {
  const result = spawnSync(process.execPath, [script], {
    input: 'web/src/diagnostics/clientLog.ts\n',
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  const lines = Object.fromEntries(
    result.stdout
      .trim()
      .split('\n')
      .map((line) => line.split('=')),
  );
  assert.equal(lines.e2e_mode, 'affected');
  assert.ok(lines.e2e_specs.includes('tests/e2e/diagnostics-ui.spec.ts'));
  assert.ok(JSON.parse(lines.e2e_matrix).include.length === 1);
});

test('E2E_SHARDS env overrides full shard count and rejects invalid values', () => {
  const full = spawnSync(process.execPath, [script], {
    input: 'server/src/agent/run.ts\n',
    encoding: 'utf8',
    env: { ...process.env, E2E_SHARDS: '3' },
  });
  assert.equal(full.status, 0, full.stderr);
  const lines = Object.fromEntries(
    full.stdout
      .trim()
      .split('\n')
      .map((line) => line.split('=')),
  );
  const matrix = JSON.parse(lines.e2e_matrix);
  assert.equal(matrix.include.length, 3);
  assert.deepEqual(
    matrix.include.map((entry: { shard: number; total: number }) => [entry.shard, entry.total]),
    [
      [1, 3],
      [2, 3],
      [3, 3],
    ],
  );

  const invalid = spawnSync(process.execPath, [script], {
    input: 'server/src/agent/run.ts\n',
    encoding: 'utf8',
    env: { ...process.env, E2E_SHARDS: '0' },
  });
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /E2E_SHARDS/);
});
