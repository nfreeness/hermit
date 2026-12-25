import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { ServerMsg } from '@hermit/protocol';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-run-stage-test-'));
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_DATA_DIR = stateDir;
process.env.HERMIT_CONFIG_FILE = path.join(stateDir, 'config.json');

const { RunManager } = await import('./run-manager.js');
const { PromptStore } = await import('./system-prompts.js');
const { registerHarness } = await import('./registry.js');

const ALL_MODES = ['default', 'acceptEdits', 'plan', 'bypassPermissions', 'dontAsk', 'auto'] as const;

registerHarness({
  backend: 'claude-code',
  features: [],
  permissionModes: ALL_MODES,
  builtinPrompts: [{ id: 'claude_code', kind: 'none' }],
  availability: () => ({ available: true }),
  startRun: () => {
    throw new Error('stage tests pass their own startRun');
  },
  transcript: {} as never,
  scan: () => ({ files: [], unreadableDirs: new Set<string>(), readable: true }),
  rootReadable: () => true,
  hasSession: () => false,
  transcriptFile: () => null,
} as never);

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

function stageFixture() {
  const broadcasts: Array<Record<string, unknown>> = [];
  const activities: Array<{ sessionId: string; activity: unknown }> = [];
  let captured: Record<string, unknown> = {};
  const manager = new RunManager(
    {
      broadcast: (message: Record<string, unknown>) => broadcasts.push(message),
      onSessionChanged: () => {},
      onSessionActivity: (sessionId: string, activity: unknown) => activities.push({ sessionId, activity }),
      onSessionStateChanged: () => {},
    } as never,
    ((options: { onStage?: (stage: 'starting' | 'preparing' | 'running') => void; [key: string]: unknown }) => {
      captured = options;
      options.onStage?.('starting');
      return {
        runId: 'run-stage',
        sessionId: 'session-stage',
        abort: () => {},
        interrupt: () => {},
        steer: async () => 'steer-turn',
        setPermissionMode: async () => {},
        setModel: async () => {},
        answerPermission: () => true,
        answerQuestion: () => false,
        rejectQuestion: () => false,
        answerApproval: () => false,
        tasks: {
          snapshot: () => [],
          refresh: async () => [],
          output: async () => null,
          runningCount: () => 0,
          liveCount: () => 0,
          stop: async () => 'gone' as const,
        },
      };
    }) as never,
    new PromptStore(),
  );
  const started = manager.start({
    runId: 'run-stage',
    sessionId: null,
    cwd: stateDir,
    text: 'hi',
    turnUuid: 'turn-stage',
    permissionMode: 'default',
    images: [],
  });
  assert.equal(started.ok, true);
  const entry = (manager as unknown as { runs: Map<string, Record<string, unknown>> }).runs.get('run-stage')!;
  const emit = (message: ServerMsg) =>
    (manager as unknown as { emit: (entry: unknown, message: ServerMsg) => void }).emit(entry, message);
  return {
    manager,
    entry,
    broadcasts,
    activities,
    captured: () =>
      captured as {
        emit: (message: ServerMsg) => void;
        onStage?: (stage: 'starting' | 'preparing' | 'running') => void;
        onSession: (sessionId: string) => void;
      },
    emit,
    runStatuses: () =>
      broadcasts.filter((message): message is Record<string, unknown> => message.type === 'run_status'),
  };
}

test('startRun carries a stage reported before it returns, and later stages broadcast and publish activity', () => {
  const fixture = stageFixture();
  const initial = fixture.runStatuses().at(-1)!;
  assert.equal(initial.state, 'running');
  assert.equal(initial.stage, 'starting');
  // A draft has no session to publish activity for.
  assert.equal(fixture.activities.length, 0);

  // The draft gets its session id with the stage still at starting/preparing.
  fixture.emit({ type: 'session_started', runId: 'run-stage', sessionId: 'session-stage' });
  assert.deepEqual(fixture.activities.at(-1), {
    sessionId: 'session-stage',
    activity: { kind: 'waiting', reason: 'model', stage: 'starting' },
  });

  fixture.captured().onStage?.('preparing');
  assert.equal(fixture.runStatuses().at(-1)!.stage, 'preparing');
  assert.deepEqual(fixture.activities.at(-1), {
    sessionId: 'session-stage',
    activity: { kind: 'waiting', reason: 'model', stage: 'preparing' },
  });

  fixture.captured().onStage?.('running');
  assert.equal(fixture.runStatuses().at(-1)!.stage, 'running');
  assert.deepEqual(fixture.activities.at(-1), {
    sessionId: 'session-stage',
    activity: { kind: 'waiting', reason: 'model', stage: 'running' },
  });

  // Snapshot keeps the stage, and repeated reports do not add broadcasts.
  const broadcastsBefore = fixture.broadcasts.length;
  fixture.captured().onStage?.('running');
  assert.equal(fixture.broadcasts.length, broadcastsBefore);
  assert.equal(fixture.manager.snapshots()[0]?.stage, 'running');
  fixture.manager.shutdown();
});

test('every run_status broadcast point carries the stage: mode, model and status transitions', async () => {
  const fixture = stageFixture();
  fixture.emit({ type: 'session_started', runId: 'run-stage', sessionId: 'session-stage' });
  fixture.captured().onStage?.('running');

  const modeEntry = fixture.entry as unknown as { permissionMode?: string };
  modeEntry.permissionMode = 'default';
  (fixture.manager as unknown as { broadcastRunMode: (entry: unknown) => void }).broadcastRunMode(fixture.entry);
  assert.equal(fixture.runStatuses().at(-1)!.stage, 'running');

  await fixture.manager.setModel('run-stage', 'model-next');
  const modelStatus = fixture.runStatuses().at(-1)!;
  assert.equal(modelStatus.model, 'model-next');
  assert.equal(modelStatus.stage, 'running');

  fixture.emit({
    type: 'permission_request',
    runId: 'run-stage',
    requestId: 'p1',
    backend: 'claude-code',
    toolName: 'Bash',
    toolUseId: null,
    input: {},
  });
  const actionStatus = fixture.runStatuses().at(-1)!;
  assert.equal(actionStatus.state, 'requires_action');
  assert.equal(actionStatus.stage, 'running', 'requires_action keeps the current stage');
  fixture.emit({ type: 'permission_resolved', requestId: 'p1', allow: true, runId: 'run-stage' });
  const backStatus = fixture.runStatuses().at(-1)!;
  assert.equal(backStatus.state, 'running');
  assert.equal(backStatus.stage, 'running');
  fixture.manager.shutdown();
});

test('pause clears the stage, and a steer that revives the run sets it back to running', async () => {
  const fixture = stageFixture();
  fixture.emit({ type: 'session_started', runId: 'run-stage', sessionId: 'session-stage' });
  fixture.captured().onStage?.('running');

  fixture.emit({
    type: 'turn_pause',
    runId: 'run-stage',
    sessionId: 'session-stage',
    backgroundTasks: 1,
    turnActiveMs: 0,
  });
  assert.equal(Object.hasOwn(fixture.manager.snapshots()[0] ?? {}, 'stage'), false);
  assert.deepEqual(fixture.activities.at(-1), {
    sessionId: 'session-stage',
    activity: { kind: 'waiting', reason: 'resume' },
  });

  const steered = await fixture.manager.interject({
    clientId: 'client-steer',
    sessionId: 'session-stage',
    runId: 'run-stage',
    cwd: stateDir,
    text: 'continue',
    images: [],
    permissionMode: 'default',
    mode: 'now',
  });
  assert.equal(steered.ok, true);
  const status = fixture.runStatuses().at(-1)!;
  assert.equal(status.stage, 'running');
  assert.equal(status.state, 'running');
  assert.deepEqual(fixture.activities.at(-1), {
    sessionId: 'session-stage',
    activity: { kind: 'waiting', reason: 'model', stage: 'running' },
  });
  fixture.manager.shutdown();
});

test('turn_end clears the stage and late onStage callbacks are dropped', () => {
  const fixture = stageFixture();
  fixture.emit({ type: 'session_started', runId: 'run-stage', sessionId: 'session-stage' });
  fixture.captured().onStage?.('preparing');
  fixture.emit({ type: 'turn_end', runId: 'run-stage', sessionId: 'session-stage' });
  assert.equal(Object.hasOwn(fixture.manager.snapshots()[0] ?? {}, 'stage'), false);

  const broadcastsBefore = fixture.broadcasts.length;
  const activitiesBefore = fixture.activities.length;
  fixture.captured().onStage?.('running');
  assert.equal(fixture.broadcasts.length, broadcastsBefore);
  assert.equal(fixture.activities.length, activitiesBefore);
  assert.equal(fixture.entry.stage, undefined);
  assert.equal(Object.hasOwn(fixture.manager.snapshots()[0] ?? {}, 'stage'), false);

  // A removed run drops late callbacks too: its entry is untouched.
  const fixture2 = stageFixture();
  (fixture2.manager as unknown as { runs: Map<string, unknown> }).runs.delete('run-stage');
  const beforeDelete = fixture2.broadcasts.length;
  fixture2.captured().onStage?.('preparing');
  assert.equal(fixture2.broadcasts.length, beforeDelete);
  assert.equal(fixture2.entry.stage, 'starting');
  fixture2.manager.shutdown();
  fixture.manager.shutdown();
});
