import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  STOP_MARKER_VERSION,
  parseServerStopMarker,
  readServerStopMarker,
  removeServerStopMarker,
  stopMarkerMatchesTarget,
  writeServerStopMarker,
  writeStopMarkerSafely,
  type ServerStopMarker,
} from './stop-marker.js';

const root = mkdtempSync(path.join(os.tmpdir(), 'hermit-stop-marker-'));

test.after(() => {
  rmSync(root, { recursive: true, force: true });
});

function marker(overrides: Partial<ServerStopMarker> = {}): ServerStopMarker {
  return {
    version: 1,
    pid: 4321,
    bootId: 'boot-1',
    processStart: 'Sun Dec 20 15:57:01 2026',
    startedAt: '2026-12-20T15:57:02.000Z',
    requestedAt: '2026-12-20T16:00:00.000Z',
    reason: 'api',
    ...overrides,
  };
}

test('marker round-trips atomically with 0600 permissions', () => {
  const file = path.join(root, 'server.stop.json');
  const value = marker();
  writeServerStopMarker(file, value);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(readServerStopMarker(file), value);
  assert.deepEqual(readServerStopMarker(path.join(root, 'missing.json')), null);
});

test('parse accepts legacy markers without bootId and rejects malformed content', () => {
  const legacy = marker();
  delete legacy.bootId;
  assert.deepEqual(parseServerStopMarker(legacy), legacy);
  assert.equal(parseServerStopMarker({ ...marker(), version: 2 }), null);
  assert.equal(parseServerStopMarker({ ...marker(), reason: 'stdio' }), null);
  assert.equal(parseServerStopMarker({ ...marker(), requestedAt: 'not-a-date' }), null);
  assert.equal(parseServerStopMarker({ ...marker(), pid: 0 }), null);
  assert.equal(parseServerStopMarker({ ...marker(), bootId: '' }), null);
  assert.equal(parseServerStopMarker(null), null);

  const file = path.join(root, 'broken.json');
  writeFileSync(file, '{not json');
  assert.equal(readServerStopMarker(file), null);
});

test('identity matching uses exact boot/start identity and tolerates legacy timestamps', () => {
  const value = marker();
  const target = { pid: 4321, bootId: 'boot-1', processStart: 'Sun Dec 20 15:57:01 2026' };
  assert.equal(stopMarkerMatchesTarget(value, target), true);
  assert.equal(stopMarkerMatchesTarget(value, { ...target, bootId: 'boot-2' }), false);
  assert.equal(stopMarkerMatchesTarget(value, { ...target, pid: 4322 }), false);
  assert.equal(stopMarkerMatchesTarget(value, { ...target, processStart: 'Fri Dec 19 00:00:00 2025' }), false);
  assert.equal(
    stopMarkerMatchesTarget(value, { pid: 4321, bootId: 'boot-1' }),
    true,
    'bootId alone decides when both carry it',
  );

  const legacy = marker({ processStart: undefined, bootId: undefined, startedAt: '2026-12-20T15:57:02.000Z' });
  assert.equal(stopMarkerMatchesTarget(legacy, { pid: 4321, startedAt: '2026-12-20T15:57:09.000Z' }), true);
  assert.equal(stopMarkerMatchesTarget(legacy, { pid: 4321, startedAt: '2026-12-20T15:57:30.000Z' }), false);
  assert.equal(stopMarkerMatchesTarget(legacy, { pid: 4321 }), false, 'no comparable identity never matches');
});

test('write failure warns with the errno code only and never blocks the stop', () => {
  const blocker = path.join(root, 'not-a-dir');
  writeFileSync(blocker, 'secret-message-should-not-leak');
  const file = path.join(blocker, 'server.stop.json');
  const events: Array<{ level: string; message: string; data?: Record<string, unknown> }> = [];
  const ok = writeStopMarkerSafely(file, marker(), {
    logAlways(level, message, data) {
      events.push({ level, message, ...(data ? { data } : {}) });
    },
  });
  assert.equal(ok, false);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.level, 'warn');
  assert.equal(events[0]?.message, 'server_stop_marker_failed');
  const reason = events[0]?.data?.reason;
  assert.equal(typeof reason, 'string');
  assert.match(reason as string, /^E[A-Z]+$/, 'only the errno code is logged');
  assert.equal(JSON.stringify(events).includes('secret-message'), false);
});

test('remove clears only a matching marker', () => {
  const file = path.join(root, 'remove.json');
  writeServerStopMarker(file, marker());
  assert.equal(
    removeServerStopMarker(file, (current) => current.pid === 9999),
    false,
  );
  assert.equal(existsSync(file), true);
  assert.equal(
    removeServerStopMarker(file, (current) => current.pid === 4321),
    true,
  );
  assert.equal(existsSync(file), false);
  assert.equal(removeServerStopMarker(file), true, 'missing marker is already clear');

  writeServerStopMarker(file, marker({ reason: 'SIGTERM' }));
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), marker({ reason: 'SIGTERM' }));
  assert.equal(STOP_MARKER_VERSION, 1);
});

test('switch is a valid stop reason and round-trips in the marker', () => {
  const file = path.join(root, 'switch.json');
  const value = marker({ reason: 'switch' });
  writeServerStopMarker(file, value);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(readServerStopMarker(file), value);
  assert.equal(parseServerStopMarker({ ...marker(), reason: 'switch' })?.reason, 'switch');
});
