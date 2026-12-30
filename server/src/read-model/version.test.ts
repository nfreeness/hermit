import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import type { SessionSummary } from '@hermit/protocol';

/**
 * Parser-version invalidation across restarts:
 * - v7/v9/v10 projections load as stale entries and rebuild once, replacing
 *   old units and never carrying old text into a summary-only parse.
 * - v11 invalidates only the backend whose parser version changed.
 * - an unknown projection version is a full rebuild.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-read-model-version-'));
const projectsDir = path.join(root, 'claude', 'projects');
const projectA = path.join(root, 'proj-a');
const projectB = path.join(root, 'proj-b');
const codexProject = path.join(root, 'proj-codex');
const configFile = path.join(root, 'config.json');
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.HERMIT_CONFIG_FILE = configFile;
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
process.env.CODEX_HOME = path.join(root, 'codex');
for (const dir of [projectsDir, projectA, projectB, codexProject, path.join(root, 'state')]) {
  fs.mkdirSync(dir, { recursive: true });
}

const { __resetReadModelForTests, shutdownReadModel, startReadModel, readModelStatus } = await import('./index.js');
// The read model scans through the registry; register both backends.
await import('../claude/backend.js');
await import('../codex/backend.js');
const { getSnapshot } = await import('./model.js');
const { READ_MODEL_FILE, buildPersisted, savePersisted } = await import('./persist.js');
const { READ_MODEL_DB_FILE } = await import('./store.js');
const removeStoreFiles = () => {
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${READ_MODEL_DB_FILE}${suffix}`, { force: true });
};

test.after(async () => {
  await shutdownReadModel();
  fs.rmSync(root, { recursive: true, force: true });
});

function writeConfig(hidden: string[] = []): void {
  fs.writeFileSync(
    configFile,
    JSON.stringify({
      projects: [projectA, projectB, codexProject].map((dir) => ({
        path: dir,
        name: path.basename(dir),
        addedAt: '2026-01-01T00:00:00.000Z',
      })),
      projectVisibility: 'manual',
      hiddenProjects: hidden,
    }),
  );
}

function claudeTranscript(dir: string, id: string, cwd: string, text: string): string {
  const target = path.join(projectsDir, dir);
  fs.mkdirSync(target, { recursive: true });
  const file = path.join(target, `${id}.jsonl`);
  const rows = [
    {
      type: 'user',
      sessionId: id,
      cwd,
      uuid: 'u1',
      timestamp: '2026-10-31T10:00:00.000Z',
      message: { role: 'user', content: text },
    },
    {
      type: 'assistant',
      sessionId: id,
      cwd,
      uuid: 'a1',
      parentUuid: 'u1',
      timestamp: '2026-10-31T10:00:05.000Z',
      message: { id: 'msg_1', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'ok' }] },
    },
  ];
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return file;
}

function codexTranscript(id: string, text: string): string {
  const day = path.join(process.env.CODEX_HOME as string, 'sessions', '2026', '01', '02');
  fs.mkdirSync(day, { recursive: true });
  const file = path.join(day, `rollout-2026-01-02T03-04-05-${id}.jsonl`);
  const rows = [
    {
      timestamp: '2026-01-02T03:04:05.000Z',
      type: 'session_meta',
      payload: {
        id: randomUUID(),
        cwd: codexProject,
        timestamp: '2026-01-02T03:04:05.000Z',
        cli_version: '0.172.0',
        originator: 'cli',
        model_provider: 'provider',
        base_instructions: { text: 'be helpful' },
      },
    },
    {
      timestamp: '2026-01-02T03:04:06.000Z',
      type: 'turn_context',
      payload: {
        turn_id: 'turn-1',
        cwd: codexProject,
        model: 'gpt-test',
        approval_policy: 'on-request',
        sandbox_policy: { mode: 'workspace-write' },
      },
    },
    {
      timestamp: '2026-01-02T03:04:06.000Z',
      type: 'event_msg',
      payload: { type: 'task_started', turn_id: 'turn-1', started_at: 1767323046, model_context_window: 200_000 },
    },
    {
      timestamp: '2026-01-02T03:04:07.000Z',
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        thread_id: 'thread-1',
        turn_id: 'turn-1',
        item: { type: 'UserMessage', id: 'item-user', content: [{ type: 'text', text }] },
      },
    },
    {
      timestamp: '2026-01-02T03:04:08.000Z',
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        thread_id: 'thread-1',
        turn_id: 'turn-1',
        item: { type: 'AgentMessage', id: 'item-agent', text: '好的' },
      },
    },
    {
      timestamp: '2026-01-02T03:04:13.000Z',
      type: 'event_msg',
      payload: { type: 'task_complete', turn_id: 'turn-1', last_agent_message: 'done', duration_ms: 1234 },
    },
  ];
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return file;
}

function seededSummary(id: string, dir: string): SessionSummary {
  return {
    id,
    projectId: 'p',
    projectPath: dir,
    title: 'SEEDED',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    messageCount: 99,
    model: null,
    permissionMode: null,
    costUsd: null,
    size: 1,
    goal: null,
    context: null,
  };
}

function seededSession(
  id: string,
  backend: 'claude-code' | 'codex',
  file: string,
  dir: string,
  parserVersion: number,
  staleText: string,
) {
  const stat = fs.statSync(file);
  return {
    id,
    backend,
    parserVersion,
    file,
    key: `${stat.mtimeMs}:${stat.size}`,
    summary: seededSummary(id, dir),
    substantive: true,
    units: [
      {
        id: 'user:u1',
        itemId: 'u1',
        role: 'user' as const,
        timestamp: null,
        text: staleText,
      },
    ],
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function waitReady(): Promise<void> {
  await waitFor(() => {
    const status = readModelStatus();
    return status.ready && !status.building && !status.textBuilding;
  });
}

async function freshCorpus(): Promise<void> {
  await shutdownReadModel();
  __resetReadModelForTests();
  fs.rmSync(READ_MODEL_FILE, { force: true });
  removeStoreFiles();
  fs.rmSync(projectsDir, { recursive: true, force: true });
  fs.mkdirSync(projectsDir, { recursive: true });
  fs.rmSync(process.env.CODEX_HOME as string, { recursive: true, force: true });
  fs.mkdirSync(process.env.CODEX_HOME as string, { recursive: true });
}

test('v7 and v9 projections rebuild every row and replace old units', async () => {
  for (const version of [7, 9]) {
    await freshCorpus();
    writeConfig([projectB]);
    const visibleId = `visible-${version}`;
    const hiddenId = `hidden-${version}`;
    const visibleFile = claudeTranscript('proj-a', visibleId, projectA, 'visible fresh words');
    const hiddenFile = claudeTranscript('proj-b', hiddenId, projectB, 'hidden fresh words');
    const snapshot = {
      sessions: new Map([
        [visibleId, seededSession(visibleId, 'claude-code', visibleFile, projectA, 1, 'STALE visible text')],
        [hiddenId, seededSession(hiddenId, 'claude-code', hiddenFile, projectB, 1, 'STALE hidden text')],
      ]),
      discoveredPaths: new Set([projectA, projectB]),
      builtAt: null,
    };
    const payload = buildPersisted(snapshot);
    const oldSessions = Object.fromEntries(
      Object.entries(payload.sessions).map(([id, session]) => {
        const { parserVersion: _parserVersion, ...rest } = session;
        return [id, rest];
      }),
    );
    fs.mkdirSync(path.dirname(READ_MODEL_FILE), { recursive: true });
    fs.writeFileSync(READ_MODEL_FILE, JSON.stringify({ ...payload, version, sessions: oldSessions }));

    startReadModel({ notifySessionsChanged: () => {} });
    await waitReady();
    await waitFor(() => {
      const visible = getSnapshot().sessions.get(visibleId);
      const hidden = getSnapshot().sessions.get(hiddenId);
      return visible?.parserVersion === 4 && hidden?.parserVersion === 4;
    });

    const visible = getSnapshot().sessions.get(visibleId);
    const hidden = getSnapshot().sessions.get(hiddenId);
    assert.ok(visible);
    assert.ok(hidden);
    assert.equal(visible.summary.title, 'visible fresh words');
    assert.equal(hidden.summary.title, 'hidden fresh words');
    assert.equal(visible.summary.messageCount, 2);
    assert.equal(hidden.summary.messageCount, 2);
    assert.ok(visible.units?.some((unit) => unit.text.includes('visible fresh words')));
    assert.equal(
      visible.units?.some((unit) => unit.text.includes('STALE')),
      false,
    );
    assert.equal(hidden.units, undefined);
  }
});

test('v11 invalidates only the backend whose parser version changed', async () => {
  await freshCorpus();
  writeConfig();
  const claudeId = 'claude-fresh';
  const codexId = randomUUID();
  const claudeFile = claudeTranscript('proj-a', claudeId, projectA, 'claude fresh words');
  const codexFile = codexTranscript(codexId, 'codex fresh words');
  const snapshot = {
    sessions: new Map([
      [claudeId, seededSession(claudeId, 'claude-code', claudeFile, projectA, 4, 'FRESH claude units')],
      // Codex is on parser version 4 now; a row written by version 2 is stale.
      [codexId, seededSession(codexId, 'codex', codexFile, codexProject, 2, 'STALE codex units')],
    ]),
    discoveredPaths: new Set([projectA, codexProject]),
    builtAt: null,
  };
  const payload = buildPersisted(snapshot);
  fs.mkdirSync(path.dirname(READ_MODEL_FILE), { recursive: true });
  assert.equal(await savePersisted(payload), true);

  startReadModel({ notifySessionsChanged: () => {} });
  await waitReady();
  await waitFor(() => {
    const codex = getSnapshot().sessions.get(codexId);
    return codex?.parserVersion === 4 && codex.summary.title === 'codex fresh words';
  });

  const claude = getSnapshot().sessions.get(claudeId);
  const codex = getSnapshot().sessions.get(codexId);
  assert.ok(claude);
  assert.ok(codex);
  // Claude's projection was fresh: its summary and units were not reparsed.
  assert.equal(claude.summary.title, 'SEEDED');
  assert.equal(claude.summary.messageCount, 99);
  assert.equal(claude.units?.[0]?.text, 'FRESH claude units');
  assert.equal(codex.parserVersion, 4);
  assert.equal(codex.summary.messageCount, 2);
  assert.ok(codex.units?.some((unit) => unit.text.includes('codex fresh words')));
  assert.equal(
    codex.units?.some((unit) => unit.text.includes('STALE')),
    false,
  );
});

test('a v10 projection loads as stale entries and rebuilds both backends once', async () => {
  await freshCorpus();
  writeConfig();
  const claudeId = 'claude-v10';
  const codexId = randomUUID();
  const claudeFile = claudeTranscript('proj-a', claudeId, projectA, 'v10 claude fresh');
  const codexFile = codexTranscript(codexId, 'v10 codex fresh');
  const snapshot = {
    sessions: new Map([
      [claudeId, seededSession(claudeId, 'claude-code', claudeFile, projectA, 2, 'STALE v10 claude')],
      [codexId, seededSession(codexId, 'codex', codexFile, codexProject, 3, 'STALE v10 codex')],
    ]),
    discoveredPaths: new Set([projectA, codexProject]),
    builtAt: null,
  };
  const payload = buildPersisted(snapshot);
  fs.mkdirSync(path.dirname(READ_MODEL_FILE), { recursive: true });
  fs.writeFileSync(READ_MODEL_FILE, JSON.stringify({ ...payload, version: 10 }));

  startReadModel({ notifySessionsChanged: () => {} });
  await waitReady();
  await waitFor(() => {
    const claude = getSnapshot().sessions.get(claudeId);
    const codex = getSnapshot().sessions.get(codexId);
    return (
      claude?.parserVersion === 4 &&
      claude.summary.title === 'v10 claude fresh' &&
      codex?.parserVersion === 4 &&
      codex.summary.title === 'v10 codex fresh'
    );
  });
});

test('an unknown projection version triggers a full rebuild', async () => {
  await freshCorpus();
  writeConfig();
  const claudeId = 'rebuild-claude';
  const codexId = randomUUID();
  const claudeFile = claudeTranscript('proj-a', claudeId, projectA, 'rebuilt claude words');
  codexTranscript(codexId, 'rebuilt codex words');
  const snapshot = {
    sessions: new Map([[claudeId, seededSession(claudeId, 'claude-code', claudeFile, projectA, 1, 'OLD')]]),
    discoveredPaths: new Set([projectA]),
    builtAt: null,
  };
  const payload = buildPersisted(snapshot);
  fs.mkdirSync(path.dirname(READ_MODEL_FILE), { recursive: true });
  fs.writeFileSync(READ_MODEL_FILE, JSON.stringify({ ...payload, version: 8 }));

  startReadModel({ notifySessionsChanged: () => {} });
  await waitReady();
  await waitFor(() => {
    const claude = getSnapshot().sessions.get(claudeId);
    const codex = getSnapshot().sessions.get(codexId);
    return claude?.summary.title === 'rebuilt claude words' && codex?.summary.title === 'rebuilt codex words';
  });
  assert.equal(getSnapshot().sessions.get(claudeId)?.parserVersion, 4);
  assert.equal(getSnapshot().sessions.get(codexId)?.parserVersion, 4);
});
