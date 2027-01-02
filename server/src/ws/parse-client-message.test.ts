import assert from 'node:assert/strict';
import test from 'node:test';
import type { ClientCapabilitiesIssue, ClientMsg, TermClientMsg } from '@hermit/protocol';
import { CAPABILITIES_MAX, CLIENT_CAPABILITIES, clientCapabilitiesAtEpoch } from '@hermit/protocol';
import {
  CLIENT_TEXT_MAX,
  WS_MAX_PAYLOAD_BYTES,
  parseClientMessage,
  parseTermClientMessage,
} from './parse-client-message.js';

const run: ClientMsg = {
  type: 'run',
  runId: 'run-1',
  sessionId: null,
  cwd: '/tmp/project',
  text: 'hello',
  permissionMode: 'default',
  images: ['/api/attachments/abc'],
  effort: 'high',
};

const permissionAnswer: ClientMsg = {
  type: 'permission_answer',
  requestId: 'req-1',
  allow: true,
  remember: false,
};

test('accepts a well-formed run message unchanged', () => {
  const parsed = parseClientMessage(JSON.stringify(run));
  assert.deepEqual(parsed, run);
});

test('accepts optional and nullable fields', () => {
  const message: ClientMsg = { type: 'set_effort', runId: 'run-1', effort: null };
  assert.deepEqual(parseClientMessage(JSON.stringify(message)), message);
  assert.deepEqual(parseClientMessage(JSON.stringify(permissionAnswer)), permissionAnswer);
});

test('fast mode and Ultracode accept booleans, null clears, and other values are rejected', () => {
  for (const fastMode of [true, false, null]) {
    const setFast: ClientMsg = { type: 'set_fast_mode', runId: 'run-1', fastMode };
    assert.deepEqual(parseClientMessage(JSON.stringify(setFast)), setFast);
  }
  for (const ultracode of [true, false, null]) {
    const setUltra: ClientMsg = { type: 'set_ultracode', runId: 'run-1', ultracode };
    assert.deepEqual(parseClientMessage(JSON.stringify(setUltra)), setUltra);
  }
  for (const bad of ['true', 1, {}, undefined]) {
    assert.equal(parseClientMessage(JSON.stringify({ type: 'set_fast_mode', runId: 'run-1', fastMode: bad })), null);
    assert.equal(parseClientMessage(JSON.stringify({ type: 'set_ultracode', runId: 'run-1', ultracode: bad })), null);
  }
  for (const bad of ['true', 1, {}]) {
    assert.equal(parseClientMessage(JSON.stringify({ ...run, fastMode: bad })), null);
    assert.equal(parseClientMessage(JSON.stringify({ ...run, ultracode: bad })), null);
  }
});

test('a model-declared effort name is accepted on every effort field', () => {
  const customRun: ClientMsg = { ...run, effort: 'minimal' };
  assert.deepEqual(parseClientMessage(JSON.stringify(customRun)), customRun);
  const setEffort: ClientMsg = { type: 'set_effort', runId: 'run-1', effort: 'custom-high' };
  assert.deepEqual(parseClientMessage(JSON.stringify(setEffort)), setEffort);
  const interject: ClientMsg = {
    type: 'interject',
    clientId: 'c1',
    sessionId: null,
    cwd: '/tmp/project',
    text: 'hi',
    permissionMode: 'default',
    effort: 'auto',
    mode: 'queue',
  };
  assert.deepEqual(parseClientMessage(JSON.stringify(interject)), interject);
});

test('rejects empty, over-long and non-string efforts', () => {
  for (const effort of ['', 'x'.repeat(65), 42, true]) {
    assert.equal(parseClientMessage(JSON.stringify({ ...run, effort })), null);
    assert.equal(parseClientMessage(JSON.stringify({ type: 'set_effort', runId: 'run-1', effort })), null);
  }
});

test('rejects unknown message types', () => {
  assert.equal(parseClientMessage(JSON.stringify({ type: 'exec_shell', command: 'rm -rf /' })), null);
  // The new dynamic state frame is server -> client only; there is no client
  // request counterpart and old servers must never see one on the wire.
  assert.equal(
    parseClientMessage(
      JSON.stringify({
        type: 'session_tail_state',
        sessionId: 's1',
        epoch: 'E1',
        metaVersion: 'm1',
        contentOrder: { epoch: 'E1', ms: 1, seq: 1 },
        stateOrder: { epoch: 'E1', ms: 2, seq: 1 },
        summary: { id: 's1' },
        tasksComplete: true,
      }),
    ),
    null,
  );
});

test('rejects a missing required field', () => {
  assert.equal(parseClientMessage(JSON.stringify({ ...run, text: undefined })), null);
  assert.equal(parseClientMessage(JSON.stringify({ ...run, permissionMode: undefined })), null);
});

test('rejects a wrong field type', () => {
  assert.equal(parseClientMessage(JSON.stringify({ ...run, text: 42 })), null);
  assert.equal(parseClientMessage(JSON.stringify({ ...run, permissionMode: 'yolo' })), null);
  assert.equal(parseClientMessage(JSON.stringify({ ...permissionAnswer, allow: 'yes' })), null);
  assert.equal(parseClientMessage(JSON.stringify({ ...run, images: [1, 2] })), null);
});

test('rejects over-long ids and non-JSON input', () => {
  assert.equal(parseClientMessage(JSON.stringify({ ...run, runId: 'x'.repeat(513) })), null);
  assert.equal(parseClientMessage('{'), null);
  assert.equal(parseClientMessage('null'), null);
  assert.equal(parseClientMessage('[]'), null);
});

test('accepts empty payload text and paths, but not empty required ids', () => {
  // Images-only send: the client sends `text: ''`, and the handler (not the
  // wire schema) decides that an attachment makes it a valid message.
  const imageOnly: ClientMsg = { ...run, text: '', images: ['/api/attachments/abc'] };
  assert.deepEqual(parseClientMessage(JSON.stringify(imageOnly)), imageOnly);
  // An empty cwd means the home directory on the terminal path.
  const terminal: TermClientMsg = {
    type: 'terminal_create',
    terminalId: 't',
    cwd: '',
    cols: 80,
    rows: 24,
    title: '',
  };
  assert.deepEqual(parseTermClientMessage(JSON.stringify(terminal)), terminal);
  const approval: ClientMsg = { type: 'approval_answer', approvalId: 'a-1', approved: false, message: '' };
  assert.deepEqual(parseClientMessage(JSON.stringify(approval)), approval);
  assert.equal(parseClientMessage(JSON.stringify({ ...run, runId: '' })), null);
});

test('accepts question text of any length as an answer key', () => {
  const question = 'q'.repeat(600);
  const answer: ClientMsg = { type: 'question_answer', requestId: 'req-1', answers: { [question]: 'yes' } };
  assert.deepEqual(parseClientMessage(JSON.stringify(answer)), answer);
});

test('ignores unrelated extra fields', () => {
  const parsed = parseClientMessage(JSON.stringify({ ...permissionAnswer, futureField: { anything: true } }));
  assert.deepEqual(parsed, { ...permissionAnswer, futureField: { anything: true } });
});

test('accepts run_resync and run_resync_cancel with bounded ids', () => {
  const request: ClientMsg = { type: 'run_resync', runId: 'run-1', resyncId: 'rs-1' };
  assert.deepEqual(parseClientMessage(JSON.stringify(request)), request);
  const generated: ClientMsg = { type: 'run_resync', runId: 'run-1' };
  assert.deepEqual(parseClientMessage(JSON.stringify(generated)), generated);
  const cancel: ClientMsg = { type: 'run_resync_cancel', resyncId: 'rs-1' };
  assert.deepEqual(parseClientMessage(JSON.stringify(cancel)), cancel);
});

test('rejects malformed, empty and over-long resync messages', () => {
  assert.equal(parseClientMessage(JSON.stringify({ type: 'run_resync' })), null);
  assert.equal(parseClientMessage(JSON.stringify({ type: 'run_resync', runId: '' })), null);
  assert.equal(parseClientMessage(JSON.stringify({ type: 'run_resync', runId: 42 })), null);
  assert.equal(parseClientMessage(JSON.stringify({ type: 'run_resync', runId: 'r'.repeat(513) })), null);
  assert.equal(parseClientMessage(JSON.stringify({ type: 'run_resync', runId: 'run-1', resyncId: '' })), null);
  assert.equal(parseClientMessage(JSON.stringify({ type: 'run_resync', runId: 'run-1', resyncId: 7 })), null);
  assert.equal(
    parseClientMessage(JSON.stringify({ type: 'run_resync', runId: 'run-1', resyncId: 'x'.repeat(513) })),
    null,
  );
  assert.equal(parseClientMessage(JSON.stringify({ type: 'run_resync_cancel' })), null);
  assert.equal(parseClientMessage(JSON.stringify({ type: 'run_resync_cancel', resyncId: '' })), null);
  assert.equal(parseClientMessage(JSON.stringify({ type: 'run_resync_cancel', resyncId: ['rs'] })), null);
  assert.equal(parseClientMessage(JSON.stringify({ type: 'run_resync_cancel', resyncId: 'x'.repeat(513) })), null);
});

test('client_state validates capabilities against the whitelist and length cap', () => {
  const state: ClientMsg = {
    type: 'client_state',
    visible: true,
    sessionId: 's1',
    viewingOnly: true,
    capabilities: ['resync'],
  };
  assert.deepEqual(parseClientMessage(JSON.stringify(state)), state);
  // Additive capabilities advertised by a current server are accepted on the
  // legacy path after hello; epoch-2 extension names stay rejected.
  const additive: ClientMsg = {
    type: 'client_state',
    visible: true,
    viewingOnly: true,
    capabilities: ['resync', 'session_bounded_detail', 'session_state_watch'],
  };
  assert.deepEqual(parseClientMessage(JSON.stringify(additive)), additive);
  const fragmented: ClientMsg = {
    type: 'client_state',
    visible: true,
    sessionId: 's1',
    focused: false,
    viewingOnly: true,
    capabilities: ['resync', 'frame_chunks', 'view_subscription'],
  };
  assert.deepEqual(parseClientMessage(JSON.stringify(fragmented)), fragmented);
  assert.equal(parseClientMessage(JSON.stringify({ type: 'client_state', visible: true, focused: 'no' })), null);
  const legacy: ClientMsg = { type: 'client_state', visible: false };
  assert.deepEqual(parseClientMessage(JSON.stringify(legacy)), legacy);
  for (const capabilities of [
    ['unknown'],
    ['resync', 'unknown'],
    [1],
    'resync',
    null,
    Array.from({ length: 17 }, () => 'resync'),
  ]) {
    assert.equal(
      parseClientMessage(JSON.stringify({ type: 'client_state', visible: true, capabilities })),
      null,
      `capabilities ${JSON.stringify(capabilities)} must be rejected`,
    );
  }
});

test('the ws payload limit covers worst-case escaped maximum text and the shared free-text budget is enforced', () => {
  // JSON escaping is up to 6 ASCII bytes per UTF-16 code unit (control chars
  // or lone surrogates); the frame cap must cover that plus bounded metadata.
  assert.ok(WS_MAX_PAYLOAD_BYTES >= CLIENT_TEXT_MAX * 6 + 64 * 1024);
  const maxText = 'a'.repeat(CLIENT_TEXT_MAX);
  const maxRun: ClientMsg = { ...run, text: maxText };
  assert.ok(JSON.stringify(maxRun).length < WS_MAX_PAYLOAD_BYTES);
  assert.ok(parseClientMessage(JSON.stringify(maxRun)));

  // Multiple free-text fields share one message-wide budget.
  const part = 'x'.repeat(Math.ceil(CLIENT_TEXT_MAX * 0.6));
  const overBudget: ClientMsg = { type: 'question_answer', requestId: 'req-1', answers: { q1: part, q2: part } };
  assert.equal(parseClientMessage(JSON.stringify(overBudget)), null);
  const withinBudget: ClientMsg = {
    type: 'question_answer',
    requestId: 'req-1',
    answers: { q1: 'y'.repeat(CLIENT_TEXT_MAX) },
  };
  assert.ok(parseClientMessage(JSON.stringify(withinBudget)));

  const maxTerminal: TermClientMsg = { type: 'terminal_input', terminalId: 'term-1', data: maxText };
  const rawTerminal = JSON.stringify(maxTerminal);
  assert.equal(rawTerminal.length, JSON.stringify({ ...maxTerminal, data: '' }).length + CLIENT_TEXT_MAX);
  assert.ok(parseTermClientMessage(rawTerminal));
});

test('small fields keep independent caps and do not consume the free-text budget', () => {
  const maxRunWithMetadata: ClientMsg = {
    ...run,
    text: 't'.repeat(CLIENT_TEXT_MAX),
    cwd: 'c'.repeat(4096),
    runId: 'r'.repeat(512),
    uuid: 'u'.repeat(512),
    model: 'm'.repeat(512),
    images: Array.from({ length: 64 }, (_, index) => `/${'i'.repeat(1022)}${String(index % 10)}`),
  };
  const raw = JSON.stringify(maxRunWithMetadata);
  assert.ok(raw.length <= WS_MAX_PAYLOAD_BYTES);
  assert.deepEqual(parseClientMessage(raw), maxRunWithMetadata);
  // Per-field caps still apply independently.
  assert.equal(parseClientMessage(JSON.stringify({ ...run, cwd: 'c'.repeat(4097) })), null);
  assert.equal(
    parseClientMessage(JSON.stringify({ ...run, images: Array.from({ length: 65 }, () => '/api/a') })),
    null,
  );
});

test('worst-case escaped maximum free-text frame stays within the ws payload limit', () => {
  // Every code unit escaped to 6 ASCII bytes: control char + lone surrogate
  // fill the entire shared free-text budget.
  const escaped = '\\u0000\\ud800'.repeat(CLIENT_TEXT_MAX / 2);
  const raw = `{"type":"terminal_input","terminalId":"term-1","data":"${escaped}"}`;
  assert.ok(raw.length <= WS_MAX_PAYLOAD_BYTES, `${raw.length} > ${WS_MAX_PAYLOAD_BYTES}`);
  const parsed = parseTermClientMessage(raw) as TermClientMsg | null;
  assert.ok(parsed);
  assert.equal(parsed.type, 'terminal_input');
  assert.equal((parsed as { data: string }).data.length, CLIENT_TEXT_MAX);
});

test('terminal messages use their own schema', () => {
  const create: TermClientMsg = {
    type: 'terminal_create',
    terminalId: 'term-1',
    cwd: '/tmp/project',
    cols: 80,
    rows: 24,
  };
  assert.deepEqual(parseTermClientMessage(JSON.stringify(create)), create);
  assert.deepEqual(parseTermClientMessage(JSON.stringify({ type: 'terminal_list' })), { type: 'terminal_list' });
  assert.equal(parseTermClientMessage(JSON.stringify({ type: 'terminal_create', terminalId: 't' })), null);
  assert.equal(
    parseTermClientMessage(JSON.stringify({ type: 'terminal_resize', terminalId: 't', cols: '80', rows: 24 })),
    null,
  );
  // A chat message is not a terminal message, even though both are JSON objects.
  assert.equal(parseTermClientMessage(JSON.stringify(run)), null);
  assert.equal(parseClientMessage(JSON.stringify(create)), null);
});

test('protocol v2 client_state filters unknown capabilities and applies 31/32/33/65 boundaries', () => {
  const known = [...clientCapabilitiesAtEpoch(2)];
  assert.equal(CAPABILITIES_MAX, 32);
  const padTo = (length: number): string[] => {
    const out: string[] = [...known];
    while (out.length < length) out.push(`future_${out.length}`);
    return out;
  };
  const parseV2 = (capabilities: unknown) => {
    const issues: ClientCapabilitiesIssue[] = [];
    const parsed = parseClientMessage(JSON.stringify({ type: 'client_state', visible: true, capabilities }), {
      protocolV2: true,
      onCapabilityIssue: (issue) => issues.push(issue),
    });
    return { parsed, issues };
  };

  for (const length of [31, 32]) {
    const { parsed, issues } = parseV2(padTo(length));
    assert.ok(parsed && parsed.type === 'client_state');
    if (parsed && parsed.type === 'client_state') assert.deepEqual(parsed.capabilities, known);
    assert.deepEqual(issues, []);
  }
  for (const length of [33, 64]) {
    const { parsed, issues } = parseV2(padTo(length));
    assert.ok(parsed && parsed.type === 'client_state');
    if (parsed && parsed.type === 'client_state') assert.deepEqual(parsed.capabilities, known);
    assert.deepEqual(issues, [{ kind: 'truncated', received: length, kept: known.length }]);
  }
  const tooLong = parseV2(padTo(65));
  assert.equal(tooLong.parsed, null);
  assert.deepEqual(tooLong.issues, [{ kind: 'rejected', reason: 'too_long', received: 65 }]);

  for (const [capabilities, reason] of [
    [[...known, 7], 'non_string'],
    [['resync', null], 'non_string'],
    [null, 'not_array'],
    ['resync', 'not_array'],
    [{}, 'not_array'],
  ] as const) {
    const { parsed, issues } = parseV2(capabilities);
    assert.equal(parsed, null, JSON.stringify(capabilities));
    assert.equal(issues.length, 1);
    assert.equal(issues[0]!.kind, 'rejected');
    if (issues[0]!.kind === 'rejected') assert.equal(issues[0]!.reason, reason);
  }

  // Unknown names are ignored without error and known names keep registry order.
  const reversed = [...known].reverse();
  const filtered = parseV2(['future_capability', ...reversed, 'another_future']);
  assert.ok(filtered.parsed && filtered.parsed.type === 'client_state');
  if (filtered.parsed && filtered.parsed.type === 'client_state') assert.deepEqual(filtered.parsed.capabilities, known);
  assert.deepEqual(filtered.issues, []);

  const unknownOnly = parseV2(['future_a', 'future_b']);
  assert.ok(unknownOnly.parsed && unknownOnly.parsed.type === 'client_state');
  if (unknownOnly.parsed && unknownOnly.parsed.type === 'client_state')
    assert.deepEqual(unknownOnly.parsed.capabilities, []);
  assert.deepEqual(unknownOnly.issues, []);

  // The 0.2.4 whitelist still passes unchanged under v2.
  const legacyList = parseV2([...CLIENT_CAPABILITIES]);
  assert.ok(legacyList.parsed && legacyList.parsed.type === 'client_state');
  if (legacyList.parsed && legacyList.parsed.type === 'client_state') {
    assert.deepEqual(legacyList.parsed.capabilities, [...CLIENT_CAPABILITIES]);
  }
  assert.deepEqual(legacyList.issues, []);

  // Visibility-only updates omit capabilities and stay valid.
  const visibilityOnly = { type: 'client_state', visible: false };
  assert.deepEqual(parseClientMessage(JSON.stringify(visibilityOnly), { protocolV2: true }), visibilityOnly);
});

test('protocol v2 validates run_resync cursor and reset fields; legacy parsing ignores unknown extras', () => {
  const valid = {
    type: 'run_resync' as const,
    runId: 'r1',
    resyncId: 'rs1',
    cursor: { runnerGeneration: 2, seq: 0 },
    reset: true,
  };
  assert.deepEqual(parseClientMessage(JSON.stringify(valid), { protocolV2: true }), valid);
  assert.deepEqual(parseClientMessage(JSON.stringify({ ...valid, reset: false }), { protocolV2: true }), {
    ...valid,
    reset: false,
  });
  const withoutCursor = { type: 'run_resync' as const, runId: 'r1', resyncId: 'rs1', reset: true };
  assert.deepEqual(parseClientMessage(JSON.stringify(withoutCursor), { protocolV2: true }), withoutCursor);

  for (const invalid of [
    { cursor: null },
    { cursor: [] },
    { cursor: {} },
    { cursor: { runnerGeneration: 0, seq: 0 } },
    { cursor: { runnerGeneration: -1, seq: 0 } },
    { cursor: { runnerGeneration: 1.5, seq: 0 } },
    { cursor: { runnerGeneration: '1', seq: 0 } },
    { cursor: { runnerGeneration: 1, seq: -1 } },
    { cursor: { runnerGeneration: 1, seq: 1.5 } },
    { cursor: { runnerGeneration: 1, seq: '0' } },
    { cursor: { runnerGeneration: 1 } },
    { reset: 'true' },
    { reset: 1 },
    { reset: null },
  ]) {
    assert.equal(
      parseClientMessage(JSON.stringify({ type: 'run_resync', runId: 'r1', ...invalid }), { protocolV2: true }),
      null,
      JSON.stringify(invalid),
    );
  }

  // Default (0.2.4) parser ignores extra fields instead of rejecting the request.
  const legacy = { type: 'run_resync', runId: 'r1', cursor: 'bad', reset: 'bad' };
  assert.deepEqual(parseClientMessage(JSON.stringify(legacy)), legacy);
});
