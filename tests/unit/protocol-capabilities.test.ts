import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CAPABILITIES_HARD_MAX,
  CAPABILITIES_LEGACY_MAX,
  CAPABILITIES_MAX,
  CAPABILITY_TABLE,
  CAPABILITY_TABLE_V2_CAPABILITY,
  CLIENT_CAPABILITIES,
  PROTOCOL_EPOCH,
  PROTOCOL_EPOCH_CAPABILITY,
  RUN_CURSOR_V2_CAPABILITY,
  SERVER_CAPABILITIES,
  SESSION_BOUNDED_DETAIL_CAPABILITY,
  SESSION_STATE_WATCH_CAPABILITY,
  clientCapabilitiesAtEpoch,
  clientCapabilitiesForServer,
  initialClientCapabilities,
  normalizeClientCapabilitiesV2,
  protocolEpochOf,
  serverAdvertisedCapabilities,
  serverCapabilitiesAtEpoch,
} from '@hermit/protocol';
import { parseClientMessage } from '../../server/src/ws/parse-client-message.ts';

test('capability registry is the single source for baseline and epoch lists', () => {
  const names: readonly string[] = CAPABILITY_TABLE.map((entry) => entry.name);
  assert.equal(new Set(names).size, names.length, 'capability names are unique');
  for (const name of [
    'protocol_epoch',
    'capability_table_v2',
    'api_rollout',
    'terminal_relay_lease',
    'runner_generation',
    'run_cursor_v2',
  ]) {
    assert.ok(names.includes(name), `${name} is registered`);
  }
  assert.ok(
    CAPABILITY_TABLE.every((entry) => entry.directions.length > 0 && entry.sinceEpoch >= 1 && entry.description),
  );

  // Default-off baseline stays byte-identical to the 0.2.4 lists.
  assert.deepEqual([...CLIENT_CAPABILITIES], ['resync', 'frame_chunks', 'session_tail', 'view_subscription']);
  assert.deepEqual(
    [...SERVER_CAPABILITIES],
    ['resync', 'frame_chunks', 'session_tail', 'view_subscription', 'session_origin_run', 'server_stop'],
  );
  assert.deepEqual([...clientCapabilitiesAtEpoch(PROTOCOL_EPOCH)], [...CLIENT_CAPABILITIES, RUN_CURSOR_V2_CAPABILITY]);
  assert.deepEqual(
    [...serverCapabilitiesAtEpoch(PROTOCOL_EPOCH)],
    [...SERVER_CAPABILITIES, PROTOCOL_EPOCH_CAPABILITY, CAPABILITY_TABLE_V2_CAPABILITY, RUN_CURSOR_V2_CAPABILITY],
  );
  // Future epochs are registered but not advertised at epoch 2.
  const epoch3 = serverCapabilitiesAtEpoch(3);
  assert.ok(epoch3.includes('api_rollout'));
  assert.ok(epoch3.includes('terminal_relay_lease'));
  assert.ok(epoch3.includes('runner_generation'));
  assert.equal(serverCapabilitiesAtEpoch(PROTOCOL_EPOCH).includes('api_rollout'), false);
});

test('protocolEpoch: missing/invalid is 1, explicit values pass through', () => {
  assert.equal(protocolEpochOf(undefined), 1);
  assert.equal(protocolEpochOf(null), 1);
  assert.equal(protocolEpochOf(0), 1);
  assert.equal(protocolEpochOf(-1), 1);
  assert.equal(protocolEpochOf(1.5), 1);
  assert.equal(protocolEpochOf('2'), 1);
  assert.equal(protocolEpochOf({}), 1);
  assert.equal(protocolEpochOf(1), 1);
  assert.equal(protocolEpochOf(2), 2);
  assert.equal(protocolEpochOf(3), 3);
});

test('compatibility matrix: new client vs 0.2.4 server sends baseline only', () => {
  // 0.2.4 whitelist has exactly the baseline client capabilities and rejects unknown names / >16.
  const first = initialClientCapabilities();
  assert.ok(first.length <= CAPABILITIES_LEGACY_MAX);
  assert.ok(first.length <= 16);
  assert.deepEqual(first, [...CLIENT_CAPABILITIES]);
  assert.equal(first.includes(RUN_CURSOR_V2_CAPABILITY as never), false);
  const firstFrame = parseClientMessage(JSON.stringify({ type: 'client_state', visible: true, capabilities: first }));
  assert.ok(firstFrame, 'legacy parser accepts the first-frame baseline');

  // Old hello: baseline capabilities, no capability_table_v2, no protocolEpoch.
  const oldHello = { capabilities: [...SERVER_CAPABILITIES], protocolEpoch: undefined };
  assert.equal(protocolEpochOf(oldHello.protocolEpoch), 1);
  const afterOldHello = clientCapabilitiesForServer(oldHello.capabilities, oldHello.protocolEpoch);
  assert.deepEqual(afterOldHello, [...CLIENT_CAPABILITIES]);
  assert.equal(afterOldHello.includes(RUN_CURSOR_V2_CAPABILITY), false);

  // 0.2.4 parser rejects the extended capability, so sending it would lose client_state.
  assert.equal(
    parseClientMessage(
      JSON.stringify({ type: 'client_state', visible: true, capabilities: [...first, RUN_CURSOR_V2_CAPABILITY] }),
    ),
    null,
  );
});

test('compatibility matrix: old client vs new server stays on the old list', () => {
  const oldState = { type: 'client_state', visible: true, viewingOnly: true, capabilities: [...CLIENT_CAPABILITIES] };
  const parsed = parseClientMessage(JSON.stringify(oldState), { protocolV2: true });
  assert.deepEqual(parsed, oldState);

  // Old run_resync request without cursor/reset keeps working.
  const legacyResync = { type: 'run_resync', runId: 'r1', resyncId: 'rs1' };
  assert.deepEqual(parseClientMessage(JSON.stringify(legacyResync), { protocolV2: true }), legacyResync);

  // New server advertises a superset; old UI ignores names it does not know.
  const helloCaps = serverCapabilitiesAtEpoch(PROTOCOL_EPOCH);
  for (const baseline of SERVER_CAPABILITIES) assert.ok(helloCaps.includes(baseline));
  assert.equal(CLIENT_CAPABILITIES.includes('protocol_epoch' as never), false);
});

test('compatibility matrix: new client vs new server resends the extended table after capability_table_v2', () => {
  const helloCaps = serverCapabilitiesAtEpoch(PROTOCOL_EPOCH);
  assert.ok(helloCaps.includes(CAPABILITY_TABLE_V2_CAPABILITY));
  const extended = clientCapabilitiesForServer(helloCaps, PROTOCOL_EPOCH);
  assert.deepEqual(extended, [...CLIENT_CAPABILITIES, RUN_CURSOR_V2_CAPABILITY]);
  assert.ok(extended.length <= CAPABILITIES_MAX);
  assert.equal(new Set(extended).size, extended.length);

  const parsed = parseClientMessage(JSON.stringify({ type: 'client_state', visible: true, capabilities: extended }), {
    protocolV2: true,
  });
  assert.ok(parsed && parsed.type === 'client_state');
  if (parsed.type === 'client_state') {
    assert.deepEqual(parsed.capabilities, extended);
  }

  const request = {
    type: 'run_resync',
    runId: 'r1',
    resyncId: 'rs1',
    cursor: { runnerGeneration: 2, seq: 7 },
    reset: true,
  };
  assert.deepEqual(parseClientMessage(JSON.stringify(request), { protocolV2: true }), request);

  // The start frame type accepts both new optional fields; the old shape stays valid.
  const startNew = {
    type: 'run_resync_start' as const,
    resyncId: 'rs1',
    runId: 'r1',
    sessionId: 's1',
    seq: 7,
    runnerGeneration: 2,
    reset: true as const,
    totalBytes: 0,
    totalChunks: 0,
    sha256: 'a'.repeat(64),
    chunkBytes: 1,
  };
  assert.equal(startNew.runnerGeneration, 2);
  assert.equal(startNew.reset, true);
});

test('compatibility matrix: missing capability_table_v2 or missing epoch degrades to baseline', () => {
  const withoutTable = serverCapabilitiesAtEpoch(PROTOCOL_EPOCH).filter(
    (name) => name !== CAPABILITY_TABLE_V2_CAPABILITY,
  );
  assert.deepEqual(clientCapabilitiesForServer(withoutTable, PROTOCOL_EPOCH), [...CLIENT_CAPABILITIES]);

  // Even if a server claims capability_table_v2 but declares epoch 1, the lower epoch wins.
  const contradictory = [...SERVER_CAPABILITIES, CAPABILITY_TABLE_V2_CAPABILITY, RUN_CURSOR_V2_CAPABILITY];
  assert.deepEqual(clientCapabilitiesForServer(contradictory, 1), [...CLIENT_CAPABILITIES]);
  assert.deepEqual(clientCapabilitiesForServer(undefined, 2), []);
  assert.deepEqual(clientCapabilitiesForServer([], undefined), []);

  // A newer server epoch is capped by this client's supported epoch.
  const fromFuture = clientCapabilitiesForServer(serverCapabilitiesAtEpoch(3), 3);
  assert.deepEqual(fromFuture, [...CLIENT_CAPABILITIES, RUN_CURSOR_V2_CAPABILITY]);
});

test('normalizeClientCapabilitiesV2: 31/32 pass, 33..64 truncate, >64 or non-strings reject', () => {
  const known = [...clientCapabilitiesAtEpoch(PROTOCOL_EPOCH)];

  const withLength = (length: number) => {
    const out: string[] = [...known];
    for (let i = out.length; i < length; i += 1) out.push(`unknown_${i}`);
    return out;
  };

  for (const length of [31, 32]) {
    const result = normalizeClientCapabilitiesV2(withLength(length));
    assert.equal(result.ok, true);
    assert.equal(result.ok && result.issue, undefined);
    assert.deepEqual(result.ok && result.capabilities, known);
  }
  assert.equal(CAPABILITIES_MAX, 32);
  assert.equal(CAPABILITIES_HARD_MAX, 64);

  for (const length of [33, 64]) {
    const result = normalizeClientCapabilitiesV2(withLength(length));
    assert.equal(result.ok, true);
    assert.ok(result.ok && result.issue?.kind === 'truncated');
    if (result.ok && result.issue?.kind === 'truncated') {
      assert.equal(result.issue.received, length);
      assert.equal(result.issue.kept, known.length);
    }
    assert.deepEqual(result.ok && result.capabilities, known);
  }

  const tooLong = normalizeClientCapabilitiesV2(withLength(65));
  assert.equal(tooLong.ok, false);
  assert.deepEqual(tooLong.issue, { kind: 'rejected', reason: 'too_long', received: 65 });

  for (const value of [null, 'resync', {}, 7]) {
    const result = normalizeClientCapabilitiesV2(value);
    assert.equal(result.ok, false);
    assert.deepEqual(result.issue, { kind: 'rejected', reason: 'not_array' });
  }
  for (const value of [[1], ['resync', 2], [...known, null]]) {
    const result = normalizeClientCapabilitiesV2(value);
    assert.equal(result.ok, false);
    assert.deepEqual(result.issue, { kind: 'rejected', reason: 'non_string', received: value.length });
  }
});

test('normalizeClientCapabilitiesV2 filters unknown names and keeps registry order', () => {
  const result = normalizeClientCapabilitiesV2([
    'future_capability',
    RUN_CURSOR_V2_CAPABILITY,
    'resync',
    'future_capability',
    'frame_chunks',
  ]);
  assert.equal(result.ok, true);
  assert.deepEqual(result.ok && result.capabilities, ['resync', 'frame_chunks', RUN_CURSOR_V2_CAPABILITY]);
  assert.equal(result.ok && result.issue, undefined);

  const unknownOnly = normalizeClientCapabilitiesV2(['future_a', 'future_b']);
  assert.equal(unknownOnly.ok, true);
  assert.deepEqual(unknownOnly.ok && unknownOnly.capabilities, []);

  const unknownLong = normalizeClientCapabilitiesV2(Array.from({ length: 33 }, (_, i) => `future_${i}`));
  assert.equal(unknownLong.ok, true);
  assert.deepEqual(unknownLong.issue, { kind: 'truncated', received: 33, kept: 0 });
});

test('additive capabilities negotiate by advertised name without changing baseline tables', () => {
  const additive = [SESSION_BOUNDED_DETAIL_CAPABILITY, SESSION_STATE_WATCH_CAPABILITY];
  for (const name of additive) {
    assert.ok(CAPABILITY_TABLE.some((entry) => entry.name === name && 'additive' in entry && entry.additive === true));
    assert.equal(CLIENT_CAPABILITIES.includes(name as never), false);
    assert.equal(SERVER_CAPABILITIES.includes(name as never), false);
    assert.equal(clientCapabilitiesAtEpoch(PROTOCOL_EPOCH).includes(name as never), false);
    assert.equal(serverCapabilitiesAtEpoch(PROTOCOL_EPOCH).includes(name as never), false);
    assert.equal(initialClientCapabilities().includes(name as never), false);
  }

  const advertisedV1 = serverAdvertisedCapabilities(1);
  assert.deepEqual(advertisedV1, [...SERVER_CAPABILITIES, ...additive]);
  // Old 0.2.4 hello advertises the baseline only, so the new client stays on it.
  assert.deepEqual(clientCapabilitiesForServer([...SERVER_CAPABILITIES], undefined), [...CLIENT_CAPABILITIES]);
  // Current server default-off hello advertises baseline plus additive names.
  assert.deepEqual(clientCapabilitiesForServer(advertisedV1), [...CLIENT_CAPABILITIES, ...additive]);

  const advertisedV2 = serverAdvertisedCapabilities(PROTOCOL_EPOCH);
  assert.deepEqual(advertisedV2, [...serverCapabilitiesAtEpoch(PROTOCOL_EPOCH), ...additive]);
  assert.deepEqual(clientCapabilitiesForServer(advertisedV2, PROTOCOL_EPOCH), [
    ...CLIENT_CAPABILITIES,
    RUN_CURSOR_V2_CAPABILITY,
    ...additive,
  ]);

  // The legacy parser accepts additive names once advertised, but still rejects
  // epoch-2 extension names so a 0.2.4 peer never receives them in client_state.
  const negotiated = clientCapabilitiesForServer(advertisedV1);
  assert.ok(parseClientMessage(JSON.stringify({ type: 'client_state', visible: true, capabilities: negotiated })));
  assert.equal(
    parseClientMessage(
      JSON.stringify({ type: 'client_state', visible: true, capabilities: [...negotiated, RUN_CURSOR_V2_CAPABILITY] }),
    ),
    null,
  );

  const normalized = normalizeClientCapabilitiesV2([...additive, 'resync', RUN_CURSOR_V2_CAPABILITY]);
  assert.equal(normalized.ok, true);
  assert.deepEqual(normalized.ok && normalized.capabilities, ['resync', RUN_CURSOR_V2_CAPABILITY, ...additive]);
});
