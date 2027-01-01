import assert from 'node:assert/strict';
import test from 'node:test';
import { findFailedJob, localGateSteps } from '../../scripts/merge-to-main.mjs';

/**
 * 本地合并门禁的选择必须与 ci-scope 的标志一一对应：少跑一项是静默漏检，
 * 多跑一项则让日常合并白等。性能与 e2e 交给托管 CI 或夜间/发版前验证，
 * 不属于本地快检。
 */

function flags(overrides: Partial<Record<string, boolean>> = {}) {
  return {
    run_check: true,
    run_typecheck: true,
    run_unit: true,
    run_server_tests: true,
    run_web_build: true,
    run_e2e: false,
    ...overrides,
  };
}

function labels(steps: ReturnType<typeof localGateSteps>): string[] {
  return steps.map((step) => step.label);
}

function commandText(steps: ReturnType<typeof localGateSteps>): string[] {
  return steps.flatMap((step) => (step.command ? [step.command.join(' ')] : []));
}

test('docs-only runs only check and doc links', () => {
  const steps = localGateSteps(
    flags({
      run_typecheck: false,
      run_unit: false,
      run_server_tests: false,
      run_web_build: false,
    }),
  );
  assert.deepEqual(commandText(steps), ['pnpm check', 'pnpm check:docs']);
});

test('server-only adds typecheck, unit and server tests but no web build or e2e', () => {
  const steps = localGateSteps(flags({ run_web_build: false }));
  const commands = commandText(steps);
  assert.ok(commands.includes('pnpm check:css'));
  assert.ok(commands.includes('pnpm deadcode'));
  assert.ok(commands.includes('pnpm typecheck'));
  assert.ok(commands.includes('pnpm test:unit'));
  assert.ok(commands.includes('pnpm test:server'));
  assert.ok(!commands.some((command) => command.includes('build')));
  assert.ok(!commands.some((command) => command.includes('e2e')));
  assert.ok(!commands.some((command) => command.includes('perf:gate')));
});

test('web/runtime changes add i18n, web build and release check but never perf or e2e', () => {
  const steps = localGateSteps(flags());
  const list = labels(steps);
  assert.ok(list.includes('i18n catalog 同步'));
  assert.deepEqual(
    commandText(steps).filter((command) => command.includes('web') || command.includes('release')),
    ['pnpm -C web run build', 'pnpm perf:check-release'],
  );
  assert.ok(!commandText(steps).some((command) => command.includes('e2e')));
  assert.ok(!commandText(steps).some((command) => command.includes('perf:gate')));
});

test('a completed failed job ends the CI wait early; skipped jobs do not', () => {
  const jobs = [
    { name: 'scope', status: 'completed', conclusion: 'success' },
    { name: 'e2e', status: 'in_progress', conclusion: '' },
    { name: 'verify (ubuntu-latest)', status: 'completed', conclusion: 'failure' },
    { name: 'pr-title', status: 'completed', conclusion: 'skipped' },
  ];
  assert.equal(findFailedJob(jobs)?.name, 'verify (ubuntu-latest)');
  assert.equal(findFailedJob([{ name: 'scope', status: 'completed', conclusion: 'success' }]), null);
  assert.equal(findFailedJob([]), null);
});
