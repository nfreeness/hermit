import assert from 'node:assert/strict';
import test from 'node:test';
import { localGateSteps } from '../../scripts/merge-to-main.mjs';

/**
 * 本地合并门禁的选择必须与 ci-scope 的标志一一对应：少跑一项是静默漏检，
 * 多跑一项则让日常合并白等。这里固定每种范围实际会执行的命令。
 */

function flags(overrides: Partial<Record<string, boolean>> = {}) {
  return {
    run_check: true,
    run_typecheck: true,
    run_unit: true,
    run_server_tests: true,
    run_web_build: true,
    run_e2e: true,
    run_perf: true,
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
      run_e2e: false,
      run_perf: false,
    }),
  );
  assert.deepEqual(commandText(steps), ['pnpm check', 'pnpm check:docs']);
});

test('server-only adds typecheck, unit, server tests and perf but no web build or e2e', () => {
  const steps = localGateSteps(flags({ run_web_build: false, run_e2e: false }));
  const commands = commandText(steps);
  assert.ok(commands.includes('pnpm check:css'));
  assert.ok(commands.includes('pnpm deadcode'));
  assert.ok(commands.includes('pnpm typecheck'));
  assert.ok(commands.includes('pnpm test:unit'));
  assert.ok(commands.includes('pnpm test:server'));
  assert.ok(commands.includes('pnpm perf:gate'));
  assert.ok(!commands.some((command) => command.includes('build')));
  assert.ok(!commands.some((command) => command.includes('e2e')));
});

test('web/runtime changes add i18n, web build, release check, perf and sharded e2e', () => {
  const steps = localGateSteps(flags());
  const list = labels(steps);
  assert.ok(list.includes('i18n catalog 同步'));
  assert.deepEqual(
    commandText(steps).filter((command) => command.includes('web') || command.includes('release')),
    ['pnpm -C web run build', 'pnpm perf:check-release'],
  );
  assert.ok(list.indexOf('性能门禁（基准 main）') < list.indexOf('全量 e2e（分片，与 CI 同档重试）'));
});

test('perf uses local main as base and e2e runs with CI retry and no external instance', () => {
  const steps = localGateSteps(flags());
  const perf = steps.find((step) => step.label.startsWith('性能门禁'));
  assert.deepEqual(perf?.env, { PERF_GATE_BASE_REF: 'main' });
  const e2e = steps.find((step) => step.label.startsWith('全量 e2e'));
  assert.equal(e2e?.command?.join(' '), 'node scripts/e2e-sharded.mjs');
  assert.deepEqual(e2e?.env, { CI: '1', HERMIT_URL: '' });
});
