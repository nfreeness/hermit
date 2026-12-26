import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { SessionDetail } from '@hermit/protocol';
import { formatSessionReferenceMention } from '@hermit/protocol/session-reference';
import type { RunHandle, StartRun } from './harness.js';

/**
 * Integration spy for the RunManager transcript callbacks wired by
 * `index.ts` through `transcriptRunCallbacks()`. A real RunManager is driven
 * through start/resume, turn-end reconciliation, idle mode changes and the
 * edit-gate process-exit path; the real composite registry port records every
 * transcript read and the fake harnesses only supply data.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-run-callbacks-'));
const stateDir = path.join(root, 'state');
const dataDir = path.join(root, 'data');
const configFile = path.join(root, 'config.json');
const projectDir = path.join(root, 'project');
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_DATA_DIR = dataDir;
process.env.HERMIT_CONFIG_FILE = configFile;
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
for (const dir of [stateDir, dataDir, projectDir, process.env.CLAUDE_CONFIG_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

const { RunManager } = await import('./run-manager.js');
const { PromptStore } = await import('./system-prompts.js');
const { registerHarness, setRecordedBackendSource, __setTranscriptPortSpyForTests } = await import('./registry.js');
const { transcriptRunCallbacks } = await import('./run-callbacks.js');

const projectPath = fs.realpathSync(projectDir);

function detailFor(id: string, backend: 'claude-code' | 'codex', items: unknown[] = []): SessionDetail {
  return {
    summary: {
      id,
      projectId: 'proj',
      projectPath,
      backend,
      title: id,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
      messageCount: 1,
      model: null,
      permissionMode: null,
      costUsd: null,
      size: 10,
    },
    items: items as SessionDetail['items'],
    turns: [],
  };
}

const details = new Map<string, SessionDetail>([
  ['codex-resume', detailFor('codex-resume', 'codex')],
  ['claude-idle', detailFor('claude-idle', 'claude-code')],
  ['claude-ref', detailFor('claude-ref', 'claude-code')],
  ['claude-edit', detailFor('claude-edit', 'claude-code', [{ kind: 'user', id: 'edit-turn' }])],
]);

// Listed summaries carry the in-memory projection of observed mode facts.
details.get('codex-resume')!.summary.permissionMode = 'acceptEdits';
details.get('codex-resume')!.summary.bypassAvailable = true;
details.get('claude-idle')!.summary.permissionMode = 'acceptEdits';

const modeInfo = new Map([
  ['codex-resume', { mode: 'acceptEdits' as const, planBaseMode: null, bypassAvailable: true }],
  ['claude-idle', { mode: 'acceptEdits' as const, planBaseMode: null, bypassAvailable: false }],
]);

const fakeTranscript = {
  listSessions: () => [],
  listedSummary: (id: string) => details.get(id)?.summary ?? null,
  getSession: (id: string) => details.get(id) ?? null,
  hasSession: (id: string) => details.has(id),
  transcriptFile: (id: string) =>
    id === 'claude-edit'
      ? path.join(projectDir, 'claude-edit.jsonl')
      : id === 'claude-ref'
        ? path.join(projectDir, 'claude-ref.jsonl')
        : null,
  listProjects: () => [],
  sessionsForProject: () => [],
  projectIdFor: (value: string) => value,
  projectPathFromId: () => null,
  knownProjectPaths: () => new Set([projectPath]),
  readGoal: () => null,
  readSessionPermissionMode: () => null,
  readSessionModeInfo: (id: string) => modeInfo.get(id) ?? null,
};

function registerFakeHarness(
  backend: 'claude-code' | 'codex',
  features: string[],
  permissionModes: readonly string[],
): void {
  registerHarness({
    backend,
    features,
    permissionModes,
    builtinPrompts: [{ id: backend === 'codex' ? 'runtime_default' : 'claude_code', kind: 'none' }],
    availability: () => ({ available: true }),
    startRun: () => {
      throw new Error('the parser spy drives RunManager with its own startRun');
    },
    transcript: fakeTranscript,
    scan: () => ({ files: [], unreadableDirs: new Set<string>(), readable: true }),
    rootReadable: () => true,
    hasSession: (id: string) => details.has(id),
    transcriptFile: (id: string) => fakeTranscript.transcriptFile(id),
  } as never);
}

registerFakeHarness(
  'claude-code',
  ['editResend', 'compact'],
  ['default', 'acceptEdits', 'plan', 'bypassPermissions', 'dontAsk', 'auto'],
);
registerFakeHarness('codex', ['fork', 'compact'], ['default', 'acceptEdits', 'plan', 'bypassPermissions', 'dontAsk']);
setRecordedBackendSource((id) => (id.startsWith('codex') ? 'codex' : id.startsWith('claude') ? 'claude-code' : null));

const portCalls: string[] = [];
__setTranscriptPortSpyForTests((method, args) => {
  portCalls.push(`${method}${args.length > 0 ? `:${String(args[0])}` : ''}`);
});

test.after(() => {
  __setTranscriptPortSpyForTests(null);
  fs.rmSync(root, { recursive: true, force: true });
});

function portCallsFor(method: string): string[] {
  return portCalls.filter((call) => call.startsWith(`${method}:`));
}

function makeHandle(runId: string, sessionId: string) {
  return {
    runId,
    sessionId,
    abort: () => {},
    interrupt: () => {},
    steer: () => null,
    setPermissionMode: async () => {},
    setModel: async () => {},
    getContextUsage: async () => null,
    reinitialize: async () => null,
    answerPermission: () => false,
    answerQuestion: () => false,
    rejectQuestion: () => false,
    answerApproval: () => false,
  } as unknown as RunHandle;
}

function createManager(startRun: StartRun) {
  const promptStore = new PromptStore();
  const callbacks = {
    ...transcriptRunCallbacks(),
    broadcast: () => {},
    onSessionChanged: () => {},
  };
  return new RunManager(callbacks, startRun, promptStore);
}

test('RunManager resume start wires hasRuntimeSession, mode info, goal and reference context through the port', async () => {
  let captured: Record<string, unknown> = {};
  const manager = createManager(((options: Record<string, unknown>) => {
    captured = options;
    return makeHandle('run-resume', 'codex-resume');
  }) as never);
  portCalls.length = 0;
  const started = manager.start({
    runId: 'run-resume',
    sessionId: 'codex-resume',
    cwd: projectPath,
    text: 'hello',
    turnUuid: 'turn-resume',
    permissionMode: 'default',
    images: [],
  });
  assert.equal(started.ok, true);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.ok(Object.keys(captured).length > 0);
  // resolveBackend picked the recorded codex backend over the client default
  // and the observed transcript mode beat the requested `default`.
  assert.equal(captured.backend, 'codex');
  assert.equal(captured.permissionMode, 'acceptEdits');
  assert.deepEqual(portCallsFor('hasSession'), ['hasSession:codex-resume']);
  // Listed summaries already project the observed mode; no transcript read.
  assert.deepEqual(portCallsFor('readSessionModeInfo'), []);
  assert.deepEqual(portCallsFor('readGoal'), ['readGoal:codex-resume']);
  assert.equal(portCallsFor('getSession').length, 0);

  const buildContext = captured.referenceContext as (
    text: string,
    sessionId: string | null,
  ) => Promise<{ text: string } | null>;
  const context = await buildContext(
    `check ${formatSessionReferenceMention({ label: 'Ref', sessionId: 'claude-ref' })}`,
    'codex-resume',
  );
  assert.equal(typeof context?.text, 'string');
  assert.equal(context?.text.includes('claude-ref'), true);
  assert.deepEqual(portCallsFor('getSession'), ['getSession:claude-ref']);

  // turn_end reconciles the recorded goal once through the same callback.
  portCalls.length = 0;
  (captured.emit as (message: unknown) => void)({
    type: 'turn_end',
    runId: 'run-resume',
    sessionId: 'codex-resume',
    aborted: false,
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(portCallsFor('readGoal'), ['readGoal:codex-resume']);
  await new Promise<void>((resolve) => setImmediate(resolve));
});

test('RunManager idle setSessionMode reads cwd and mode info from the memory projection', async () => {
  const manager = createManager((() => makeHandle('unused', 'unused')) as never);
  portCalls.length = 0;
  const result = await manager.setSessionMode('claude-idle', 'plan');
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(portCallsFor('getSession'), []);
  assert.deepEqual(portCallsFor('readSessionModeInfo'), []);
});

test('RunManager edit-gate process exit verifies the branch through the port and releases the session', async () => {
  let captured: Record<string, unknown> = {};
  const ended: { sessionId: string; aborted: boolean }[] = [];
  const callbacks = {
    ...transcriptRunCallbacks(),
    broadcast: () => {},
    onSessionChanged: () => {},
    onTurnEnd: (sessionId: string, info: { aborted: boolean }) => {
      ended.push({ sessionId, aborted: info.aborted });
    },
  };
  const manager = new RunManager(
    callbacks,
    ((options: Record<string, unknown>) => {
      captured = options;
      return makeHandle('run-edit', 'claude-edit');
    }) as never,
    new PromptStore(),
  );
  const started = manager.start({
    runId: 'run-edit',
    sessionId: 'claude-edit',
    cwd: projectPath,
    text: 'edited',
    turnUuid: 'edit-turn',
    permissionMode: 'default',
    images: [],
    resumeSessionAt: 'parent-row',
    editFrom: 'old-row',
  });
  assert.equal(started.ok, true);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.ok(Object.keys(captured).length > 0);
  portCalls.length = 0;
  (captured.emit as (message: unknown) => void)({
    type: 'turn_end',
    runId: 'run-edit',
    sessionId: 'claude-edit',
    aborted: false,
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(portCallsFor('readGoal'), ['readGoal:claude-edit']);
  assert.equal(ended.length, 0);

  (captured.onProcessExit as () => void)();
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(portCallsFor('getSession'), ['getSession:claude-edit']);
  assert.equal(ended.length, 1);
  assert.equal(ended[0]!.sessionId, 'claude-edit');
  assert.equal((manager as unknown as { editGates: Map<string, unknown> }).editGates.size, 0);
  await new Promise<void>((resolve) => setImmediate(resolve));
});

test('pool-backed callbacks read reference detail and edit checkpoints through worker jobs only', async () => {
  const referenceCalls: string[] = [];
  const verifyCalls: string[] = [];
  const fakePool = {
    reference: async (input: { sessionId: string }) => {
      referenceCalls.push(input.sessionId);
      return details.get(input.sessionId) ?? null;
    },
    verifyCheckpoint: async (input: { sessionId: string; turnUuid: string }) => {
      verifyCalls.push(`${input.sessionId}:${input.turnUuid}`);
      return input.turnUuid === 'edit-turn';
    },
  };
  const callbacks = transcriptRunCallbacks(fakePool as never);
  portCalls.length = 0;
  const context = await callbacks.referenceContext(
    `check ${formatSessionReferenceMention({ label: 'Ref', sessionId: 'claude-ref' })}`,
    'claude-idle',
  );
  assert.equal(typeof context?.text, 'string');
  assert.equal(context?.text.includes('claude-ref'), true);
  assert.deepEqual(referenceCalls, ['claude-ref']);
  assert.deepEqual(portCallsFor('getSession'), []);

  assert.equal(await callbacks.verifyEditCheckpoint('claude-edit', 'edit-turn'), true);
  assert.deepEqual(verifyCalls, ['claude-edit:edit-turn']);
  assert.deepEqual(portCallsFor('getSession'), []);

  const failing = {
    ...fakePool,
    verifyCheckpoint: async () => {
      throw new Error('worker down');
    },
  };
  const failingCallbacks = transcriptRunCallbacks(failing as never);
  await assert.rejects(
    Promise.resolve(failingCallbacks.verifyEditCheckpoint('claude-edit', 'edit-turn')),
    /worker down/,
  );
});

test('an unavailable pool degrades file-backed references to missing while a run-origin reference keeps its fallback snapshot', async () => {
  const { recordSessionOrigin } = await import('../state/app-state.js');
  await recordSessionOrigin('ref-origin', {
    backend: 'codex',
    projectPath,
    titleSeed: '起源会话',
    startedAt: '2026-12-01T00:00:00.000Z',
    runId: 'run-ref-origin',
  });
  const referenceInputs: Array<{ sessionId: string; signal?: AbortSignal }> = [];
  const disabledPool = {
    reference: async (input: { sessionId: string; signal?: AbortSignal }) => {
      referenceInputs.push({ sessionId: input.sessionId, ...(input.signal ? { signal: input.signal } : {}) });
      throw new Error('pool disabled');
    },
  };
  const callbacks = transcriptRunCallbacks(disabledPool as never);
  const controller = new AbortController();
  const context = await callbacks.referenceContext(
    `${formatSessionReferenceMention({ label: 'Ref', sessionId: 'claude-ref' })} ${formatSessionReferenceMention({ label: 'Origin', sessionId: 'ref-origin' })}`,
    'claude-idle',
    { signal: controller.signal },
  );
  assert.ok(context);
  assert.equal(context.summary.mentions, 2);
  assert.equal(context.summary.unavailable, 1);
  assert.ok(context.text.includes('"unavailable": "missing"'));
  assert.ok(context.text.includes('ref-origin'));
  assert.equal(context.text.includes('claude-ref'), true);
  assert.deepEqual(
    referenceInputs.map((input) => input.sessionId),
    ['claude-ref'],
  );
  assert.equal(referenceInputs[0]?.signal, controller.signal);
});
