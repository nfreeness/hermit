import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * Connection lifecycle logging: identity bindings, throttling per
 * `(source, kind)` window, and the frozen flutter summary.
 */
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-connection-log-'));
process.env.HERMIT_STATE_DIR = stateDir;

const { Logger } = await import('./logger.js');
const { ConnectionEventThrottle, recordConnectionEvent } = await import('./connection-log.js');
const { openConnection } = await import('../state/connections.js');
const { LEGACY_DEVICE_ID } = await import('../state/devices.js');

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

type Line = {
  msg: string;
  level: string;
  bindings: Record<string, unknown>;
  data?: Record<string, unknown>;
};

function readLines(file: string): Line[] {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Line);
}

function chatRecord(input: {
  deviceId?: string | null;
  clientId?: string;
  address?: string | null;
}): ReturnType<typeof openConnection> {
  return openConnection({
    kind: 'chat',
    deviceId: input.deviceId ?? null,
    client: input.clientId
      ? { clientId: input.clientId, app: 'web' }
      : input.clientId === undefined
        ? null
        : { clientId: input.clientId, app: 'web' },
    address: input.address ?? '127.0.0.1',
    local: true,
    userAgent: 'test-agent',
  });
}

test('identity bindings come from the connection record', async () => {
  const file = path.join(stateDir, 'identity.jsonl');
  const log = new Logger({ file, level: 'debug', console: false, scope: 'ws' });
  const throttle = new ConnectionEventThrottle({ now: () => 1_000 });
  const record = openConnection({
    kind: 'chat',
    deviceId: 'dev-identity',
    client: { clientId: 'tab-1', app: 'desktop', appVersion: '1.2.3' },
    address: '127.0.0.1',
    local: true,
    userAgent: 'agent',
  });
  recordConnectionEvent(log, throttle, record, 'connected');
  recordConnectionEvent(log, throttle, record, 'closed', {
    reason: 'client',
    durationMs: 42,
    idleMs: 90_000,
    limitMs: 70_000,
  });
  await log.flush();

  const lines = readLines(file);
  assert.deepEqual(
    lines.map((line) => line.msg),
    ['ws_connected', 'ws_closed'],
  );
  for (const line of lines) {
    assert.equal(line.bindings.connectionId, record.id);
    assert.equal(line.bindings.sourceKind, 'chat');
    assert.equal(line.bindings.deviceId, 'dev-identity');
    assert.equal(line.bindings.clientId, 'tab-1');
    assert.equal(line.bindings.app, 'desktop');
    assert.equal(line.bindings.appVersion, '1.2.3');
    assert.equal(line.bindings.module, 'ws');
  }
  assert.deepEqual(lines[0]?.data, { kind: 'chat', local: true, address: '127.0.0.1', userAgent: 'agent' });
  assert.equal(lines[1]?.data?.reason, 'client');
  assert.equal(lines[1]?.data?.durationMs, 42);
  assert.equal(lines[1]?.data?.idleMs, 90_000);
  assert.equal(lines[1]?.data?.limitMs, 70_000);
});

test('reconnect flutter keeps one connected, one closed and one frozen flutter line', async () => {
  const file = path.join(stateDir, 'flutter.jsonl');
  const log = new Logger({ file, level: 'debug', console: false, scope: 'ws' });
  let now = 10_000;
  const throttle = new ConnectionEventThrottle({ windowMs: 60_000, now: () => now });
  const records: ReturnType<typeof openConnection>[] = [];
  for (let index = 0; index < 100; index += 1) {
    const record = openConnection({
      kind: 'chat',
      deviceId: 'dev-flap',
      client: { clientId: 'tab-flap', app: 'web' },
      address: '127.0.0.1',
      local: true,
      userAgent: 'agent',
    });
    records.push(record);
    recordConnectionEvent(log, throttle, record, 'connected');
    now += 5;
    recordConnectionEvent(log, throttle, record, 'closed', { reason: 'client', durationMs: 5 });
    now += 5;
  }
  await log.flush();

  const lines = readLines(file);
  assert.equal(lines.length, 3, 'window lines: connected + closed + one flutter');
  assert.deepEqual(
    lines.map((line) => line.msg),
    ['ws_connected', 'ws_closed', 'ws_connection_flutter'],
  );
  const flutter = lines[2]!;
  assert.equal(flutter.level, 'warn');
  assert.deepEqual(flutter.data?.suppressed, { connected: 2, closed: 1 });
  assert.equal(flutter.data?.totalSuppressed, 3);
  assert.equal(flutter.data?.lastEvent, 'connected');
  assert.equal(flutter.data?.windowMs, 60_000);
  assert.equal(flutter.data?.lastConnectionId, records[2]?.id);
  assert.equal(flutter.data?.lastClientId, 'tab-flap');
  assert.equal(flutter.data?.kind, 'chat');
  // Attached to the connection that tripped the threshold.
  assert.equal(flutter.bindings.connectionId, records[2]?.id);

  // Past the threshold the summary stays frozen; a new window counts again.
  const before = lines.length;
  for (let index = 0; index < 5; index += 1) {
    const record = chatRecord({ deviceId: 'dev-flap', clientId: 'tab-flap' });
    recordConnectionEvent(log, throttle, record, 'connected');
    recordConnectionEvent(log, throttle, record, 'closed', { reason: 'client' });
  }
  assert.equal(readLines(file).length, before, 'no more lifecycle lines in the same window');

  now += 60_000;
  const next = chatRecord({ deviceId: 'dev-flap', clientId: 'tab-flap' });
  recordConnectionEvent(log, throttle, next, 'connected');
  await log.flush();
  const after = readLines(file);
  assert.equal(after[after.length - 1]?.msg, 'ws_connected');
  assert.equal(after[after.length - 1]?.bindings.connectionId, next.id);
});

test('legacy windows keep separate buckets per clientId, and merge without one', async () => {
  const file = path.join(stateDir, 'legacy.jsonl');
  const log = new Logger({ file, level: 'debug', console: false, scope: 'ws' });
  const throttle = new ConnectionEventThrottle({ now: () => 2_000 });

  const a1 = chatRecord({ deviceId: LEGACY_DEVICE_ID, clientId: 'window-a' });
  const a2 = chatRecord({ deviceId: LEGACY_DEVICE_ID, clientId: 'window-a' });
  const b1 = chatRecord({ deviceId: LEGACY_DEVICE_ID, clientId: 'window-b' });
  recordConnectionEvent(log, throttle, a1, 'connected');
  recordConnectionEvent(log, throttle, a2, 'connected');
  recordConnectionEvent(log, throttle, b1, 'connected');

  const bare1 = chatRecord({ deviceId: LEGACY_DEVICE_ID });
  const bare2 = chatRecord({ deviceId: LEGACY_DEVICE_ID });
  recordConnectionEvent(log, throttle, bare1, 'connected');
  recordConnectionEvent(log, throttle, bare2, 'connected');
  await log.flush();

  const connected = readLines(file).filter((line) => line.msg === 'ws_connected');
  assert.deepEqual(
    connected.map((line) => line.bindings.connectionId),
    [a1.id, b1.id, bare1.id],
    'two legacy windows both log; same-window and bare-address duplicates are suppressed',
  );
  assert.equal(connected[0]?.bindings.clientId, 'window-a');
  assert.equal(connected[1]?.bindings.clientId, 'window-b');
  assert.equal(connected[2]?.bindings.clientId, undefined);
});
