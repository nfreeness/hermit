import assert from 'node:assert/strict';
import test from 'node:test';
import type { ClientMsg, TermClientMsg } from '@hermit/protocol';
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
