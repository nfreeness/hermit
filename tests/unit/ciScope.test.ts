import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';

/**
 * The CI scope decides which checks run. A wrong "skip" is silent, so every
 * case here asserts the full output, not just one flag.
 */

const script = path.join(process.cwd(), 'scripts/ci-scope.mjs');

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

test('docs-only changes run the formatter check and nothing else', () => {
  assert.deepEqual(classify(['docs/DEVELOPMENT.md', 'README.md', 'LICENSE']), {
    scope: 'docs',
    run_check: 'true',
    run_typecheck: 'false',
    run_unit: 'false',
    run_server_tests: 'false',
    run_web_build: 'false',
    run_e2e: 'false',
    run_perf: 'false',
  });
});

test('server-only changes skip the web build and e2e but keep the perf ledger', () => {
  assert.deepEqual(classify(['server/src/agent/run.ts']), {
    scope: 'server',
    run_check: 'true',
    run_typecheck: 'true',
    run_unit: 'true',
    run_server_tests: 'true',
    run_web_build: 'false',
    run_e2e: 'false',
    run_perf: 'true',
  });
});

test('web-only changes run the web build and e2e but not server tests', () => {
  assert.deepEqual(classify(['web/src/App.tsx', 'web/tokens/color.json']), {
    scope: 'web',
    run_check: 'true',
    run_typecheck: 'true',
    run_unit: 'true',
    run_server_tests: 'false',
    run_web_build: 'true',
    run_e2e: 'true',
    run_perf: 'true',
  });
});

test('protocol changes are treated as full runtime changes', () => {
  assert.deepEqual(classify(['packages/protocol/src/index.ts']), {
    scope: 'full',
    run_check: 'true',
    run_typecheck: 'true',
    run_unit: 'true',
    run_server_tests: 'true',
    run_web_build: 'true',
    run_e2e: 'true',
    run_perf: 'true',
  });
});

test('root configuration is treated as full', () => {
  for (const file of ['package.json', 'pnpm-lock.yaml', 'playwright.config.ts', '.github/workflows/ci.yml']) {
    const result = classify([file]);
    assert.equal(result.scope, 'full', file);
    assert.equal(result.run_e2e, 'true', file);
    assert.equal(result.run_server_tests, 'true', file);
    assert.equal(result.run_perf, 'true', file);
  }
});

test('desktop-only changes typecheck without running e2e or perf checks', () => {
  assert.deepEqual(classify(['desktop/src/main.ts']), {
    scope: 'desktop',
    run_check: 'true',
    run_typecheck: 'true',
    run_unit: 'true',
    run_server_tests: 'false',
    run_web_build: 'false',
    run_e2e: 'false',
    run_perf: 'false',
  });
});

test('an unrecognized path falls back to full', () => {
  const result = classify(['some/new/tool.ts']);
  assert.equal(result.scope, 'full');
  assert.equal(result.run_e2e, 'true');
  assert.equal(result.run_server_tests, 'true');
  assert.equal(result.run_perf, 'true');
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
  assert.equal(result.run_perf, 'true');
});

test('a markdown file inside web/ still counts as web', () => {
  assert.equal(classify(['web/README.md']).scope, 'web');
});

test('--force overrides the file list for dispatch debugging', () => {
  assert.equal(classify([], ['--force', 'docs']).scope, 'docs');
  assert.equal(classify([], ['--force', 'docs']).run_perf, 'false');
  assert.equal(classify([], ['--force', 'server']).run_e2e, 'false');
  assert.equal(classify([], ['--force', 'server']).run_perf, 'true');
  assert.equal(classify([], ['--force', 'desktop']).run_perf, 'false');
  assert.equal(classify([], ['--force', 'web']).run_perf, 'true');
  assert.equal(classify([], ['--force', 'full']).run_e2e, 'true');
  assert.equal(classify([], ['--force', 'full']).run_perf, 'true');
});
