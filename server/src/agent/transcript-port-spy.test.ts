import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';
import express from 'express';

/**
 * Parser spy for transcript reads outside the injected `deps.transcript`
 * port: native session actions (`session-actions.ts`), the HTTP native-action
 * routes including `POST /sessions/:id/plan-approval`, the typed mode-info
 * port, and the WebSocket hub. Counting happens on the real composite
 * registry port (`transcripts`) and on the hub's injected transcript. The
 * RunManager callback wiring is covered by `run-callbacks-spy.test.ts`.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-port-spy-'));
const stateDir = path.join(root, 'state');
const dataDir = path.join(root, 'data');
const configFile = path.join(root, 'config.json');
const projectDir = path.join(root, 'project');
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_DATA_DIR = dataDir;
process.env.HERMIT_CONFIG_FILE = configFile;
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
process.env.HERMIT_TOKEN = 'spy-port-hfpa';
fs.mkdirSync(stateDir, { recursive: true });
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(projectDir, { recursive: true });

const sdkCalls: string[] = [];
const actualSdk = await import('@anthropic-ai/claude-agent-sdk');
mock.module('@anthropic-ai/claude-agent-sdk', {
  namedExports: {
    ...actualSdk,
    query: () => {
      throw new Error('unexpected SDK query in parser spy test');
    },
    renameSession: async (sessionId: string) => {
      sdkCalls.push(`rename:${sessionId}`);
    },
    forkSession: async (sessionId: string) => {
      sdkCalls.push(`fork:${sessionId}`);
      return { sessionId: 'claude-fork-1' };
    },
    deleteSession: async (sessionId: string) => {
      sdkCalls.push(`delete:${sessionId}`);
    },
  },
});

const { registerHarness, setRecordedBackendSource, transcripts, __setTranscriptPortSpyForTests } = await import(
  './registry.js'
);
const { PromptStore } = await import('./system-prompts.js');
const { renameSessionAction, forkSessionAction, deleteSessionAction, preparePlanApprovalAction } = await import(
  '../claude/session-actions.js'
);
const { Hub } = await import('../ws/hub.js');
const { openConnection } = await import('../state/connections.js');
const { apiRouter } = await import('../http/api.js');
const { CONFIG_FILE, initializeConfigRecovery } = await import('../config.js');

test.after(() => {
  __setTranscriptPortSpyForTests(null);
  fs.rmSync(root, { recursive: true, force: true });
});

const projectPath = fs.realpathSync(projectDir);

function detailFor(id: string, backend: 'claude-code' | 'codex') {
  return {
    summary: {
      id,
      projectId: 'proj',
      projectPath,
      backend,
      title: id,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
      messageCount: 2,
      model: null,
      permissionMode: null,
      costUsd: null,
      size: 10,
    },
    items: [],
    turns: [],
  };
}

const seenTranscriptCalls: string[] = [];
const fakeTranscript = {
  listSessions: () => [],
  listedSummary: () => null,
  getSession: (id: string) => {
    seenTranscriptCalls.push(`fake.getSession:${id}`);
    if (id.startsWith('codex')) return detailFor(id, 'codex');
    if (id.startsWith('claude')) return detailFor(id, 'claude-code');
    return null;
  },
  hasSession: (_id: string) => false,
  transcriptFile: () => null,
  listProjects: () => [],
  sessionsForProject: () => [],
  projectIdFor: (value: string) => value,
  projectPathFromId: () => null,
  knownProjectPaths: () => new Set([projectPath]),
  readGoal: () => null,
  readSessionPermissionMode: () => null,
  readSessionModeInfo: (id: string) => {
    seenTranscriptCalls.push(`fake.readSessionModeInfo:${id}`);
    return id.startsWith('claude')
      ? { mode: 'acceptEdits' as const, planBaseMode: null, bypassAvailable: false }
      : null;
  },
};

function registerFakeHarness(backend: 'claude-code' | 'codex', features: string[]): void {
  registerHarness({
    backend,
    features,
    builtinPrompts: [{ id: 'test_default', kind: 'none' }],
    availability: () => ({ available: true }),
    startRun: () => {
      throw new Error('the parser spy does not run a harness');
    },
    transcript: fakeTranscript,
    scan: () => ({ files: [], unreadableDirs: new Set<string>(), readable: true }),
    rootReadable: () => true,
    hasSession: (id: string) => fakeTranscript.hasSession(id),
    transcriptFile: () => null,
  } as never);
}

registerFakeHarness('claude-code', ['fork', 'rename', 'delete']);
registerFakeHarness('codex', ['fork', 'rename', 'delete']);
setRecordedBackendSource((id) => (id.startsWith('codex') ? 'codex' : id.startsWith('claude') ? 'claude-code' : null));

const portCalls: string[] = [];
__setTranscriptPortSpyForTests((method, args) => {
  portCalls.push(`${method}${args.length > 0 ? `:${String(args[0])}` : ''}`);
});

test('codex native session actions call the composite transcript port once', async () => {
  const prompts = new PromptStore();
  const requests: string[] = [];
  const codexRequest = async (call: { method: string }) => {
    requests.push(call.method);
    if (call.method === 'thread/fork') return { thread: { id: 'codex-fork-1' } };
    return {};
  };

  portCalls.length = 0;
  const renamed = await renameSessionAction('codex-1', '新标题', { codexRequest });
  assert.equal(renamed.sessionId, 'codex-1');
  assert.equal(requests.includes('thread/name/set'), true);
  assert.deepEqual(
    portCalls.filter((call) => call.startsWith('getSession:')),
    ['getSession:codex-1'],
  );

  portCalls.length = 0;
  const forked = await forkSessionAction('codex-1', { title: 'Fork' }, prompts, { codexRequest });
  assert.equal(forked.sessionId, 'codex-fork-1');
  assert.equal(requests.includes('thread/fork'), true);
  assert.deepEqual(
    portCalls.filter((call) => call.startsWith('getSession:')),
    ['getSession:codex-1'],
  );

  portCalls.length = 0;
  const approved = await preparePlanApprovalAction('codex-1', '# plan', {
    codexSequence: async (calls) => (calls.length === 2 ? [{}, { prompt: 'approved prompt' }] : []),
  });
  assert.equal(approved.prompt, 'approved prompt');
  assert.deepEqual(
    portCalls.filter((call) => call.startsWith('getSession:')),
    ['getSession:codex-1'],
  );

  portCalls.length = 0;
  const deleted = await deleteSessionAction('codex-1', prompts, { codexRequest });
  assert.equal(deleted.sessionId, 'codex-1');
  assert.deepEqual(
    portCalls.filter((call) => call.startsWith('getSession:')),
    ['getSession:codex-1'],
  );
});

test('HTTP native action routes count the registry transcript port', async () => {
  fs.writeFileSync(
    CONFIG_FILE,
    JSON.stringify({
      projects: [{ path: projectPath, name: 'Project', addedAt: '2026-01-01T00:00:00.000Z' }],
    }),
  );
  await initializeConfigRecovery();
  const prompts = new PromptStore();
  const routeCalls: string[] = [];
  const routeTranscript = {
    getSession: (id: string) => {
      routeCalls.push(`getSession:${id}`);
      return id.startsWith('claude') || id.startsWith('codex')
        ? detailFor(id, id.startsWith('codex') ? 'codex' : 'claude-code')
        : null;
    },
    transcriptFile: (id: string) => {
      routeCalls.push(`transcriptFile:${id}`);
      return null;
    },
    hasSession: (id: string) => {
      routeCalls.push(`hasSession:${id}`);
      return false;
    },
    listSessions: () => [],
    listProjects: () => [],
    sessionsForProject: () => [],
    projectIdFor: (value: string) => value,
    projectPathFromId: () => null,
    knownProjectPaths: () => new Set([projectPath]),
    readGoal: () => null,
    readSessionPermissionMode: () => null,
  };
  const actionSequenceCalls: string[] = [];
  const deps = {
    runManager: {
      isWorking: () => false,
      isRunning: () => false,
      isRelocating: () => false,
      runStartedAt: () => null,
      taskSnapshot: () => null,
      sessionActivity: () => null,
      refreshTasks: async () => null,
      liveAgentIds: () => [],
      taskOutput: async () => null,
    },
    transcript: routeTranscript,
    sessionActionDeps: {
      codexSequence: async (calls: { method: string }[]) => {
        actionSequenceCalls.push(calls.map((call) => call.method).join(','));
        return calls.length === 2 ? [{}, { prompt: 'approved prompt' }] : [];
      },
    },
    prompts,
    broadcast: () => {},
    notifySessionsChanged: () => {},
    sessionsRevision: () => 1,
    runtime: {},
    rotateAccessToken: async () => ({ token: '' }),
    revokeDevice: () => null,
    refreshPublicMode: async () => {},
  };
  const app = express();
  app.use(express.json());
  app.use('/api', apiRouter(deps as unknown as Parameters<typeof apiRouter>[0]));
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  try {
    portCalls.length = 0;
    sdkCalls.length = 0;
    const fork = await fetch(`${base}/sessions/claude-1/fork`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Fork me' }),
    });
    assert.equal(fork.status, 200);
    assert.deepEqual(
      portCalls.filter((call) => call.startsWith('getSession:')),
      ['getSession:claude-1'],
    );
    assert.equal(sdkCalls.includes('fork:claude-1'), true);

    portCalls.length = 0;
    const rename = await fetch(`${base}/sessions/claude-1`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Renamed' }),
    });
    assert.equal(rename.status, 200);
    assert.deepEqual(
      portCalls.filter((call) => call.startsWith('getSession:')),
      ['getSession:claude-1'],
    );
    assert.equal(sdkCalls.includes('rename:claude-1'), true);

    // Delete a transcript-backed session: route dependency probes plus the
    // native action's registry read.
    portCalls.length = 0;
    routeCalls.length = 0;
    sdkCalls.length = 0;
    const deleted = await fetch(`${base}/sessions/claude-1`, { method: 'DELETE' });
    assert.equal(deleted.status, 200);
    assert.deepEqual(
      portCalls.filter((call) => call.startsWith('getSession:')),
      ['getSession:claude-1'],
    );
    assert.equal(sdkCalls.includes('delete:claude-1'), true);
    assert.equal(routeCalls.filter((call) => call === 'getSession:claude-1').length, 2);
    assert.equal(routeCalls.includes('transcriptFile:claude-1'), true);

    // Plan approval is a Codex route: the HTTP handler resolves the session
    // through the registry port once and runs the injected app-server sequence.
    portCalls.length = 0;
    actionSequenceCalls.length = 0;
    const plan = await fetch(`${base}/sessions/codex-1/plan-approval`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ markdown: '# plan' }),
    });
    assert.equal(plan.status, 200);
    assert.deepEqual(await plan.json(), { ok: true, prompt: 'approved prompt' });
    assert.deepEqual(
      portCalls.filter((call) => call.startsWith('getSession:')),
      ['getSession:codex-1'],
    );
    assert.equal(actionSequenceCalls.length, 1);
  } finally {
    server.close();
  }
});

test('typed mode-info port counts and dispatches to the owning harness', () => {
  portCalls.length = 0;
  seenTranscriptCalls.length = 0;
  assert.deepEqual(transcripts.readSessionModeInfo('claude-mode'), {
    mode: 'acceptEdits',
    planBaseMode: null,
    bypassAvailable: false,
  });
  assert.deepEqual(
    portCalls.filter((call) => call.startsWith('readSessionModeInfo:')),
    ['readSessionModeInfo:claude-mode'],
  );
  assert.deepEqual(seenTranscriptCalls, ['fake.readSessionModeInfo:claude-mode']);

  portCalls.length = 0;
  seenTranscriptCalls.length = 0;
  assert.equal(transcripts.readSessionModeInfo('codex-mode'), null);
  assert.deepEqual(
    portCalls.filter((call) => call.startsWith('readSessionModeInfo:')),
    ['readSessionModeInfo:codex-mode'],
  );
  assert.deepEqual(seenTranscriptCalls, ['fake.readSessionModeInfo:codex-mode']);
});

test('WebSocket hub run entry resolves the session through the listed projection', async () => {
  const hubCalls: string[] = [];
  const hubTranscript = {
    listedSummary: (id: string) => {
      hubCalls.push(`listedSummary:${id}`);
      return id === 'hub-session' ? detailFor(id, 'claude-code').summary : null;
    },
    getSession: (id: string) => {
      hubCalls.push(`getSession:${id}`);
      return null;
    },
    listSessions: () => [],
    knownProjectPaths: () => {
      hubCalls.push('knownProjectPaths');
      return new Set([projectPath]);
    },
  };
  const started: unknown[] = [];
  const runManager = {
    sessionCwd: () => null,
    sessionBackend: () => null,
    isRunning: () => false,
    isRelocating: () => false,
    start: (input: unknown) => {
      started.push(input);
      return { ok: true, runId: 'run-1' };
    },
    interject: () => ({ ok: true, itemId: 'item-1' }),
    queueSendNow: () => ({ ok: true }),
  };
  const hub = new Hub(runManager as never, hubTranscript as never, new PromptStore());
  const sent: Record<string, unknown>[] = [];
  const ws = {
    readyState: 1,
    send: (payload: string) => sent.push(JSON.parse(payload) as Record<string, unknown>),
  };
  const record = openConnection({
    kind: 'chat',
    deviceId: 'dev-spy',
    address: '127.0.0.1',
    local: true,
    userAgent: null,
  });
  (hub as unknown as { clients: Map<unknown, unknown> }).clients.set(ws, {
    lastSeen: Date.now(),
    record,
  });
  await (hub as unknown as { onMessage: (socket: unknown, message: unknown) => Promise<void> }).onMessage(ws, {
    type: 'run',
    runId: 'run-1',
    sessionId: 'hub-session',
    cwd: projectPath,
    text: 'hello',
    permissionMode: 'default',
  });
  assert.equal(started.length, 1);
  assert.equal(hubCalls.includes('listedSummary:hub-session'), true);
  assert.equal(
    hubCalls.some((call) => call.startsWith('getSession:')),
    false,
  );
  assert.equal(
    sent.some((message) => message.type === 'error'),
    false,
  );
});

test('pool-mode native action and sidebar routes stay off the main-thread getSession path', async () => {
  fs.writeFileSync(
    CONFIG_FILE,
    JSON.stringify({
      projects: [{ path: projectPath, name: 'Project', addedAt: '2026-01-01T00:00:00.000Z' }],
    }),
  );
  await initializeConfigRecovery();
  const prompts = new PromptStore();
  const routeCalls: string[] = [];
  const poolCalls: string[] = [];
  const known = new Set(['claude-1', 'codex-1']);
  const poolSummary = (id: string, backend: 'claude-code' | 'codex') => detailFor(id, backend).summary;
  const fakePool = {
    meta: async (input: { sessionId: string; backend?: string }) => {
      poolCalls.push(`meta:${input.sessionId}:${input.backend ?? ''}`);
      return {
        summary: poolSummary(input.sessionId, input.backend === 'codex' ? 'codex' : 'claude-code'),
      };
    },
    detail: async (input: { sessionId: string; backend?: string }) => ({
      summary: poolSummary(input.sessionId, input.backend === 'codex' ? 'codex' : 'claude-code'),
      items: [],
      turns: [],
    }),
    detailStream: async () => {},
    forkPoint: async (input: { sessionId: string; upToMessageId: string }) => {
      poolCalls.push(`forkPoint:${input.sessionId}:${input.upToMessageId}`);
      return { forkPoint: 'assistant-row' };
    },
    cancelSession: (sessionId: string) => {
      poolCalls.push(`cancel:${sessionId}`);
    },
  };
  const routeTranscript = {
    listedSummary: () => null,
    getSession: (id: string) => {
      routeCalls.push(`getSession:${id}`);
      throw new Error('main-thread parse must not run on pooled action routes');
    },
    transcriptFile: (id: string) => {
      routeCalls.push(`transcriptFile:${id}`);
      return known.has(id) ? path.join(root, `${id}.jsonl`) : null;
    },
    hasSession: (id: string) => {
      routeCalls.push(`hasSession:${id}`);
      return known.has(id);
    },
    listSessions: () => [],
    listProjects: () => [],
    sessionsForProject: () => [],
    projectIdFor: (value: string) => value,
    projectPathFromId: () => null,
    knownProjectPaths: () => new Set([projectPath]),
    readGoal: () => null,
    readSessionPermissionMode: () => null,
  };
  const actionSequenceCalls: string[] = [];
  const deps = {
    runManager: {
      isWorking: () => false,
      isRunning: () => false,
      isRelocating: () => false,
      runStartedAt: () => null,
      taskSnapshot: () => null,
      sessionActivity: () => null,
      refreshTasks: async () => null,
      liveAgentIds: () => [],
      taskOutput: async () => null,
    },
    transcript: routeTranscript,
    sessionActionDeps: {
      codexSequence: async (calls: { method: string }[]) => {
        actionSequenceCalls.push(calls.map((call) => call.method).join(','));
        return calls.length === 2 ? [{}, { prompt: 'approved prompt' }] : [];
      },
    },
    interactivePool: fakePool,
    prompts,
    broadcast: () => {},
    notifySessionsChanged: () => {},
    sessionsRevision: () => 1,
    runtime: {},
    rotateAccessToken: async () => ({ token: '' }),
    revokeDevice: () => null,
    refreshPublicMode: async () => {},
  };
  const app = express();
  app.use(express.json());
  app.use('/api', apiRouter(deps as unknown as Parameters<typeof apiRouter>[0]));
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  try {
    portCalls.length = 0;
    routeCalls.length = 0;
    poolCalls.length = 0;
    sdkCalls.length = 0;
    const rename = await fetch(`${base}/sessions/claude-1`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Renamed' }),
    });
    assert.equal(rename.status, 200);
    assert.equal(sdkCalls.includes('rename:claude-1'), true);
    assert.equal(poolCalls.includes('meta:claude-1:claude-code'), true);
    assert.deepEqual(
      portCalls.filter((call) => call.startsWith('getSession:')),
      [],
    );
    assert.deepEqual(
      routeCalls.filter((call) => call.startsWith('getSession:')),
      [],
    );

    routeCalls.length = 0;
    poolCalls.length = 0;
    const fork = await fetch(`${base}/sessions/claude-1/fork`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ upToMessageId: 'assistant-row', title: 'Fork me' }),
    });
    assert.equal(fork.status, 200);
    assert.equal(sdkCalls.includes('fork:claude-1'), true);
    assert.equal(poolCalls.includes('meta:claude-1:claude-code'), true);
    assert.equal(poolCalls.includes('forkPoint:claude-1:assistant-row'), true);
    assert.deepEqual(
      routeCalls.filter((call) => call.startsWith('getSession:')),
      [],
    );

    routeCalls.length = 0;
    poolCalls.length = 0;
    const plan = await fetch(`${base}/sessions/codex-1/plan-approval`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ markdown: '# plan' }),
    });
    assert.equal(plan.status, 200);
    assert.deepEqual(await plan.json(), { ok: true, prompt: 'approved prompt' });
    assert.equal(poolCalls.includes('meta:codex-1:codex'), true);
    assert.deepEqual(
      routeCalls.filter((call) => call.startsWith('getSession:')),
      [],
    );

    routeCalls.length = 0;
    poolCalls.length = 0;
    const move = await fetch(`${base}/preferences/sidebar`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ command: { type: 'move-session-to-project', sessionId: 'claude-1' } }),
    });
    assert.equal(move.status, 200);
    assert.equal(poolCalls.includes('meta:claude-1:claude-code'), true);
    assert.deepEqual(
      routeCalls.filter((call) => call.startsWith('getSession:')),
      [],
    );

    routeCalls.length = 0;
    poolCalls.length = 0;
    sdkCalls.length = 0;
    const deleted = await fetch(`${base}/sessions/claude-1`, { method: 'DELETE' });
    assert.equal(deleted.status, 200);
    assert.equal(sdkCalls.includes('delete:claude-1'), true);
    assert.equal(poolCalls.includes('cancel:claude-1'), true);
    assert.deepEqual(
      routeCalls.filter((call) => call.startsWith('getSession:')),
      [],
    );
    assert.deepEqual(
      portCalls.filter((call) => call.startsWith('getSession:')),
      [],
    );
  } finally {
    server.close();
  }
});
