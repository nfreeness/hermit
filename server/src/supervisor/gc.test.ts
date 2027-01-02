import assert from 'node:assert/strict';
import test from 'node:test';
import type { RuntimeGcOptions, RuntimeGcSummary } from '@hermit/runtime/gc';
import { createHostPaths } from '@hermit/runtime/paths';
import { createHostAdapter } from '@hermit/platform';
import { SupervisorRuntimeGc, SUPERVISOR_GC_STARTUP_DELAY_MS } from './gc.js';

test('SupervisorRuntimeGc schedules one delayed startup pass and periodic passes with supervisor triggers and self-held nonce', async () => {
  const paths = createHostPaths({
    home: '/isolated/home',
    port: 19287,
    stageServerDir: '/isolated/home/runtime/current/server',
  });
  const host = createHostAdapter({
    platform: 'darwin',
    env: {},
    home: '/isolated/home',
    defaultHome: '/isolated/home',
  });
  const calls: RuntimeGcOptions[] = [];
  const logEntries: Array<{ level: string; msg: string; data?: Record<string, unknown> }> = [];
  let nonce: string | null = 'held-nonce-1';
  const scheduler = new SupervisorRuntimeGc({
    paths,
    host,
    log: (level, msg, data) => logEntries.push({ level, msg, data }),
    heldGcLockNonce: () => nonce,
    startupDelayMs: 15,
    intervalMs: 25,
    now: () => 1_700_000_000_000,
    graceMs: () => 1234,
    run: async (options) => {
      calls.push(options);
      options.log?.('runtime_gc_started', { trigger: options.trigger, roleLayout: true, protectedCount: 0 });
      return {
        ok: true,
        dryRun: false,
        trigger: options.trigger,
        skipped: null,
        skippedReasons: [],
        graceMs: 0,
        durationMs: 0,
        decisionMs: 0,
        plan: {
          builds: [],
          deps: [],
          nodes: [],
          temps: [],
          locks: [],
          roles: { api: [], web: [], runner: [], deps: [], node: [], generations: [] },
        },
        removed: {
          builds: [],
          deps: [],
          nodes: [],
          temps: [],
          locks: [],
          roles: { api: [], web: [], runner: [], deps: [], node: [], generations: [] },
        },
        counts: {
          removedBuilds: 0,
          removedDeps: 0,
          removedNodes: 0,
          removedTemps: 0,
          removedLocks: 0,
          protected: 0,
          skipped: 0,
          deferred: 0,
        },
        freedBytes: 0,
        protectedBuilds: [],
        entries: [],
        roleLayout: true,
        countsRoles: undefined,
      } as unknown as RuntimeGcSummary;
    },
  });
  assert.equal(SUPERVISOR_GC_STARTUP_DELAY_MS, 60_000);
  scheduler.start();
  scheduler.start();
  const deadline = Date.now() + 3000;
  while (calls.length < 3 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await scheduler.stop();
  assert.ok(calls.length >= 3, `expected >=3 passes, got ${calls.length}`);
  assert.equal(calls[0]!.trigger, 'supervisor_startup');
  for (const call of calls.slice(1)) assert.equal(call.trigger, 'supervisor_periodic');
  for (const call of calls) {
    assert.equal(call.roleLayout, true);
    assert.equal(call.dryRun, undefined);
    assert.equal(call.heldGcLockNonce, 'held-nonce-1');
    assert.equal(call.graceMs, 1234);
    assert.equal(call.now?.(), 1_700_000_000_000);
  }
  assert.ok(
    logEntries.some((entry) => entry.msg === 'runtime_gc_started' && entry.data?.trigger === 'supervisor_startup'),
  );
  const afterStop = calls.length;
  nonce = null;
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(calls.length, afterStop, 'stop must clear both timers');
});

test('SupervisorRuntimeGc reads the self-held nonce per run and skips overlapping triggers while one pass is in flight', async () => {
  const paths = createHostPaths({
    home: '/isolated/home',
    port: 19287,
    stageServerDir: '/isolated/home/runtime/current/server',
  });
  const host = createHostAdapter({
    platform: 'darwin',
    env: {},
    home: '/isolated/home',
    defaultHome: '/isolated/home',
  });
  const calls: RuntimeGcOptions[] = [];
  let release: (() => void) | null = null;
  const scheduler = new SupervisorRuntimeGc({
    paths,
    host,
    log: () => {},
    heldGcLockNonce: () => 'late-nonce',
    startupDelayMs: 5,
    intervalMs: 12,
    run: async (options) => {
      calls.push(options);
      if (calls.length === 1) {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return {} as RuntimeGcSummary;
    },
  });
  scheduler.start();
  const deadline = Date.now() + 2000;
  while (!release && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(release, 'first run must have started');
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(calls.length, 1, 'ticks must not overlap an in-flight pass');
  release!();
  await new Promise((resolve) => setTimeout(resolve, 30));
  await scheduler.stop();
  assert.ok(calls.length >= 2);
  assert.equal(calls[0]!.heldGcLockNonce, 'late-nonce');
});
