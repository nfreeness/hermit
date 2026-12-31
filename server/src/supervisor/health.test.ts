import assert from 'node:assert/strict';
import test from 'node:test';
import { PROTOCOL_EPOCH } from '@hermit/protocol';
import {
  API_STATS_TTL_MS,
  ApiStatsTracker,
  buildHealthPayload,
  parseApiStats,
  type ApiStatsPayload,
} from './health.js';
import type { ActiveRelease, SupervisorApiRecord } from './schema.js';
import type { ServerRuntime } from '../state/instance.js';

function stats(statsSeq: number, overrides: Partial<ApiStatsPayload> = {}): ApiStatsPayload {
  return {
    statsSeq,
    activeRuns: 0,
    drainableRuns: 0,
    activeTasks: 0,
    activeTerminals: 0,
    activeExports: [],
    ...overrides,
  };
}

test('parseApiStats validates sequence, counts and activeExports', () => {
  assert.deepEqual(parseApiStats({ ...stats(1), type: 'api.stats' }), stats(1));
  assert.equal(parseApiStats({ ...stats(1), statsSeq: 0 }), null);
  assert.equal(parseApiStats({ ...stats(1), activeRuns: -1 }), null);
  assert.equal(parseApiStats({ ...stats(1), activeRuns: '1' }), null);
  assert.equal(parseApiStats({ ...stats(1), activeExports: undefined }), null);
  assert.equal(parseApiStats({ ...stats(1), activeExports: [1] }), null);
  const old = { ...stats(1), seq: 1 };
  delete (old as Record<string, unknown>).statsSeq;
  assert.equal(parseApiStats(old), null);
});

test('ApiStatsTracker trusts only the active API within TTL and uses conservative lastKnown', () => {
  const tracker = new ApiStatsTracker();
  const now = 1_000_000;
  assert.deepEqual(tracker.snapshot('api-1', now), {
    countsKnown: false,
    counts: { activeRuns: 1, drainableRuns: 1, activeTasks: 1, activeTerminals: 1, activeExports: [] },
  });
  assert.equal(tracker.accept('api-1', stats(1, { activeRuns: 0, activeTasks: 3 }), now), true);
  assert.deepEqual(tracker.snapshot('api-1', now), {
    countsKnown: true,
    counts: { activeRuns: 0, drainableRuns: 0, activeTasks: 3, activeTerminals: 0, activeExports: [] },
  });
  // Duplicate or older sequence numbers are ignored.
  assert.equal(tracker.accept('api-1', stats(1, { activeRuns: 9 }), now + 100), false);
  assert.equal(tracker.accept('api-1', stats(0), now + 100), false);
  // Another API boot cannot poison the active cache.
  assert.equal(tracker.accept('api-2', stats(10, { activeRuns: 9 }), now + 100), true);
  assert.equal(tracker.snapshot('api-1', now + 100).countsKnown, false);
  assert.equal(tracker.snapshot('api-2', now + 100).counts.activeRuns, 9);
  // TTL boundary: a fresh heartbeat is known; one past the TTL falls back to
  // the conservative max(lastKnown, 1).
  const fresh = tracker.snapshot('api-2', now + 100 + API_STATS_TTL_MS);
  assert.equal(fresh.countsKnown, true);
  const expired = tracker.snapshot('api-2', now + 100 + API_STATS_TTL_MS + 1);
  assert.equal(expired.countsKnown, false);
  assert.equal(expired.counts.activeRuns, 9);
  assert.equal(expired.counts.activeTasks, 1);
  assert.equal(expired.counts.activeTerminals, 1);
  // Reset drops the old API's cache but keeps lastKnown for conservative fallback.
  tracker.reset();
  const afterReset = tracker.snapshot('api-2', now + 100);
  assert.equal(afterReset.countsKnown, false);
  assert.equal(afterReset.counts.activeRuns, 9);
});

test('buildHealthPayload separates Supervisor and activeRelease identities', () => {
  const runtime: ServerRuntime = {
    version: '0.2.4',
    buildId: 'supervisor-build',
    runtimeBuildKey: 'supervisor-key',
    pid: 100,
    pgid: 100,
    port: 8787,
    host: '127.0.0.1',
    bootId: 'supervisor-boot',
    startedAt: '2026-01-01T00:00:00.000Z',
    owner: 'cli',
    logFile: '',
  };
  const activeRelease: ActiveRelease = {
    releaseAnchor: '/anchor',
    releaseBuildKey: 'release-key',
    buildId: 'release-build',
    version: '0.2.5',
    apiDir: '/release',
    webDir: '/release/web/dist',
    runtimeBuildKey: 'release-key',
    runtimeBuiltAt: '2026-01-02T00:00:00.000Z',
    runtimePlatform: 'darwin',
    runtimeArch: 'arm64',
    runtimeLauncher: 'node',
  };
  const api: SupervisorApiRecord = {
    apiBootId: 'api-boot',
    pid: 200,
    buildKey: 'api-key',
    state: 'ready',
    rollbackTarget: null,
  };
  const payload = buildHealthPayload({
    runtime,
    activeRelease,
    supervisor: { pid: 100, bootId: 'supervisor-boot', buildKey: 'supervisor-key' },
    api,
    apiAvailable: true,
    counts: { countsKnown: true, counts: stats(1).activeExports.length ? stats(1) : { ...stats(1) } },
    protocolV2: true,
  });
  assert.equal(payload.app, 'hermit');
  assert.equal(payload.pid, 100);
  assert.equal(payload.bootId, 'supervisor-boot');
  assert.equal(payload.version, '0.2.5');
  assert.equal(payload.buildId, 'release-build');
  assert.equal(payload.runtimeBuildKey, 'release-key');
  assert.equal(payload.runtimeBuiltAt, '2026-01-02T00:00:00.000Z');
  assert.equal(payload.runtimePlatform, 'darwin');
  assert.equal(payload.runtimeArch, 'arm64');
  assert.equal(payload.runtimeLauncher, 'node');
  assert.deepEqual(payload.supervisor, { pid: 100, bootId: 'supervisor-boot', buildKey: 'supervisor-key' });
  assert.deepEqual(payload.api, { pid: 200, bootId: 'api-boot', buildKey: 'api-key', available: true });
  assert.deepEqual(payload.runners, []);
  assert.equal(payload.switchState, 'idle');
  assert.equal(payload.countsKnown, true);
  assert.equal(payload.protocolEpoch, PROTOCOL_EPOCH);
  assert.equal('appVersion' in payload, false);
  assert.equal('builtAt' in payload, false);

  const v1 = buildHealthPayload({
    runtime,
    activeRelease,
    supervisor: { pid: 100, bootId: 'supervisor-boot', buildKey: 'supervisor-key' },
    api: null,
    apiAvailable: false,
    counts: {
      countsKnown: false,
      counts: { activeRuns: 1, drainableRuns: 1, activeTasks: 1, activeTerminals: 1, activeExports: [] },
    },
    protocolV2: false,
  });
  assert.equal('protocolEpoch' in v1, false);
  assert.deepEqual(v1.api, { pid: null, bootId: null, buildKey: null, available: false });
  assert.equal(v1.countsKnown, false);
  assert.equal(v1.activeRuns, 1);
  assert.equal(v1.drainableRuns, 1);
  assert.equal(v1.activeTasks, 1);
  assert.equal(v1.activeTerminals, 1);
});
