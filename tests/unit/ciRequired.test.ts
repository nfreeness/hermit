import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { verifyRequired } from '../../scripts/ci-required.mjs';

/**
 * required 汇总门禁：按 changes 输出的范围核对每个 job 的结果。应跑的 job
 * 被跳过、被取消或不存在都必须失败；不应跑的 job 允许 skipped。
 */

function needs(overrides: Record<string, string> = {}) {
  const results: Record<string, string> = {
    changes: 'success',
    static: 'success',
    tests: 'success',
    build: 'success',
    e2e: 'success',
    'pr-title': 'success',
    ...overrides,
  };
  return Object.fromEntries(Object.entries(results).map(([name, result]) => [name, { result }]));
}

const scope = { runUnit: true, runServerTests: true, runWebBuild: true, runE2e: true };

test('all green on a PR passes', () => {
  assert.deepEqual(verifyRequired(needs(), { eventName: 'pull_request', ...scope }), []);
});

test('docs-only PR may skip tests, build and e2e', () => {
  const results = needs({ tests: 'skipped', build: 'skipped', e2e: 'skipped' });
  assert.deepEqual(
    verifyRequired(results, {
      eventName: 'pull_request',
      runUnit: false,
      runServerTests: false,
      runWebBuild: false,
      runE2e: false,
    }),
    [],
  );
});

test('ci contract with unit tests still requires the tests job', () => {
  assert.deepEqual(
    verifyRequired(needs({ build: 'skipped', e2e: 'skipped' }), {
      eventName: 'pull_request',
      runUnit: true,
      runServerTests: false,
      runWebBuild: false,
      runE2e: false,
    }),
    [],
  );
  const problems = verifyRequired(needs({ tests: 'skipped', build: 'skipped', e2e: 'skipped' }), {
    eventName: 'pull_request',
    runUnit: true,
    runServerTests: false,
    runWebBuild: false,
    runE2e: false,
  });
  assert.ok(problems.some((problem) => problem.startsWith('tests:')));
});

test('merge dispatch skips pr-title but requires the rest', () => {
  const results = needs({ 'pr-title': 'skipped' });
  assert.deepEqual(verifyRequired(results, { eventName: 'workflow_dispatch', ...scope }), []);
});

test('a job that should have run but was skipped fails', () => {
  for (const [name, expected] of [
    ['static', {}],
    ['tests', {}],
    ['build', {}],
    ['e2e', {}],
  ] as const) {
    const problems = verifyRequired(needs({ [name]: 'skipped' }), {
      eventName: 'pull_request',
      ...scope,
      ...expected,
    });
    assert.ok(
      problems.some((problem) => problem.startsWith(`${name}:`)),
      `${name} ${problems.join('; ')}`,
    );
  }
});

test('any failure or cancellation fails even when the job was not expected', () => {
  for (const result of ['failure', 'cancelled', 'timed_out']) {
    const problems = verifyRequired(needs({ e2e: result }), {
      eventName: 'pull_request',
      runUnit: true,
      runServerTests: true,
      runWebBuild: true,
      runE2e: false,
    });
    assert.ok(
      problems.some((problem) => problem.startsWith('e2e:')),
      result,
    );
  }
});

test('a missing job or missing scope output fails closed', () => {
  const results = needs();
  delete results.tests;
  const problems = verifyRequired(results, { eventName: 'pull_request', ...scope });
  assert.ok(problems.some((problem) => problem.includes('tests: 期望 success，实际 missing')));
});

test('unexpected success when a job was allowed to skip is fine', () => {
  assert.deepEqual(
    verifyRequired(needs(), {
      eventName: 'pull_request',
      runUnit: false,
      runServerTests: false,
      runWebBuild: false,
      runE2e: false,
    }),
    [],
  );
});

test('CLI reads NEEDS_JSON and exits non-zero on failure', () => {
  const script = path.join(process.cwd(), 'scripts/ci-required.mjs');
  const ok = spawnSync(process.execPath, [script], {
    env: {
      ...process.env,
      NEEDS_JSON: JSON.stringify(needs({ 'pr-title': 'skipped' })),
      EVENT_NAME: 'workflow_dispatch',
      RUN_UNIT: 'true',
      RUN_SERVER_TESTS: 'true',
      RUN_WEB_BUILD: 'true',
      RUN_E2E: 'true',
    },
    encoding: 'utf8',
  });
  assert.equal(ok.status, 0, ok.stderr);

  const failed = spawnSync(process.execPath, [script], {
    env: {
      ...process.env,
      NEEDS_JSON: JSON.stringify(needs({ e2e: 'skipped' })),
      EVENT_NAME: 'pull_request',
      RUN_UNIT: 'true',
      RUN_SERVER_TESTS: 'true',
      RUN_WEB_BUILD: 'true',
      RUN_E2E: 'true',
    },
    encoding: 'utf8',
  });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /e2e: 期望 success，实际 skipped/);
});
