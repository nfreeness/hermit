import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import type { Hub } from './hub.js';
import type { ConnectionRecord } from '../state/connections.js';

/**
 * Shared fixture for hub tail tests against the real read model: isolated
 * state/data directories, generated Claude transcripts, a fake socket registry
 * and a controllable tail delivery gate.
 */
export interface Deferred {
  promise: Promise<void>;
  release: () => void;
}

export interface FakeClientState {
  lastSeen: number;
  record: ConnectionRecord;
  viewingOnly: boolean;
  ownedRuns: Set<string>;
  capabilities: Set<string>;
  watch?: {
    ids: string[];
    acceptMetadataPartial: boolean;
    window: { limit: number; maxBytes: number };
    known: Map<string, { metaVersion?: string; contentOrder?: { epoch: string; ms: number; seq: number } }>;
    generation: number;
    lastViewingId: string | null;
    sent: Map<string, string>;
    pending: Map<string, unknown>;
    pendingBytes: number;
    flushTimer: null;
    sentStates: Map<string, unknown>;
    pendingStates: Map<string, unknown>;
    inflight: Map<string, unknown>;
    nextToken: number;
    activeSlot: { id: string; token: number } | null;
    bgSlots: Set<number>;
    bgQueue: Array<{ id: string; reason: string }>;
  };
  viewedCoverage?: { sessionId: string; order: { epoch: string; ms: number; seq: number } };
}

export interface FakeClient {
  ws: {
    readyState: number;
    bufferedAmount: number;
    send: (payload: string) => void;
    close: (code?: number, reason?: string) => void;
    terminate: () => void;
  };
  sent: Array<Record<string, unknown>>;
  state: FakeClientState;
  deliver: (message: Record<string, unknown>) => Promise<void>;
  closed: boolean;
}

export interface ClientOptions {
  visible?: boolean;
  viewOnly?: boolean;
  capabilities?: string[];
  viewing?: string | null;
  watchIds?: string[];
}

export interface TailHubHarness {
  root: string;
  projectPath: string;
  readModel: typeof import('../read-model/index.js');
  model: typeof import('../read-model/model.js');
  state: typeof import('../state/app-state.js');
  connections: typeof import('../state/connections.js');
  unreadTail: typeof import('../state/unread-tail.js');
  hub: Hub;
  deliverCalls: string[];
  notified: string[];
  setDeliverGate: (gate: Deferred | null) => void;
  deferred: () => Deferred;
  addClient: (options?: ClientOptions) => FakeClient;
  dropClient: (client: FakeClient) => void;
  pushWatchedTails: (ids: string[]) => Promise<void>;
  waitFor: (predicate: () => boolean, timeoutMs?: number) => Promise<void>;
  tailMessages: (sent: Array<Record<string, unknown>>) => Array<Record<string, unknown>>;
  close: () => Promise<void>;
}

function writeTranscript(projectsDir: string, projectPath: string, id: string): string {
  const dir = path.join(projectsDir, '-tmp-a');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.jsonl`);
  const rows: unknown[] = [];
  let parent: string | null = null;
  for (let i = 0; i < 2; i += 1) {
    const u = `${id}-u${i}`;
    const a = `${id}-a${i}`;
    rows.push({
      type: 'user',
      sessionId: id,
      cwd: projectPath,
      uuid: u,
      ...(parent ? { parentUuid: parent } : {}),
      timestamp: `2026-01-01T00:0${i}:00.000Z`,
      message: { role: 'user', content: `question ${i}` },
    });
    rows.push({
      type: 'assistant',
      sessionId: id,
      cwd: projectPath,
      uuid: a,
      parentUuid: u,
      timestamp: `2026-01-01T00:0${i}:01.000Z`,
      message: {
        id: `m${i}`,
        role: 'assistant',
        model: 'claude-sonnet-5-5',
        content: [{ type: 'text', text: `answer ${i}` }],
      },
    });
    rows.push({ type: 'last-prompt', sessionId: id, lastPrompt: 'x', leafUuid: a });
    parent = a;
  }
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return file;
}

export async function createHubTailHarness(options: { sessions: string[] }): Promise<TailHubHarness> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-hub-tail-'));
  const projectsDir = path.join(root, 'claude', 'projects');
  const projectPath = path.join(root, 'proj-a');
  const configFile = path.join(root, 'config.json');
  const stateDir = path.join(root, 'state');
  process.env.HOME = path.join(root, 'home');
  process.env.HERMIT_STATE_DIR = stateDir;
  process.env.HERMIT_DATA_DIR = path.join(root, 'data');
  process.env.HERMIT_CONFIG_FILE = configFile;
  process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
  fs.mkdirSync(projectsDir, { recursive: true });
  fs.mkdirSync(projectPath, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(
    configFile,
    JSON.stringify({
      projects: [{ path: projectPath, name: 'A', addedAt: '2026-01-01T00:00:00.000Z' }],
      projectVisibility: 'manual',
      hiddenProjects: [],
    }),
  );
  for (const id of options.sessions) writeTranscript(projectsDir, projectPath, id);

  const readModel = await import('../read-model/index.js');
  await import('../claude/backend.js');
  const model = await import('../read-model/model.js');
  const { Hub } = await import('./hub.js');
  const { PromptStore } = await import('../agent/system-prompts.js');
  const connections = await import('../state/connections.js');
  const state = await import('../state/app-state.js');
  const unreadTail = await import('../state/unread-tail.js');
  const promptStore = new PromptStore();

  const runManager = {
    isRunning: () => false,
    isWorking: () => false,
    runStartedAt: () => null,
    sessionActivity: () => null,
    taskSnapshot: () => null,
    liveSnapshots: () => [],
    viewingGoalFrames: () => [],
    pendingGoalSessionIds: () => [],
    pendingApprovals: () => [],
    pendingQuestions: () => [],
    allQueues: () => ({}),
    openRunCount: () => 0,
    drainableRunCount: () => 0,
    activeTaskCount: () => 0,
  };
  const transcript = {
    listedSummary: (id: string) => model.listedSessionSummary(id),
    listSessions: () => model.listSessions(),
    knownProjectPaths: () => new Set([projectPath]),
    transcriptFile: (id: string) => model.sessionFilePath(id),
  };

  let deliverGate: Deferred | null = null;
  const deliverCalls: string[] = [];
  const notified: string[] = [];
  const hub = new Hub(runManager as never, transcript as never, promptStore);
  unreadTail.initUnreadTail({
    hasTailWatchers: (id) => hub.tailWatcherCount(id) > 0,
    hasCoveredViewer: (id, order) => hub.hasCoveredViewer(id, order),
    deliverExposure: async (id, exposureOptions) => {
      deliverCalls.push(id);
      if (deliverGate && !exposureOptions.forceSkip) await deliverGate.promise;
      await hub.deliverExposure(id, exposureOptions);
    },
    notifyChanged: (id) => {
      notified.push(id);
      hub.notifySessionsChanged([id]);
    },
  });
  hub.setTailWatcherIdleListener(unreadTail.noteTailWatchersIdle);

  const waitFor = async (predicate: () => boolean, timeoutMs = 10_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error('condition not met in time');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  let clientSeq = 0;
  const addClient = (clientOptions: ClientOptions = {}): FakeClient => {
    clientSeq += 1;
    const sent: Array<Record<string, unknown>> = [];
    let closed = false;
    const ws = {
      readyState: WebSocket.OPEN as number,
      bufferedAmount: 0,
      send: (payload: string) => {
        sent.push(JSON.parse(payload) as Record<string, unknown>);
      },
      close: () => {
        closed = true;
        ws.readyState = WebSocket.CLOSED;
      },
      terminate: () => {
        closed = true;
        ws.readyState = WebSocket.CLOSED;
      },
    };
    const record = connections.openConnection({
      kind: 'chat',
      deviceId: `dev-tail-${clientSeq}`,
      address: '127.0.0.1',
      local: true,
      userAgent: null,
    });
    if (clientOptions.visible === false) connections.setConnectionVisible(record, false);
    if (clientOptions.viewing !== undefined) connections.setConnectionViewing(record, clientOptions.viewing);
    const clientState: FakeClientState = {
      lastSeen: Date.now(),
      record,
      viewingOnly: clientOptions.viewOnly === true,
      ownedRuns: new Set<string>(),
      capabilities: new Set(clientOptions.capabilities ?? ['resync', 'frame_chunks', 'session_tail']),
      ...(clientOptions.watchIds
        ? {
            watch: {
              ids: [...clientOptions.watchIds],
              acceptMetadataPartial: true,
              window: { limit: 80, maxBytes: 128 * 1024 },
              known: new Map(),
              generation: 1,
              lastViewingId: clientOptions.viewing ?? null,
              sent: new Map<string, string>(),
              pending: new Map<string, unknown>(),
              pendingBytes: 0,
              flushTimer: null,
              sentStates: new Map(),
              pendingStates: new Map(),
              inflight: new Map(),
              nextToken: 1,
              activeSlot: null,
              bgSlots: new Set<number>(),
              bgQueue: [],
            },
          }
        : {}),
    };
    (hub as unknown as { clients: Map<unknown, unknown> }).clients.set(ws, clientState);
    return {
      ws,
      sent,
      state: clientState,
      deliver: (message: Record<string, unknown>) =>
        (hub as unknown as { onMessage: (target: unknown, payload: unknown) => Promise<void> }).onMessage(ws, message),
      get closed() {
        return closed;
      },
    };
  };

  const deferred = (): Deferred => {
    let release: () => void = () => {};
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { promise, release };
  };

  const tailMessages = (sent: Array<Record<string, unknown>>) =>
    sent.filter(
      (frame) =>
        frame.type === 'session_tail' || frame.type === 'session_tail_skip' || frame.type === 'session_tail_ack',
    );

  readModel.startReadModel({ notifySessionsChanged: () => {} });
  await waitFor(() => {
    const status = readModel.readModelStatus();
    return status.ready && !status.building && !status.textBuilding;
  }, 30_000);
  await waitFor(() =>
    options.sessions.every((id) => {
      const session = model.getSnapshot().sessions.get(id);
      return Boolean(session?.tail) && readModel.readModelTail(id) !== null;
    }),
  );

  return {
    root,
    projectPath,
    readModel,
    model,
    state,
    connections,
    unreadTail,
    hub,
    deliverCalls,
    notified,
    setDeliverGate: (gate) => {
      deliverGate = gate;
    },
    deferred,
    addClient,
    dropClient: (client) => {
      (hub as unknown as { dropClient: (target: unknown) => void }).dropClient(client.ws);
    },
    pushWatchedTails: (ids) => {
      (hub as unknown as { pushWatchedTails: (targets: string[]) => void }).pushWatchedTails(ids);
      return Promise.resolve();
    },
    waitFor,
    tailMessages,
    close: async () => {
      deliverGate?.release();
      deliverGate = null;
      hub.close();
      await readModel.shutdownReadModel();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}
