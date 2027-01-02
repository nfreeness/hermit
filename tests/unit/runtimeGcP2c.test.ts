import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { RuntimeGcEntry, RuntimeGcSummary } from '../../packages/runtime/src/gc.ts';
import type { UpgradeStateV1 } from '../../packages/runtime/src/upgradePolicy.ts';
import {
  DEFAULT_NODE_VERSION,
  createGcFixture,
  makeSupervisorState,
  type FixtureRelease,
  type GcFixture,
  type MakeRoleReleaseOptions,
} from './fixtures/runtimeGcFixture.ts';

function withFixture(fn: (fixture: GcFixture) => Promise<void> | void): Promise<void> {
  const fixture = createGcFixture();
  return Promise.resolve(fn(fixture)).finally(() => fixture.cleanup());
}

let keySeq = 0;
function uniqueKey(prefix: string): string {
  keySeq += 1;
  return `${prefix}${String(keySeq).padStart(6, '0')}`;
}

function makeRelease(fixture: GcFixture, options: MakeRoleReleaseOptions = {}): FixtureRelease {
  const n = uniqueKey('k').slice(1);
  return fixture.makeRoleRelease({
    buildId: `desktop@1.${n}.0`,
    version: `1.${n}.0`,
    keys: {
      supervisorBuildKey: uniqueKey('sup'),
      apiBuildKey: uniqueKey('api'),
      webBuildKey: uniqueKey('web'),
      runnerBuildKey: uniqueKey('run'),
      releaseBuildKey: uniqueKey('rel'),
    },
    depsKey: uniqueKey('deps'),
    nodeVersion: DEFAULT_NODE_VERSION,
    ...options,
  });
}

function runnerRelease(fixture: GcFixture): FixtureRelease {
  return makeRelease(fixture, {
    roles: ['runner'],
    anchor: false,
    ensureRolesDeps: false,
    ensureRolesNode: false,
  });
}

function activeUpgrade(_fixture: GcFixture, release: FixtureRelease): UpgradeStateV1 {
  const anchorName = release.anchor?.name ?? '';
  return {
    version: 1,
    active: {
      buildKey: release.keys.releaseBuildKey,
      depsKey: String(release.anchor?.marker.depsKey ?? 'depsKey0001'),
      buildId: release.buildId,
      appVersion: release.version,
      builtAt: release.builtAt,
      platform: release.platform,
      arch: release.arch,
      runtimeDir: `runtime/${anchorName}`,
      observedAt: '2027-01-01T00:00:00.000Z',
    },
    pending: null,
  };
}

function setupActive(fixture: GcFixture): FixtureRelease {
  const active = makeRelease(fixture, { roles: ['api', 'web'] });
  fixture.writeSupervisor(makeSupervisorState(fixture.runtimeRoot, active));
  fixture.writeUpgrade(activeUpgrade(fixture, active));
  fixture.setSnapshot(new Map());
  return active;
}

function entryOf(summary: RuntimeGcSummary, name: string): RuntimeGcEntry | undefined {
  return summary.entries.find((entry) => entry.name === name);
}

function runRole(fixture: GcFixture, overrides: Parameters<GcFixture['run']>[0] = {}): Promise<RuntimeGcSummary> {
  return fixture.run({ roleLayout: true, graceMs: 0, ...overrides });
}

function generatorRecord(
  release: FixtureRelease,
  generation: number,
  state: 'retired' | 'dead' | 'active' | 'trial' | 'draining' | 'unresponsive',
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    generation,
    state,
    buildKey: release.keys.runnerBuildKey,
    pid: 4321,
    processStart: '2027-01-01T00:00:00.000Z',
    socketPath: `run/runner-${generation}-abcd1234.sock`,
    startedAt: '2027-01-01T00:00:00.000Z',
    ...extra,
  };
}

interface AckEntryInput {
  appliedSeq?: number;
  appliedCriticalSeq?: number;
  closed?: { observedThroughSeq: number; drainedAt: string } | null;
}

function writeAckEntries(fixture: GcFixture, entries: Record<number, AckEntryInput>): string {
  const file = path.join(fixture.home, 'runner-outbox-ack.json');
  const generations: Record<string, unknown> = {};
  for (const [gen, entry] of Object.entries(entries)) {
    const genEntry: Record<string, unknown> = {
      appliedSeq: entry.appliedSeq ?? 0,
      appliedCriticalSeq: entry.appliedCriticalSeq ?? 0,
      recentEventIds: [],
      updatedAt: '2027-01-01T00:00:00.000Z',
    };
    if (entry.closed !== null && entry.closed !== undefined) {
      genEntry.closed = entry.closed;
    }
    generations[gen] = genEntry;
  }
  writeFileSync(file, `${JSON.stringify({ v: 1, generations })}\n`);
  return file;
}

function writeAck(fixture: GcFixture, generation: number, entry: AckEntryInput = {}): string {
  return writeAckEntries(fixture, { [generation]: entry });
}

function writeOutboxMeta(fixture: GcFixture, generation: number, lastSeq: number, compactedThroughSeq = 0): void {
  writeFileSync(
    path.join(fixture.home, 'runner', String(generation), 'outbox.meta.json'),
    `${JSON.stringify({
      v: 1,
      generation,
      lastSeq,
      compactedThroughSeq,
      updatedAt: '2027-01-01T00:00:00.000Z',
    })}\n`,
  );
}

function outboxLine(generation: number, seq: number, critical = false): string {
  return `${JSON.stringify({
    v: 1,
    eventId: `evt-${seq}`,
    generation,
    seq,
    type: 'run.turnEnd',
    critical,
    payload: {},
    createdAt: '2027-01-01T00:00:00.000Z',
  })}\n`;
}

function drainedClaim(observedThroughSeq: number, appliedCriticalSeq = observedThroughSeq): Record<string, unknown> {
  return {
    observedThroughSeq,
    appliedCriticalSeq,
    drainedAt: '2027-01-01T00:00:05.000Z',
    apiBootId: 'apiboot0001',
  };
}

test('top-level activeExportsUnknown:true protects every retired/dead generation', async () => {
  await withFixture(async (fixture) => {
    const active = setupActive(fixture);
    const r30 = runnerRelease(fixture);
    const r31 = runnerRelease(fixture);
    fixture.makeGeneration(30);
    fixture.makeGeneration(31);
    fixture.writeSupervisor(
      makeSupervisorState(fixture.runtimeRoot, active, {
        activeExports: [],
        activeExportsVersion: 2,
        activeExportsUnknown: true,
        outboxPendingReplay: [30],
        runners: [generatorRecord(r30, 30, 'retired'), generatorRecord(r31, 31, 'dead')],
      }),
    );
    const summary = await runRole(fixture);
    for (const gen of [30, 31]) {
      const entry = entryOf(summary, `runner/${gen}`);
      assert.equal(entry?.action, 'protected', `runner/${gen}: ${entry?.reasons.join(',')}`);
      assert.ok(entry?.reasons.includes('runner_active_exports_unknown'));
      assert.equal(existsSync(path.join(fixture.home, 'runner', String(gen))), true);
    }
    // Once the writer confirms a known set again, only referenced generations stay protected.
    fixture.writeSupervisor(
      makeSupervisorState(fixture.runtimeRoot, active, {
        activeExports: ['31'],
        activeExportsVersion: 3,
        activeExportsUnknown: false,
        runners: [generatorRecord(r30, 30, 'retired'), generatorRecord(r31, 31, 'dead')],
      }),
    );
    const resolved = await runRole(fixture);
    assert.equal(entryOf(resolved, 'runner/30')?.action, 'removed');
    assert.equal(entryOf(resolved, 'runner/31')?.action, 'protected');
    assert.ok(entryOf(resolved, 'runner/31')?.reasons.includes('runner_export_ref'));
  });
});

test('top-level activeExports wins over legacy api.activeExports; legacy fallback remains valid', async () => {
  await withFixture(async (fixture) => {
    const active = setupActive(fixture);
    const r30 = runnerRelease(fixture);
    const r31 = runnerRelease(fixture);
    fixture.makeGeneration(30);
    fixture.makeGeneration(31);
    const base = makeSupervisorState(fixture.runtimeRoot, active, {
      runners: [generatorRecord(r30, 30, 'retired'), generatorRecord(r31, 31, 'retired')],
    });
    // New writer: top-level activeExports is authoritative; stale api.activeExports is ignored.
    fixture.writeSupervisor({
      ...base,
      activeExports: ['30'],
      activeExportsVersion: 1,
      activeExportsUnknown: false,
      api: { ...(base.api as Record<string, unknown>), activeExports: ['31'] },
    });
    const summary = await runRole(fixture);
    assert.equal(entryOf(summary, 'runner/30')?.action, 'protected');
    assert.ok(entryOf(summary, 'runner/30')?.reasons.includes('runner_export_ref'));
    assert.equal(entryOf(summary, 'runner/31')?.action, 'removed');
  });
  // Legacy file without a top-level field still falls back to api.activeExports.
  await withFixture(async (fixture) => {
    const active = setupActive(fixture);
    const r30 = runnerRelease(fixture);
    const r31 = runnerRelease(fixture);
    fixture.makeGeneration(30);
    fixture.makeGeneration(31);
    const base = makeSupervisorState(fixture.runtimeRoot, active, {
      runners: [generatorRecord(r30, 30, 'retired'), generatorRecord(r31, 31, 'retired')],
    });
    fixture.writeSupervisor({
      ...base,
      api: { ...(base.api as Record<string, unknown>), activeExports: ['31'] },
    });
    const legacy = await runRole(fixture);
    assert.equal(entryOf(legacy, 'runner/30')?.action, 'removed');
    assert.equal(entryOf(legacy, 'runner/31')?.action, 'protected');
    assert.ok(entryOf(legacy, 'runner/31')?.reasons.includes('runner_export_ref'));
  });
});

test('legacy P2a/P2b supervisor.json without the new P2c fields stays valid', async () => {
  await withFixture(async (fixture) => {
    const active = setupActive(fixture);
    const r30 = runnerRelease(fixture);
    fixture.makeGeneration(30, { outbox: '' });
    const base = makeSupervisorState(fixture.runtimeRoot, active, {
      runners: [{ generation: 30, state: 'retired', buildKey: r30.keys.runnerBuildKey }],
    });
    assert.equal('activeExports' in base, false);
    assert.equal('activeExportsUnknown' in base, false);
    assert.equal('outboxPendingReplay' in base, false);
    fixture.writeSupervisor(base);
    const summary = await runRole(fixture);
    assert.equal(entryOf(summary, 'runner/30')?.action, 'removed');
    assert.equal(summary.skipped, null);
  });
});

test('swept historical retired/dead records with no generation dir are ignored; existing dir without runner role stays runner_unmapped', async () => {
  await withFixture(async (fixture) => {
    const active = setupActive(fixture);
    const r30 = runnerRelease(fixture);
    const sweptRetired = runnerRelease(fixture);
    const sweptDead = runnerRelease(fixture);
    fixture.makeGeneration(30);
    fixture.writeSupervisor(
      makeSupervisorState(fixture.runtimeRoot, active, {
        runners: [
          generatorRecord(r30, 30, 'retired'),
          // No STATE_DIR/runner/98 or /99 and no matching runner role marker.
          generatorRecord(sweptRetired, 98, 'retired'),
          generatorRecord(sweptDead, 99, 'dead'),
        ],
      }),
    );
    const summary = await runRole(fixture);
    assert.equal(summary.skipped, null);
    assert.equal(entryOf(summary, 'runner/30')?.action, 'removed');
    assert.equal(existsSync(path.join(fixture.home, 'runner', '30')), false);
    // A live/unmapped record with no generation dir is still conservative.
    fixture.writeSupervisor(
      makeSupervisorState(fixture.runtimeRoot, active, {
        runners: [generatorRecord(r30, 30, 'retired'), generatorRecord(sweptRetired, 98, 'trial')],
      }),
    );
    const liveUnmapped = await runRole(fixture);
    assert.ok(liveUnmapped.skippedReasons.includes('runtime_instance_unverified'));
    // A retired record whose generation dir still exists but has no matching runner marker stays conservative too.
    fixture.makeGeneration(98);
    fixture.writeSupervisor(
      makeSupervisorState(fixture.runtimeRoot, active, {
        runners: [generatorRecord(sweptRetired, 98, 'retired')],
      }),
    );
    const dirWithoutRole = await runRole(fixture);
    assert.ok(dirWithoutRole.skippedReasons.includes('runtime_instance_unverified'));
    assert.equal(entryOf(dirWithoutRole, 'runner/98')?.action, 'protected');
    assert.ok(entryOf(dirWithoutRole, 'runner/98')?.reasons.includes('runtime_instance_unverified'));
  });
});

test('outboxDrained clears a retired/dead generation only after read-only ack closed + outbox tail verification', async () => {
  await withFixture(async (fixture) => {
    const active = setupActive(fixture);
    const r30 = runnerRelease(fixture);
    fixture.makeGeneration(30, { outbox: `${outboxLine(30, 1, true)}${outboxLine(30, 2, true)}` });
    writeOutboxMeta(fixture, 30, 2);
    writeAck(fixture, 30, {
      appliedSeq: 2,
      appliedCriticalSeq: 2,
      closed: { observedThroughSeq: 2, drainedAt: '2027-01-01T00:00:05.000Z' },
    });
    fixture.writeSupervisor(
      makeSupervisorState(fixture.runtimeRoot, active, {
        runners: [
          generatorRecord(r30, 30, 'retired', {
            retiredAt: '2027-01-01T00:00:04.000Z',
            deathReason: 'idle',
            outboxDrained: drainedClaim(2),
          }),
        ],
      }),
    );
    const ackBefore = readFileSync(path.join(fixture.home, 'runner-outbox-ack.json'), 'utf8');
    const supervisorBefore = readFileSync(path.join(fixture.runtimeRoot, 'supervisor.json'), 'utf8');
    const summary = await runRole(fixture);
    assert.equal(entryOf(summary, 'runner/30')?.action, 'removed');
    assert.equal(existsSync(path.join(fixture.home, 'runner', '30')), false);
    // GC is strictly read-only: it never rewrites the ack cursor or supervisor state.
    assert.equal(readFileSync(path.join(fixture.home, 'runner-outbox-ack.json'), 'utf8'), ackBefore);
    assert.equal(readFileSync(path.join(fixture.runtimeRoot, 'supervisor.json'), 'utf8'), supervisorBefore);
  });
});

test('outboxDrained rejects meta-lagging claims until the API consumed the actual complete outbox EOF', async () => {
  await withFixture(async (fixture) => {
    const active = setupActive(fixture);
    const r30 = runnerRelease(fixture);
    // Crash between append and meta write: outbox has complete seq 1..5, meta still says 4.
    fixture.makeGeneration(30, {
      outbox: [1, 2, 3, 4, 5].map((seq) => outboxLine(30, seq, true)).join(''),
    });
    writeOutboxMeta(fixture, 30, 4);
    // API only trusted meta.lastSeq and closed at 4; claim mirrors that stale value.
    writeAck(fixture, 30, {
      appliedSeq: 4,
      appliedCriticalSeq: 4,
      closed: { observedThroughSeq: 4, drainedAt: '2027-01-01T00:00:05.000Z' },
    });
    fixture.writeSupervisor(
      makeSupervisorState(fixture.runtimeRoot, active, {
        runners: [
          generatorRecord(r30, 30, 'retired', {
            outboxDrained: drainedClaim(4, 4),
          }),
        ],
      }),
    );
    const stale = await runRole(fixture);
    const staleEntry = entryOf(stale, 'runner/30');
    assert.equal(staleEntry?.action, 'protected');
    assert.ok(staleEntry?.reasons.includes('runner_outbox_pending'));
    assert.equal(existsSync(path.join(fixture.home, 'runner', '30')), true);
    const rejected = fixture.logs.find((event) => event.msg === 'runtime_gc_outbox_drained_rejected');
    assert.equal(rejected?.data?.reason, 'ack_observed_short');
    assert.equal(rejected?.data?.generation, 30);
    assert.equal(rejected?.data?.name, 'runner/30');
    assert.equal(
      String(rejected?.data?.name).includes(String(fixture.home)),
      false,
      'log must not contain the absolute home path',
    );

    // Now the API reads to the actual EOF (seq 5): ack closed/claim advance to 5 while meta still lags at 4.
    writeAck(fixture, 30, {
      appliedSeq: 5,
      appliedCriticalSeq: 5,
      closed: { observedThroughSeq: 5, drainedAt: '2027-01-01T00:00:06.000Z' },
    });
    fixture.writeSupervisor(
      makeSupervisorState(fixture.runtimeRoot, active, {
        runners: [generatorRecord(r30, 30, 'retired', { outboxDrained: drainedClaim(5, 5) })],
      }),
    );
    const fresh = await runRole(fixture);
    assert.equal(entryOf(fresh, 'runner/30')?.action, 'removed');
    assert.equal(existsSync(path.join(fixture.home, 'runner', '30')), false);
  });
});

test('outboxDrained uses the last complete outbox line (ignores trailing partial line)', async () => {
  await withFixture(async (fixture) => {
    const active = setupActive(fixture);
    const r30 = runnerRelease(fixture);
    fixture.makeGeneration(30, {
      outbox: `${outboxLine(30, 1)}${outboxLine(30, 2)}${outboxLine(30, 3)}{"v":1,"seq":4,"partial":`,
    });
    writeOutboxMeta(fixture, 30, 3);
    writeAck(fixture, 30, {
      appliedSeq: 3,
      appliedCriticalSeq: 3,
      closed: { observedThroughSeq: 3, drainedAt: '2027-01-01T00:00:05.000Z' },
    });
    fixture.writeSupervisor(
      makeSupervisorState(fixture.runtimeRoot, active, {
        runners: [generatorRecord(r30, 30, 'dead', { outboxDrained: drainedClaim(3, 3) })],
      }),
    );
    const summary = await runRole(fixture);
    assert.equal(entryOf(summary, 'runner/30')?.action, 'removed');
  });
});

test('outboxDrained rejects missing/insufficient ack, critical shortfall, unreadable meta and empty-outbox stale claims', async () => {
  await withFixture(async (fixture) => {
    const active = setupActive(fixture);
    const runners: Array<Record<string, unknown>> = [];
    const add = (gen: number, state: 'retired' | 'dead', outboxDrained: Record<string, unknown>): FixtureRelease => {
      const release = runnerRelease(fixture);
      runners.push(generatorRecord(release, gen, state, { outboxDrained }));
      return release;
    };

    // 50: outbox pending, ack closed ok but appliedCriticalSeq short.
    add(50, 'retired', drainedClaim(1, 1));
    fixture.makeGeneration(50, { outbox: outboxLine(50, 1, true) });
    writeOutboxMeta(fixture, 50, 1);
    // 51: no ack entry at all -> ack_closed_missing.
    add(51, 'retired', drainedClaim(1, 1));
    fixture.makeGeneration(51, { outbox: outboxLine(51, 1, true) });
    writeOutboxMeta(fixture, 51, 1);
    // 52: corrupt meta + non-empty outbox -> meta_unreadable.
    add(52, 'dead', drainedClaim(1, 1));
    fixture.makeGeneration(52, { outbox: outboxLine(52, 1, true) });
    writeFileSync(path.join(fixture.home, 'runner', '52', 'outbox.meta.json'), '{broken');
    // 53: compacted empty outbox, meta ahead of ack closed -> ack_observed_short.
    add(53, 'dead', drainedClaim(5, 5));
    fixture.makeGeneration(53, { outbox: '' });
    writeOutboxMeta(fixture, 53, 5);
    // 54: compacted empty outbox with valid meta/ack/claim -> cleared.
    add(54, 'retired', drainedClaim(5, 5));
    fixture.makeGeneration(54, { outbox: '' });
    writeOutboxMeta(fixture, 54, 5);
    // 55: compacted empty outbox + drained claim with no ack closed must not clear.
    add(55, 'retired', drainedClaim(5, 5));
    fixture.makeGeneration(55, { outbox: '' });
    writeOutboxMeta(fixture, 55, 5);
    // 56: malformed outboxDrained claim is ignored; non-empty outbox stays pending without a reject log.
    add(56, 'retired', { observedThroughSeq: -1 });
    fixture.makeGeneration(56, { outbox: outboxLine(56, 1, true) });
    writeOutboxMeta(fixture, 56, 1);
    // 57: claim.observedThroughSeq ahead of ack closed while tail is covered -> ack_observed_short.
    add(57, 'retired', drainedClaim(2, 1));
    fixture.makeGeneration(57, { outbox: outboxLine(57, 1, true) });
    writeOutboxMeta(fixture, 57, 1);

    const closed = (seq: number) => ({ observedThroughSeq: seq, drainedAt: '2027-01-01T00:00:05.000Z' });
    writeAckEntries(fixture, {
      50: { appliedSeq: 1, appliedCriticalSeq: 0, closed: closed(1) },
      52: { appliedSeq: 1, appliedCriticalSeq: 1, closed: closed(1) },
      53: { appliedSeq: 5, appliedCriticalSeq: 5, closed: closed(4) },
      54: { appliedSeq: 5, appliedCriticalSeq: 5, closed: closed(5) },
      55: { appliedSeq: 5, appliedCriticalSeq: 5 },
      56: { appliedSeq: 1, appliedCriticalSeq: 1, closed: closed(1) },
      57: { appliedSeq: 1, appliedCriticalSeq: 1, closed: closed(1) },
    });
    fixture.writeSupervisor(makeSupervisorState(fixture.runtimeRoot, active, { runners }));
    const summary = await runRole(fixture);
    const expected: Record<number, string | null> = {
      50: 'ack_critical_short',
      51: 'ack_closed_missing',
      52: 'meta_unreadable',
      53: 'ack_observed_short',
      54: null,
      55: 'ack_closed_missing',
      56: null,
      57: 'ack_observed_short',
    };
    for (const [genText, reason] of Object.entries(expected)) {
      const gen = Number(genText);
      const entry = entryOf(summary, `runner/${gen}`);
      if (reason === null && gen === 54) {
        assert.equal(entry?.action, 'removed', `gen ${gen}: ${entry?.reasons.join(',')}`);
        assert.equal(existsSync(path.join(fixture.home, 'runner', String(gen))), false);
        continue;
      }
      assert.equal(entry?.action, 'protected', `gen ${gen}: ${entry?.reasons.join(',')}`);
      assert.ok(entry?.reasons.includes('runner_outbox_pending'));
      if (reason) {
        const rejected = fixture.logs.find(
          (event) => event.msg === 'runtime_gc_outbox_drained_rejected' && event.data?.generation === gen,
        );
        assert.equal(rejected?.data?.reason, reason, `gen ${gen}`);
      } else {
        assert.equal(
          fixture.logs.some(
            (event) => event.msg === 'runtime_gc_outbox_drained_rejected' && event.data?.generation === gen,
          ),
          false,
        );
      }
    }
  });
});

test('outboxDrained with unreadable ack file rejects without clearing the generation', async () => {
  await withFixture(async (fixture) => {
    const active = setupActive(fixture);
    const release = runnerRelease(fixture);
    fixture.makeGeneration(70, { outbox: outboxLine(70, 1, true) });
    writeOutboxMeta(fixture, 70, 1);
    writeFileSync(path.join(fixture.home, 'runner-outbox-ack.json'), '{not-json');
    fixture.writeSupervisor(
      makeSupervisorState(fixture.runtimeRoot, active, {
        runners: [generatorRecord(release, 70, 'retired', { outboxDrained: drainedClaim(1, 1) })],
      }),
    );
    const summary = await runRole(fixture);
    const entry = entryOf(summary, 'runner/70');
    assert.equal(entry?.action, 'protected');
    assert.ok(entry?.reasons.includes('runner_outbox_pending'));
    const rejected = fixture.logs.find((event) => event.msg === 'runtime_gc_outbox_drained_rejected');
    assert.equal(rejected?.data?.reason, 'ack_unreadable');
  });
});

test('GC ignores unresponsiveFrom metadata on unresponsive runner records', async () => {
  await withFixture(async (fixture) => {
    const active = setupActive(fixture);
    const release = runnerRelease(fixture);
    fixture.makeGeneration(32);
    fixture.writeSupervisor(
      makeSupervisorState(fixture.runtimeRoot, active, {
        runners: [{ ...generatorRecord(release, 32, 'unresponsive'), unresponsiveFrom: 'draining' }],
      }),
    );
    const summary = await runRole(fixture);
    assert.equal(summary.skipped, null);
    const entry = entryOf(summary, 'runner/32');
    assert.equal(entry?.action, 'protected');
    assert.ok(entry?.reasons.includes('runner_unresponsive'));
    assert.equal(existsSync(path.join(fixture.home, 'runner', '32')), true);
  });
});

test('real P2c runner product shape is valid and reclaimable without invalid/unverified', async () => {
  await withFixture(async (fixture) => {
    const active = setupActive(fixture);
    const release = runnerRelease(fixture);
    fixture.makeGeneration(60, {
      outbox: `${outboxLine(60, 1, true)}${outboxLine(60, 2, false)}`,
      interrupted: [
        {
          eventId: 'intr-0000000000000001',
          runId: 'run-1',
          sessionId: 'session-1',
          generation: 60,
          reason: 'runner_dead',
          detectedAt: '2027-01-01T00:00:03.000Z',
          terminalSeq: 2,
          ackedAt: '2027-01-01T00:00:04.000Z',
          ackedBy: 'apiboot0001',
        },
      ],
    });
    writeOutboxMeta(fixture, 60, 2);
    writeAck(fixture, 60, {
      appliedSeq: 2,
      appliedCriticalSeq: 1,
      closed: { observedThroughSeq: 2, drainedAt: '2027-01-01T00:00:05.000Z' },
    });
    fixture.writeSupervisor(
      makeSupervisorState(fixture.runtimeRoot, active, {
        outboxPendingReplay: [],
        activeExports: [],
        activeExportsVersion: 4,
        activeExportsUnknown: false,
        runners: [
          generatorRecord(release, 60, 'dead', {
            lastEventSeq: 2,
            lastHeartbeatAt: '2027-01-01T00:00:02.000Z',
            deadAt: '2027-01-01T00:00:03.000Z',
            deathReason: 'heartbeat_timeout',
            outboxDrained: drainedClaim(2, 1),
          }),
        ],
      }),
    );
    const summary = await runRole(fixture);
    assert.equal(summary.skipped, null);
    assert.deepEqual(summary.skippedReasons, []);
    assert.equal(entryOf(summary, 'runner/60')?.action, 'removed');
    assert.equal(existsSync(path.join(fixture.home, 'runner', '60')), false);
  });
});
