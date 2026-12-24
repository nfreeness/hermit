import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { orderAfter } from '@hermit/protocol';
import { DetailClock } from './detail-clock.js';
import {
  DetailVersionRegistry,
  clearDigestCacheForTests,
  versionIdentityFor,
  type VersionInputs,
} from './detail-version.js';

function makeRegistry(now = 10_000): { registry: DetailVersionRegistry; clock: DetailClock; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-detail-version-'));
  const file = path.join(dir, 'clock.sqlite');
  const clock = new DetailClock({ file, now: () => now, logger: { warn() {} } });
  return { registry: new DetailVersionRegistry(clock), clock, file };
}

const base: VersionInputs = { fileIdentity: '1:2:100:10:20', parserVersion: 1 };

test('same current version reuses its content order; other versions allocate greater orders', () => {
  clearDigestCacheForTests();
  const { registry, clock } = makeRegistry();
  const m1 = registry.registerCurrent('s1', base);
  const m1Again = registry.registerCurrent('s1', base);
  assert.deepEqual(m1Again.contentOrder, m1.contentOrder);

  const m2 = registry.registerCurrent('s1', { ...base, subagentsDigest: 'sub-1' });
  assert.notEqual(m2.metaVersion, m1.metaVersion);
  assert.ok(orderAfter(m2.contentOrder, m1.contentOrder));

  // Rollback M2 -> M1 is a new registration and must not reuse the old order.
  const m1Rollback = registry.registerCurrent('s1', base);
  assert.equal(m1Rollback.metaVersion, m1.metaVersion);
  assert.ok(orderAfter(m1Rollback.contentOrder, m2.contentOrder));
  assert.equal(registry.currentFor('s1')?.metaVersion, m1.metaVersion);
  clock.close();
});

test('pending target registration does not rewrite the current version pointer', () => {
  const { registry, clock } = makeRegistry();
  const m1 = registry.registerCurrent('s1', base);
  const m2 = registry.registerCurrent('s1', { ...base, extraMetaDigest: 'task-a' });
  const target = registry.registerTarget('s1', base);
  assert.equal(target.metaVersion, m1.metaVersion);
  assert.ok(orderAfter(target.contentOrder, m2.contentOrder));
  assert.equal(registry.currentFor('s1')?.contentOrder.ms, m2.contentOrder.ms);
  assert.equal(registry.currentFor('s1')?.contentOrder.seq, m2.contentOrder.seq);
  clock.close();
});

test('state orders are strictly later than registered content orders', () => {
  const { registry, clock } = makeRegistry();
  const content = registry.registerCurrent('s1', base);
  const state = registry.nextStateOrder();
  assert.ok(orderAfter(state, content.contentOrder));
  clock.close();
});

test('restore only accepts the current clock epoch', () => {
  const { registry, clock } = makeRegistry();
  const record = registry.registerCurrent('s1', base);
  const other = makeRegistry(20_000);
  assert.equal(
    other.registry.restoreCurrent('s1', {
      metaVersion: 'm',
      contentOrder: record.contentOrder,
      backend: 'claude-code',
    }),
    false,
  );
  const same = makeRegistry();
  // A different clock file gets a different epoch, so a fresh epoch must reject.
  assert.equal(same.registry.restoreCurrent('s1', { metaVersion: 'm', contentOrder: record.contentOrder }), false);
  clock.close();
  other.clock.close();
  same.clock.close();
});

test('version identity separates file, parser and metadata inputs', () => {
  clearDigestCacheForTests();
  const a = versionIdentityFor(base);
  const b = versionIdentityFor({ ...base, fileIdentity: '1:2:101:10:20' });
  const c = versionIdentityFor({ ...base, turnDurationsDigest: 'duration-1' });
  assert.notEqual(a.contentVersion, b.contentVersion);
  assert.equal(a.metaVersion, versionIdentityFor({ ...base, turnDurationsDigest: '' }).metaVersion);
  assert.notEqual(a.metaVersion, c.metaVersion);
  assert.equal(a.metaVersion, versionIdentityFor(base).metaVersion);
});
