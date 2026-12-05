import assert from 'node:assert/strict';
import test from 'node:test';
import type { ClientMsg, TermClientMsg } from '@hermit/protocol';
import { parseClientMessage, parseTermClientMessage } from './parse-client-message.js';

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
