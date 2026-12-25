import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-unread-tail-redesign-'));
const projectsDir = path.join(root, 'claude', 'projects');
const projectPath = path.join(root, 'proj-a');
const configFile = path.join(root, 'config.json');
const stateDir = path.join(root, 'state');
const dataDir = path.join(root, 'data');
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_DATA_DIR = dataDir;
process.env.HERMIT_CONFIG_FILE = configFile;
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
fs.mkdirSync(projectsDir, { recursive: true });
fs.mkdirSync(projectPath, { recursive: true });
fs.mkdirSync(stateDir, { recursive: true });
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(
  configFile,
  JSON.stringify({
    projects: [{ path: projectPath, name: 'A', addedAt: '2026-01-01T00:00:00.000Z' }],
    projectVisibility: 'manual',
    hiddenProjects: [],
  }),
);

const readModel = await import('../read-model/index.js');
await import('../claude/backend.js');
const model = await import('../read-model/model.js');
const { READ_MODEL_DB_FILE } = await import('../read-model/store.js');
const { READ_MODEL_FILE } = await import('../read-model/persist.js');
const appState = await import('./app-state.js');
const unreadTail = await import('./unread-tail.js');

const delivered: Array<{ id: string; options: { releaseOrder: unknown; forceSkip?: boolean } }> = [];
const watchers = new Set<string>();
unreadTail.initUnreadTail({
  hasTailWatchers: (id) => watchers.has(id),
  hasCoveredViewer: () => false,
  deliverExposure: async (id, options) => {
    delivered.push({ id, options });
  },
  notifyChanged: () => {},
});

function removeStoreFiles(): void {
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${READ_MODEL_DB_FILE}${suffix}`, { force: true });
}

function writeTranscript(id: string, turns: number): { file: string; turnIds: string[] } {
  const dir = path.join(projectsDir, '-tmp-a');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.jsonl`);
  const rows: unknown[] = [];
  const turnIds: string[] = [];
  let parent: string | null = null;
  for (let i = 0; i < turns; i += 1) {
    const u = `${id.slice(0, 8)}-${String(i).padStart(4, '0')}-${'a'.repeat(64)}`;
    const a = `assistant-${i}`;
    turnIds.push(u);
    rows.push({
      type: 'user',
      sessionId: id,
      cwd: projectPath,
      uuid: u,
      ...(parent ? { parentUuid: parent } : {}),
      timestamp: `2026-01-01T00:${String(Math.floor(i / 60) % 60).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
      message: { role: 'user', content: `question ${i}` },
    });
    rows.push({
      type: 'assistant',
      sessionId: id,
      cwd: projectPath,
      uuid: a,
      parentUuid: u,
      timestamp: `2026-01-01T01:${String(Math.floor(i / 60) % 60).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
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
  return { file, turnIds };
}

async function waitFor(predicate: () => boolean, timeoutMs = 20_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`${label} not met in time`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function freshCorpus(): Promise<void> {
  await readModel.shutdownReadModel();
  readModel.__resetReadModelForTests();
  appState.__resetAppStateForTests();
  removeStoreFiles();
  fs.rmSync(READ_MODEL_FILE, { force: true });
  fs.rmSync(projectsDir, { recursive: true, force: true });
  fs.mkdirSync(projectsDir, { recursive: true });
  delivered.length = 0;
  watchers.clear();
}

async function waitReady(): Promise<void> {
  await waitFor(
    () => {
      const status = readModel.readModelStatus();
      return status.ready && !status.building && !status.textBuilding;
    },
    30_000,
    'read model ready',
  );
}

async function waitTail(id: string): Promise<void> {
  await waitFor(() => Boolean(model.getSnapshot().sessions.get(id)?.tail), 30_000, `tail ${id}`);
}

test.after(async () => {
  await readModel.shutdownReadModel();
  fs.rmSync(root, { recursive: true, force: true });
});

test('P1-2: long-history rewind clears exposed unread by verified digest absence', async () => {
  await freshCorpus();
  const id = 'unread-rewind';
  const { turnIds } = writeTranscript(id, 500);
  readModel.startReadModel({ notifySessionsChanged: () => {} });
  try {
    await waitReady();
    await waitTail(id);
    const view = readModel.readModelTail(id);
    assert.ok(view);
    const tail = view.tail as unknown as Record<string, unknown>;
    assert.equal('turnIds' in tail, false);
    assert.equal(typeof tail.turnIdDigests, 'string');
    assert.ok((tail.turnIdDigests as string).length > 0);
    assert.equal(tail.turnIdsComplete, true);
    assert.equal(tail.metadataPartial, true);
    const fitted = (tail.turns as Array<{ id: string }> | undefined) ?? [];
    const omitted = tail.metadataOmitted as { turns?: number } | undefined;
    assert.ok((omitted?.turns ?? 0) > 0);
    const target = turnIds[turnIds.length - 1]!;
    assert.ok(
      fitted.some((turn) => turn.id === target),
      'fixture keeps the newest turn in fitted metadata',
    );

    await appState.setUnread(id, true, {
      contentOrder: view.contentOrder,
      turnId: target,
      unreadEpoch: view.contentOrder.epoch,
    });
    // Rewind the active branch: the last turn disappears from the transcript.
    writeTranscript(id, 450);
    const updated = await readModel.ensureModelTail(id);
    assert.deepEqual(updated, { status: 'ready' });
    await waitFor(() => appState.getSessionState(id).unreadAt === undefined, 5000, 'rewound unread clear');
    const state = appState.getSessionState(id);
    assert.equal(state.unreadTurnId, undefined);
    assert.equal(state.unreadContentOrder, undefined);
    const after = readModel.readModelTail(id);
    assert.ok(after);
    assert.ok((after.tail.turns?.length ?? 0) < 450);
    assert.equal((after.tail as unknown as Record<string, unknown>).metadataPartial, true);
  } finally {
    await readModel.shutdownReadModel();
  }
});

test('P1-2: pending target omitted by 48 KiB metadata fit settles immediately when the digest matches', async () => {
  await freshCorpus();
  const id = 'unread-pending-digest';
  const { turnIds } = writeTranscript(id, 500);
  readModel.startReadModel({ notifySessionsChanged: () => {} });
  try {
    await waitReady();
    await waitTail(id);
    const view = readModel.readModelTail(id);
    assert.ok(view);
    const tail = view.tail as unknown as Record<string, unknown>;
    assert.equal('turnIds' in tail, false);
    assert.equal(typeof tail.turnIdDigests, 'string');
    assert.equal(tail.turnIdsComplete, true);
    assert.equal(tail.metadataPartial, true);
    const fitted = (tail.turns as Array<{ id: string }> | undefined) ?? [];
    const target = turnIds[0]!;
    assert.ok(!fitted.some((turn) => turn.id === target), 'fixture omits the oldest turn from fitted metadata');
    assert.ok(((tail.metadataOmitted as { turns?: number } | undefined)?.turns ?? 0) > 0);

    watchers.add(id);
    await appState.markUnreadPending(id, {
      targetContentOrder: view.contentOrder,
      targetTurnId: target,
    });
    assert.ok(appState.getSessionState(id).unreadPending);

    const started = Date.now();
    writeTranscript(id, 501);
    const updated = await readModel.ensureModelTail(id);
    assert.deepEqual(updated, { status: 'ready' });
    await waitFor(
      () => {
        const state = appState.getSessionState(id);
        return state.unreadPending === undefined && state.unreadAt !== undefined;
      },
      2500,
      'digest-backed pending settle',
    );
    assert.ok(Date.now() - started < 2500, 'settled before the 5s tail deadline');
    assert.ok(delivered.some((entry) => entry.id === id && entry.options.forceSkip !== true));
    assert.equal(appState.getSessionState(id).unreadTurnId, target);
  } finally {
    await readModel.shutdownReadModel();
  }
});

test('P1-2: restart reconciliation uses the persisted projection digest for present and missing pending targets', async () => {
  await freshCorpus();
  const hitId = 'unread-restart-hit';
  const missId = 'unread-restart-miss';
  const hit = writeTranscript(hitId, 500);
  writeTranscript(missId, 500);
  readModel.startReadModel({ notifySessionsChanged: () => {} });
  try {
    await waitReady();
    await waitTail(hitId);
    await waitTail(missId);
    const hitView = readModel.readModelTail(hitId);
    const missView = readModel.readModelTail(missId);
    assert.ok(hitView);
    assert.ok(missView);
    for (const view of [hitView, missView]) {
      const tail = view.tail as unknown as Record<string, unknown>;
      assert.equal('turnIds' in tail, false);
      assert.equal(typeof tail.turnIdDigests, 'string');
      assert.equal(tail.turnIdsComplete, true);
      assert.equal(tail.metadataPartial, true);
    }
    const hitTail = hitView.tail as unknown as Record<string, unknown>;
    const hitFitted = (hitTail.turns as Array<{ id: string }> | undefined) ?? [];
    const hitTarget = hit.turnIds[0]!;
    assert.ok(!hitFitted.some((turn) => turn.id === hitTarget));
    await appState.markUnreadPending(hitId, {
      targetContentOrder: hitView.contentOrder,
      targetTurnId: hitTarget,
    });
    await appState.markUnreadPending(missId, {
      targetContentOrder: missView.contentOrder,
      targetTurnId: 'missing-turn-id',
    });
    await readModel.__flushReadModelPersistForTests();

    await readModel.shutdownReadModel();
    readModel.__resetReadModelForTests();
    delivered.length = 0;
    readModel.startReadModel({ notifySessionsChanged: () => {} });
    await waitReady();
    await waitFor(
      () => Boolean(readModel.readModelTail(hitId)) && Boolean(readModel.readModelTail(missId)),
      10_000,
      'restored tails',
    );
    const started = Date.now();
    await unreadTail.reconcileUnreadOnStartup();
    await waitFor(
      () => {
        const hitState = appState.getSessionState(hitId);
        const missState = appState.getSessionState(missId);
        return (
          hitState.unreadPending === undefined &&
          hitState.unreadAt !== undefined &&
          missState.unreadPending === undefined &&
          missState.unreadAt === undefined
        );
      },
      2500,
      'reconciled pending states',
    );
    assert.ok(Date.now() - started < 2500);
    assert.ok(delivered.some((entry) => entry.id === hitId && entry.options.forceSkip !== true));
    assert.ok(!delivered.some((entry) => entry.id === missId));
    assert.equal(appState.getSessionState(hitId).unreadTurnId, hitTarget);
  } finally {
    await readModel.shutdownReadModel();
  }
});
