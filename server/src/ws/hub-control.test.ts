import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import type { SessionControl } from '@hermit/protocol';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-hub-control-'));
const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-hub-control-project-'));
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_CONFIG_FILE = path.join(stateDir, 'config.json');
process.env.HERMIT_DATA_DIR = path.join(stateDir, 'data');
process.env.CLAUDE_CONFIG_DIR = path.join(stateDir, 'claude');
fs.mkdirSync(process.env.HERMIT_DATA_DIR, { recursive: true });

const { Hub } = await import('./hub.js');
const { PromptStore } = await import('../agent/system-prompts.js');
const { openConnection } = await import('../state/connections.js');
const { registerHarness } = await import('../agent/registry.js');

registerHarness({
  backend: 'claude-code',
  features: ['sideQuestion'],
  permissionModes: ['default', 'acceptEdits', 'plan', 'bypassPermissions', 'dontAsk', 'auto'],
  builtinPrompts: [{ id: 'claude_code', kind: 'none' }],
  availability: () => ({ available: true }),
  startRun: () => {
    throw new Error('this test does not run a harness');
  },
  transcript: {} as never,
  scan: () => ({ files: [], unreadableDirs: new Set<string>(), readable: true }),
  rootReadable: () => true,
  hasSession: () => false,
  transcriptFile: () => null,
} as never);

test.after(() => {
  fs.rmSync(stateDir, { recursive: true, force: true });
  fs.rmSync(projectDir, { recursive: true, force: true });
});

const heldControl: SessionControl = {
  holder: 'external',
  phase: 'waiting',
  revision: 'external:waiting:terminal:1',
};

type Guard = { status: 'clear' } | { status: 'held'; control: SessionControl } | { status: 'unknown'; reason: string };

function harness(guard: () => Guard) {
  const sent: Array<Record<string, unknown>> = [];
  const ws = {
    readyState: WebSocket.OPEN,
    send: (payload: string) => sent.push(JSON.parse(payload) as Record<string, unknown>),
  };
  const calls: string[] = [];
  const started: Record<string, unknown>[] = [];
  const guardCalls: string[] = [];
  const runManager = {
    sessionCwd: (id: string) => (id === 'sess-1' ? projectDir : null),
    sessionBackend: () => 'claude-code',
    isRunning: () => false,
    isRelocating: () => false,
    sessionForRun: (runId: string) => (runId === 'run-1' ? 'sess-1' : null),
    start: (input: Record<string, unknown>) => {
      started.push(input);
      calls.push('start');
      return { ok: true, runId: input.runId, sessionId: input.sessionId };
    },
    interject: () => {
      calls.push('interject');
      return { ok: true, itemId: 'item-1', runId: 'run-1' };
    },
    queueSendNow: () => {
      calls.push('queueSendNow');
      return { ok: true };
    },
    queueResume: async () => {
      calls.push('queueResume');
      return true;
    },
    exitPlan: (sessionId: string | null, runId: string | null) => {
      calls.push(`exitPlan:${sessionId ?? '-'}:${runId ?? '-'}`);
      return { ok: false as const, error: '运行已结束', code: 'run_not_active' };
    },
    setSessionMode: async () => {
      calls.push('setSessionMode');
      return { ok: true };
    },
  };
  const transcript = {
    listedSummary: (id: string) => (id === 'sess-1' ? { projectPath: projectDir } : null),
    listSessions: () => [],
    getSession: () => null,
    knownProjectPaths: () => new Set([projectDir]),
  };
  const controls = {
    current: (id: string) => {
      const value = guard();
      return value.status === 'held' && id === 'sess-1' ? value.control : null;
    },
    guardSync: () => guard(),
    assertWritable: async (id: string) => {
      guardCalls.push(id);
      return guard();
    },
  };
  const hub = new Hub(runManager as never, transcript as never, new PromptStore(), undefined, undefined, {
    controls: controls as never,
  });
  const record = openConnection({
    kind: 'chat',
    deviceId: 'dev-test',
    address: '127.0.0.1',
    local: true,
    userAgent: null,
  });
  (hub as unknown as { clients: Map<unknown, unknown> }).clients.set(ws, {
    lastSeen: Date.now(),
    record,
  });
  const deliver = (message: unknown) =>
    (hub as unknown as { onMessage: (ws: unknown, message: unknown) => Promise<void> }).onMessage(ws, message);
  return { hub, sent, deliver, calls, started, guardCalls };
}

test('WS writes reject held and unknown controls with stable codes', async () => {
  const held = harness(() => ({ status: 'held', control: heldControl }));

  await held.deliver({ type: 'set_session_mode', sessionId: 'sess-1', permissionMode: 'default' });
  assert.equal(held.sent.at(-1)?.code as string, 'session_controlled');
  assert.equal(held.sent.at(-1)?.sessionId, 'sess-1');
  assert.equal(held.calls.includes('setSessionMode'), false);

  await held.deliver({ type: 'queue_resume', sessionId: 'sess-1', runId: 'run-1' });
  const resumeErr = held.sent.at(-1)!;
  assert.equal(resumeErr.type, 'error');
  assert.equal(resumeErr.code, 'session_controlled');
  assert.equal(resumeErr.sessionId, 'sess-1');
  assert.equal(resumeErr.runId, 'run-1');
  assert.equal(held.calls.includes('queueResume'), false);

  await held.deliver({ type: 'queue_send_now', runId: 'run-1', itemId: 'q1' });
  const sendErr = held.sent.at(-1)!;
  assert.equal(sendErr.type, 'error');
  assert.equal(sendErr.code, 'session_controlled');
  assert.equal('sessionId' in sendErr, false, 'runId-only request does not invent a sessionId');
  assert.equal(held.calls.includes('queueSendNow'), false);

  await held.deliver({
    type: 'run',
    runId: 'run-new',
    sessionId: 'sess-1',
    cwd: projectDir,
    text: 'hello',
    permissionMode: 'default',
  });
  const runErr = held.sent.find((message) => message.type === 'error' && message.code === 'session_controlled');
  assert.ok(runErr);
  assert.equal(held.started.length, 0);

  const unknown = harness(() => ({ status: 'unknown', reason: 'probe failed' }));
  await unknown.deliver({ type: 'set_session_mode', sessionId: 'sess-1', permissionMode: 'default' });
  assert.equal(unknown.sent.at(-1)?.code, 'session_state_unknown');
  await unknown.deliver({ type: 'queue_resume', sessionId: 'sess-1' });
  assert.equal(unknown.sent.at(-1)?.code, 'session_state_unknown');
});

test('exit_plan and queue guards preserve runId-only behaviour and guard named sessions', async () => {
  const state = harness(() => ({ status: 'held', control: heldControl }));

  // runId-only exit_plan does not consult occupancy and keeps run_not_active.
  await state.deliver({ type: 'exit_plan', runId: 'run-missing' });
  assert.equal(state.guardCalls.length, 0);
  assert.deepEqual(state.calls, ['exitPlan:-:run-missing']);
  const runIdOnly = state.sent.at(-1)!;
  assert.equal(runIdOnly.type, 'error');
  assert.equal(runIdOnly.code, 'run_not_active');
  assert.equal('sessionId' in runIdOnly, false);

  // sessionId-named exit_plan is guarded before reaching the manager.
  state.sent.length = 0;
  state.calls.length = 0;
  await state.deliver({ type: 'exit_plan', sessionId: 'sess-1', runId: 'run-1' });
  assert.deepEqual(state.guardCalls, ['sess-1']);
  assert.deepEqual(state.calls, []);
  const named = state.sent.at(-1)!;
  assert.equal(named.code, 'session_controlled');
  assert.equal(named.sessionId, 'sess-1');
  assert.equal(named.runId, 'run-1');
});

test('side_question and interject surface held guards before starting work', async () => {
  for (const value of [
    { status: 'held' as const, control: heldControl },
    { status: 'unknown' as const, reason: 'probe failed' },
  ]) {
    const guard = harness(() => value);
    const expected = value.status === 'held' ? 'session_controlled' : 'session_state_unknown';

    await guard.deliver({
      type: 'side_question',
      requestId: 'sq-1',
      sessionId: 'sess-1',
      text: '为什么？',
    });
    const sideDone = guard.sent.find((message) => message.type === 'side_done');
    assert.ok(sideDone);
    assert.equal(sideDone.requestId, 'sq-1');
    assert.equal(sideDone.sessionId, 'sess-1');
    assert.equal(sideDone.code, expected);

    await guard.deliver({
      type: 'interject',
      clientId: 'c-1',
      sessionId: 'sess-1',
      text: '改一下',
      permissionMode: 'default',
      mode: 'now',
    });
    const ack = guard.sent.find((message) => message.type === 'queue_ack' && message.clientId === 'c-1');
    assert.ok(ack);
    assert.equal(ack.code, expected);
    assert.equal(ack.sessionId, 'sess-1');
    assert.equal(guard.calls.includes('interject'), false);
    assert.deepEqual(guard.guardCalls, ['sess-1', 'sess-1']);
  }
});
