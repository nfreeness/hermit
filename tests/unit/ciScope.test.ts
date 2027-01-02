import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';

/**
 * The CI scope decides which checks run. A wrong "skip" is silent, so every
 * case here asserts the full output, not just one flag.
 */

const script = path.join(process.cwd(), 'scripts/ci-scope.mjs');
const FULL_MATRIX = JSON.stringify({
  include: [1, 2].map((shard) => ({ shard, total: 2 })),
});
const ONE_MATRIX = JSON.stringify({ include: [{ shard: 1, total: 1 }] });

function classify(files: string[], args: string[] = []): Record<string, string> {
  const result = spawnSync(process.execPath, [script, ...args], {
    input: files.join('\n'),
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  return Object.fromEntries(
    result.stdout
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split('=')),
  );
}

function expectScope(
  actual: Record<string, string>,
  expected: {
    scope: string;
    typecheck: boolean;
    unit: boolean;
    server: boolean;
    build: boolean;
    e2e: boolean;
    mode: 'none' | 'affected' | 'full';
    specs?: string;
  },
) {
  assert.deepEqual(actual, {
    scope: expected.scope,
    run_check: 'true',
    run_typecheck: String(expected.typecheck),
    run_unit: String(expected.unit),
    run_server_tests: String(expected.server),
    run_web_build: String(expected.build),
    run_e2e: String(expected.e2e),
    e2e_mode: expected.mode,
    e2e_specs: expected.specs ?? '',
    e2e_matrix: expected.mode === 'affected' ? ONE_MATRIX : FULL_MATRIX,
  });
}

test('docs-only changes run the formatter check and nothing else', () => {
  expectScope(classify(['docs/DEVELOPMENT.md', 'README.md', 'LICENSE']), {
    scope: 'docs',
    typecheck: false,
    unit: false,
    server: false,
    build: false,
    e2e: false,
    mode: 'none',
  });
});

test('CI workflow and verification scripts are a ci contract without server, build or e2e', () => {
  for (const files of [
    ['.github/workflows/ci.yml'],
    ['scripts/ci-scope.mjs', 'scripts/e2e-scope.mjs'],
    ['.claude/settings.json'],
    ['docs/DEVELOPMENT.md', '.github/workflows/ci.yml'],
  ]) {
    expectScope(classify(files), {
      scope: 'ci',
      typecheck: true,
      unit: true,
      server: false,
      build: false,
      e2e: false,
      mode: 'none',
    });
  }
});

test('e2e tooling scripts still fall back to full', () => {
  for (const file of ['scripts/e2e-server.mjs', 'scripts/e2e-sharded.mjs']) {
    expectScope(classify([file]), {
      scope: 'full',
      typecheck: true,
      unit: true,
      server: true,
      build: true,
      e2e: true,
      mode: 'full',
    });
  }
});

test('dev and check scripts are a ci contract without server tests, build or e2e', () => {
  for (const file of [
    'scripts/dev-server.mjs',
    'scripts/dev-server-lib.mjs',
    'scripts/ensure-deps.mjs',
    'scripts/merge-to-main.mjs',
  ]) {
    expectScope(classify([file]), {
      scope: 'ci',
      typecheck: true,
      unit: true,
      server: false,
      build: false,
      e2e: false,
      mode: 'none',
    });
  }
});

test('unit-test-only changes run typecheck and unit tests without build or e2e', () => {
  for (const file of ['tests/unit/desktopLifecycle.test.ts', 'tests/unit/ciScope.test.ts']) {
    expectScope(classify([file]), {
      scope: 'ci',
      typecheck: true,
      unit: true,
      server: false,
      build: false,
      e2e: false,
      mode: 'none',
    });
  }
});

test('server/desktop-only shared packages are mixed without web build or e2e', () => {
  for (const file of [
    'packages/runtime/src/localeCore.ts',
    'packages/platform/src/identity.ts',
    'packages/web-shell/src/index.ts',
  ]) {
    expectScope(classify([file]), {
      scope: 'mixed',
      typecheck: true,
      unit: true,
      server: true,
      build: false,
      e2e: false,
      mode: 'none',
    });
  }
});

test('native shell changes with runtime package and dev script skip web build and e2e', () => {
  const files = [
    'desktop/electron/main.ts',
    'desktop/electron/shellPolicy.ts',
    'docs/DESKTOP-REMOTE.md',
    'docs/DEVELOPMENT.md',
    'packages/runtime/src/localeCore.ts',
    'scripts/dev-server.mjs',
    'tests/unit/desktopLifecycle.test.ts',
  ];
  expectScope(classify(files), {
    scope: 'mixed',
    typecheck: true,
    unit: true,
    server: true,
    build: false,
    e2e: false,
    mode: 'none',
  });
});

test('server-only changes skip the web build and e2e', () => {
  expectScope(classify(['server/src/agent/run.ts']), {
    scope: 'server',
    typecheck: true,
    unit: true,
    server: true,
    build: false,
    e2e: false,
    mode: 'none',
  });
});

test('web-only changes run the web build and e2e; shared web paths stay full e2e', () => {
  expectScope(classify(['web/src/App.tsx', 'web/tokens/color.json']), {
    scope: 'web',
    typecheck: true,
    unit: true,
    server: false,
    build: true,
    e2e: true,
    mode: 'full',
  });
});

test('mapped leaf web areas run only their affected e2e specs on one shard', () => {
  expectScope(classify(['web/src/components/costs/CostsView.tsx']), {
    scope: 'web',
    typecheck: true,
    unit: true,
    server: false,
    build: true,
    e2e: true,
    mode: 'affected',
    specs: [
      'tests/e2e/costs-view.spec.ts',
      'tests/e2e/features.spec.ts',
      'tests/e2e/lazy-view-skeleton.spec.ts',
      'tests/e2e/sidebar-nav.spec.ts',
      'tests/e2e/smoke.spec.ts',
    ].join(' '),
  });
});

test('protocol changes are treated as full runtime changes', () => {
  expectScope(classify(['packages/protocol/src/index.ts']), {
    scope: 'full',
    typecheck: true,
    unit: true,
    server: true,
    build: true,
    e2e: true,
    mode: 'full',
  });
});

test('packages/export is an explicit shared runtime package, not unknown', () => {
  expectScope(classify(['packages/export/src/meta.ts']), {
    scope: 'full',
    typecheck: true,
    unit: true,
    server: true,
    build: true,
    e2e: true,
    mode: 'full',
  });
  expectScope(classify(['packages/export/src/generated/locales.ts']), {
    scope: 'full',
    typecheck: true,
    unit: true,
    server: true,
    build: true,
    e2e: true,
    mode: 'full',
  });
});

test('root configuration is treated as full', () => {
  for (const file of ['pnpm-lock.yaml', 'playwright.config.ts']) {
    const result = classify([file]);
    assert.equal(result.scope, 'full', file);
    assert.equal(result.run_e2e, 'true', file);
    assert.equal(result.run_server_tests, 'true', file);
  }
  for (const file of ['package.json', 'web/package.json']) {
    const result = classify([file]);
    assert.equal(result.scope, 'full', file);
    assert.equal(result.run_server_tests, 'true', file);
    assert.equal(result.run_e2e, 'false', file);
    assert.equal(result.e2e_mode, 'none', file);
  }
});

test('lint-only config keeps full scope but skips e2e', () => {
  const result = classify(['biome.json']);
  assert.equal(result.scope, 'full');
  assert.equal(result.run_server_tests, 'true');
  assert.equal(result.run_e2e, 'false');
  assert.equal(result.e2e_mode, 'none');
});

test('desktop-only changes typecheck without running e2e', () => {
  expectScope(classify(['desktop/src/main.ts']), {
    scope: 'desktop',
    typecheck: true,
    unit: true,
    server: false,
    build: false,
    e2e: false,
    mode: 'none',
  });
});

test('an unrecognized path falls back to full', () => {
  const result = classify(['some/new/tool.ts']);
  assert.equal(result.scope, 'full');
  assert.equal(result.run_e2e, 'true');
  assert.equal(result.run_server_tests, 'true');
});

test('an empty diff falls back to full', () => {
  assert.equal(classify([]).scope, 'full');
});

test('mixed changes take the union', () => {
  const result = classify(['web/src/App.tsx', 'server/src/agent/run.ts']);
  assert.equal(result.scope, 'mixed');
  assert.equal(result.run_server_tests, 'true');
  assert.equal(result.run_web_build, 'true');
  assert.equal(result.run_e2e, 'true');
  assert.equal(result.e2e_mode, 'full');
});

test('any two runtime packages form mixed, not the first single package', () => {
  for (const [files, expected] of [
    [['web/src/App.tsx', 'desktop/src/main.ts'], { server: 'false', web: 'true', e2e: 'true' }],
    [['server/src/agent/run.ts', 'desktop/src/main.ts'], { server: 'true', web: 'false', e2e: 'false' }],
    [
      ['web/src/App.tsx', 'server/src/agent/run.ts', 'desktop/src/main.ts'],
      { server: 'true', web: 'true', e2e: 'true' },
    ],
  ] as const) {
    const result = classify([...files]);
    assert.equal(result.scope, 'mixed');
    assert.equal(result.run_server_tests, expected.server);
    assert.equal(result.run_web_build, expected.web);
    assert.equal(result.run_e2e, expected.e2e);
  }
});

test('generated export styles follow web, not unknown', () => {
  expectScope(classify(['packages/export/src/generated/styles.ts']), {
    scope: 'web',
    typecheck: true,
    unit: true,
    server: false,
    build: true,
    e2e: true,
    mode: 'full',
  });
});

test('protocol stays full even with web files', () => {
  const result = classify(['web/src/App.tsx', 'packages/protocol/src/index.ts']);
  assert.equal(result.scope, 'full');
  assert.equal(result.run_server_tests, 'true');
  assert.equal(result.run_e2e, 'true');
});

test('subpackage build/test config and check scripts are infra, not the package scope', () => {
  for (const file of [
    'web/package.json',
    'web/tsconfig.json',
    'web/vite.config.ts',
    'web/lingui.config.ts',
    'web/scripts/check-i18n.mjs',
    'server/tsconfig.json',
    'desktop/scripts/dist.mjs',
    'packages/export/scripts/build-assets.mjs',
    'tests/tsconfig.json',
    'tests/perf/perf-budgets.json',
  ]) {
    const result = classify([file]);
    assert.equal(result.scope, 'full', file);
    assert.equal(result.run_typecheck, 'true', file);
    assert.equal(result.run_server_tests, 'true', file);
  }
});

test('a markdown file inside web/ still counts as web', () => {
  assert.equal(classify(['web/README.md']).scope, 'web');
});

test('--force overrides the file list for dispatch debugging', () => {
  assert.equal(classify([], ['--force', 'docs']).scope, 'docs');
  assert.equal(classify([], ['--force', 'ci']).scope, 'ci');
  assert.equal(classify([], ['--force', 'ci']).run_e2e, 'false');
  assert.equal(classify([], ['--force', 'server']).run_e2e, 'false');
  assert.equal(classify([], ['--force', 'web']).run_e2e, 'true');
  assert.equal(classify([], ['--force', 'full']).run_e2e, 'true');
});

test('--e2e full forces full e2e and --e2e skip drops e2e entirely', () => {
  const forcedFull = classify(['web/src/components/costs/CostsView.tsx'], ['--e2e', 'full']);
  assert.equal(forcedFull.e2e_mode, 'full');
  assert.equal(forcedFull.run_e2e, 'true');

  const skipped = classify(['web/src/App.tsx'], ['--e2e', 'skip']);
  assert.equal(skipped.e2e_mode, 'none');
  assert.equal(skipped.run_e2e, 'false');

  const docsForcedFull = classify(['docs/DEVELOPMENT.md'], ['--e2e', 'full']);
  assert.equal(docsForcedFull.e2e_mode, 'full');
  assert.equal(docsForcedFull.run_e2e, 'true');

  for (const files of [
    ['server/src/agent/run.ts'],
    ['desktop/src/main.ts'],
    ['scripts/ci-scope.mjs'],
    ['.github/workflows/ci.yml'],
  ]) {
    const result = classify(files, ['--e2e', 'full']);
    assert.equal(result.e2e_mode, 'full', files.join(','));
    assert.equal(result.run_e2e, 'true', files.join(','));
  }
});
