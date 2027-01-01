import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import type { SessionActivity, SessionSummary } from '@hermit/protocol';

/**
 * State writes resolve the raw transcript summary once, commit app-state, and
 * merge the fresh dynamic snapshot for the response. These tests compare the
 * response contract in no-pool, pool projection-hit and pool projection-miss
 * modes, in both set and clear directions, without a second transcript read.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-state-write-responses-'));
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.HERMIT_CONFIG_FILE = path.join(root, 'config.json');
process.env.HERMIT_DATA_DIR = path.join(root, 'data');
process.env.HERMIT_TOKEN = 'test-satw-rspn-0001';
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude-config');
fs.mkdirSync(process.env.HERMIT_STATE_DIR, { recursive: true });
fs.mkdirSync(process.env.HERMIT_DATA_DIR, { recursive: true });
fs.mkdirSync(path.join(process.env.CLAUDE_CONFIG_DIR, 'sessions'), { recursive: true });
fs.writeFileSync(
  process.env.HERMIT_CONFIG_FILE,
  JSON.stringify({ projects: [], projectVisibility: 'all', hiddenProjects: [] }),
);

const { apiRouter } = await import('./api.js');
const { PromptStore } = await import('../agent/system-prompts.js');
const { projectIdFor } = await import('../claude/project-id.js');
const { externalSessionsFresh } = await import('../claude/session-registry.js');
const { clearUnreadIfMatches, getSessionState, setSessionBackend, setUnread } = await import('../state/app-state.js');
await import('../claude/backend.js');
await import('../codex/backend.js');
const prompts = new PromptStore();

const PROJECT = '/repo/state-write';
const activity: SessionActivity = { kind: 'tool', name: 'Bash', input: { description: 'run tests' } };

function baseSummary(id: string): SessionSummary {
  return {
    id,
    projectId: projectIdFor(PROJECT),
    projectPath: PROJECT,
    backend: 'claude-code',
    title: `title ${id}`,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:01:00.000Z',
    messageCount: 2,
    model: null,
    permissionMode: 'default',
    planBaseMode: null,
    bypassAvailable: false,
    activity,
    costUsd: null,
    size: 100,
    // Stale state-derived keys on a raw base must not survive the merge in a
    // clear direction (or when state never set them at all).
    pinnedAt: '2000-01-01T00:00:00.000Z',
    archivedAt: '2000-01-01T00:00:00.000Z',
    unreadAt: '2000-01-01T00:00:00.000Z',
    waitingEpisode: 'stale-episode',
    waitingAcked: true,
    effort: 'low',
    preferredEffort: 'low',
    fastMode: true,
    preferredFastMode: true,
    ultracode: true,
    preferredUltracode: true,
    backgroundOwned: true,
  };
}

const STATE_DERIVED_CLEARED = [
  'pinnedAt',
  'archivedAt',
  'unreadAt',
  'waitingEpisode',
  'waitingAcked',
  'effort',
  'preferredEffort',
  'fastMode',
  'preferredFastMode',
  'ultracode',
  'preferredUltracode',
  'backgroundOwned',
] as const;

function assertParserAndActivityKept(session: Record<string, unknown>, id: string): void {
  assert.equal(session.id, id);
  assert.equal(session.permissionMode, 'default');
  assert.equal(session.planBaseMode, null, 'planBaseMode key stays present');
  assert.equal(Object.hasOwn(session, 'planBaseMode'), true);
  assert.equal(session.bypassAvailable, false);
  assert.deepEqual(session.activity, activity);
}

function assertAbsent(session: Record<string, unknown>, keys: readonly string[]): void {
  for (const key of keys) {
    assert.equal(Object.hasOwn(session, key), false, `${key} must be absent`);
  }
}

interface Mode {
  name: string;
  createDeps: () => {
    deps: Record<string, unknown>;
    counters: { getSession: number; listed: number; meta: number; notify: number };
  };
}

const rows = new Map<string, SessionSummary>();
const files = new Map<string, string>();
const metaSummaries = new Map<string, SessionSummary>();

const modes: Mode[] = [
  {
    name: 'nopool',
    createDeps: () => {
      const counters = { getSession: 0, listed: 0, meta: 0, notify: 0 };
      return {
        counters,
        deps: {
          runManager: {
            isWorking: () => false,
            isRunning: () => false,
            runStartedAt: () => null,
            taskSnapshot: () => null,
            sessionActivity: () => null,
          },
          transcript: {
            listSessions: () => [...rows.values()],
            listedSummary: (id: string) => {
              counters.listed += 1;
              return rows.get(id) ?? null;
            },
            getSession: (id: string) => {
              counters.getSession += 1;
              const summary = rows.get(id);
              return summary ? { summary, items: [], turns: [] } : null;
            },
            transcriptFile: (id: string) => files.get(id) ?? null,
            hasSession: (id: string) => files.has(id) || rows.has(id),
            listProjects: () => [],
            sessionsForProject: () => [],
            projectIdFor,
            projectPathFromId: () => null,
            knownProjectPaths: () => new Set(),
          },
          prompts,
          broadcast: () => {},
          notifySessionsChanged: () => {
            counters.notify += 1;
          },
          runtime: {},
          rotateAccessToken: async () => ({ token: '' }),
          revokeDevice: () => null,
          refreshPublicMode: async () => {},
        },
      };
    },
  },
  {
    name: 'poolhit',
    createDeps: () => {
      const counters = { getSession: 0, listed: 0, meta: 0, notify: 0 };
      return {
        counters,
        deps: {
          runManager: {
            isWorking: () => false,
            isRunning: () => false,
            runStartedAt: () => null,
            taskSnapshot: () => null,
            sessionActivity: () => null,
          },
          transcript: {
            listSessions: () => [...rows.values()],
            listedSummary: (id: string) => {
              counters.listed += 1;
              return rows.get(id) ?? null;
            },
            getSession: () => {
              counters.getSession += 1;
              throw new Error('no main-thread parse in pooled mode');
            },
            transcriptFile: (id: string) => files.get(id) ?? null,
            hasSession: (id: string) => files.has(id) || rows.has(id),
            listProjects: () => [],
            sessionsForProject: () => [],
            projectIdFor,
            projectPathFromId: () => null,
            knownProjectPaths: () => new Set(),
          },
          prompts,
          broadcast: () => {},
          notifySessionsChanged: () => {
            counters.notify += 1;
          },
          runtime: {},
          rotateAccessToken: async () => ({ token: '' }),
          revokeDevice: () => null,
          refreshPublicMode: async () => {},
          interactivePool: {
            meta: async (input: { sessionId: string }) => {
              counters.meta += 1;
              const summary = metaSummaries.get(input.sessionId) ?? null;
              return summary ? { summary } : null;
            },
          },
        },
      };
    },
  },
  {
    name: 'poolmiss',
    createDeps: () => {
      const counters = { getSession: 0, listed: 0, meta: 0, notify: 0 };
      return {
        counters,
        deps: {
          runManager: {
            isWorking: () => false,
            isRunning: () => false,
            runStartedAt: () => null,
            taskSnapshot: () => null,
            sessionActivity: () => null,
          },
          transcript: {
            listSessions: () => [...rows.values()],
            listedSummary: () => {
              counters.listed += 1;
              return null;
            },
            getSession: () => {
              counters.getSession += 1;
              throw new Error('no main-thread parse in pooled mode');
            },
            transcriptFile: (id: string) => files.get(id) ?? null,
            hasSession: (id: string) => files.has(id) || rows.has(id),
            listProjects: () => [],
            sessionsForProject: () => [],
            projectIdFor,
            projectPathFromId: () => null,
            knownProjectPaths: () => new Set(),
          },
          prompts,
          broadcast: () => {},
          notifySessionsChanged: () => {
            counters.notify += 1;
          },
          runtime: {},
          rotateAccessToken: async () => ({ token: '' }),
          revokeDevice: () => null,
          refreshPublicMode: async () => {},
          interactivePool: {
            meta: async (input: { sessionId: string }) => {
              counters.meta += 1;
              const summary = metaSummaries.get(input.sessionId) ?? null;
              return summary ? { summary } : null;
            },
          },
        },
      };
    },
  },
];

async function startApp(deps: Record<string, unknown>): Promise<{ base: string; close: () => Promise<void> }> {
  const app = express();
  app.use(express.json());
  app.use('/api', apiRouter(deps as never));
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  return { base, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

function writeRegistryRow(sessionId: string): void {
  const now = Date.now();
  fs.writeFileSync(
    path.join(process.env.CLAUDE_CONFIG_DIR!, 'sessions', `${sessionId}.json`),
    JSON.stringify({
      sessionId,
      cwd: '/repo/external',
      pid: process.ppid,
      status: 'waiting',
      entrypoint: 'cli',
      kind: 'interactive',
      waitingFor: 'permission prompt',
      startedAt: now - 60_000,
      updatedAt: now,
      statusUpdatedAt: 1_700_000_000_000,
    }),
  );
}

test.after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

for (const mode of modes) {
  test(`state writes return fresh merged summaries in ${mode.name} mode`, async () => {
    const { deps, counters } = mode.createDeps();
    const app = await startApp(deps);
    const id = (suffix: string) => `${mode.name}-${suffix}`;
    const seed = (suffix: string, summary = baseSummary(id(suffix))): string => {
      const sessionId = id(suffix);
      rows.set(sessionId, summary);
      files.set(sessionId, path.join(root, `${sessionId}.jsonl`));
      metaSummaries.set(sessionId, summary);
      return sessionId;
    };
    const post = async (
      sessionId: string,
      action: string,
      body: Record<string, unknown>,
    ): Promise<{ status: number; body: Record<string, unknown>; getDelta: number; metaDelta: number }> => {
      const beforeGet = counters.getSession;
      const beforeMeta = counters.meta;
      const response = await fetch(`${app.base}/sessions/${sessionId}/${action}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return {
        status: response.status,
        body: (await response.json()) as Record<string, unknown>,
        getDelta: counters.getSession - beforeGet,
        metaDelta: counters.meta - beforeMeta,
      };
    };
    const expectedReads =
      mode.name === 'nopool'
        ? { get: 1, meta: 0 }
        : mode.name === 'poolhit'
          ? { get: 0, meta: 0 }
          : { get: 0, meta: 1 };
    const assertOneRead = (result: { getDelta: number; metaDelta: number }, label: string): void => {
      assert.equal(result.getDelta, expectedReads.get, `${label} getSession reads`);
      assert.equal(result.metaDelta, expectedReads.meta, `${label} meta reads`);
    };

    try {
      // pin true -> false; parser mode/activity keys survive, stale state keys clear.
      const pinId = seed('pin');
      const pinned = await post(pinId, 'pin', { pinned: true });
      assert.equal(pinned.status, 200);
      assertOneRead(pinned, 'pin true');
      const pinnedSession = pinned.body.session as Record<string, unknown>;
      assert.ok(pinnedSession.pinnedAt);
      assertAbsent(
        pinnedSession,
        STATE_DERIVED_CLEARED.filter((key) => key !== 'pinnedAt'),
      );
      assertParserAndActivityKept(pinnedSession, pinId);

      const unpinned = await post(pinId, 'pin', { pinned: false });
      assert.equal(unpinned.status, 200);
      assertOneRead(unpinned, 'pin false');
      const unpinnedSession = unpinned.body.session as Record<string, unknown>;
      assertAbsent(unpinnedSession, STATE_DERIVED_CLEARED);
      assertParserAndActivityKept(unpinnedSession, pinId);

      // unread: set, no-op, mismatched at, matched at, manual clear.
      const unreadId = seed('unread');
      const marked = await post(unreadId, 'unread', { unread: true });
      assert.equal(marked.status, 200);
      assertOneRead(marked, 'unread true');
      const markedSession = marked.body.session as Record<string, unknown>;
      const unreadAt = markedSession.unreadAt;
      assert.equal(typeof unreadAt, 'string');
      assertAbsent(
        markedSession,
        STATE_DERIVED_CLEARED.filter((key) => key !== 'unreadAt'),
      );
      assertParserAndActivityKept(markedSession, unreadId);

      const notifyBeforeNoop = counters.notify;
      const noop = await post(unreadId, 'unread', { unread: true });
      assert.equal(noop.status, 200);
      assertOneRead(noop, 'unread no-op');
      assert.equal((noop.body.session as Record<string, unknown>).unreadAt, unreadAt);
      assert.equal(counters.notify, notifyBeforeNoop, 'no-op must not notify');

      const mismatch = await post(unreadId, 'unread', { unread: false, at: '1999-01-01T00:00:00.000Z' });
      assert.equal(mismatch.status, 200);
      assertOneRead(mismatch, 'unread mismatched at');
      assert.equal((mismatch.body.session as Record<string, unknown>).unreadAt, unreadAt);
      assert.equal(counters.notify, notifyBeforeNoop, 'stale at must not notify');

      const matched = await post(unreadId, 'unread', { unread: false, at: unreadAt });
      assert.equal(matched.status, 200);
      assertOneRead(matched, 'unread matched at');
      assertAbsent(matched.body.session as Record<string, unknown>, STATE_DERIVED_CLEARED);
      assertParserAndActivityKept(matched.body.session as Record<string, unknown>, unreadId);

      await post(unreadId, 'unread', { unread: true });
      const manualClear = await post(unreadId, 'unread', { unread: false });
      assert.equal(manualClear.status, 200);
      assertAbsent(manualClear.body.session as Record<string, unknown>, STATE_DERIVED_CLEARED);

      // archive clears unread; restore clears archivedAt.
      const archiveId = seed('archive');
      await post(archiveId, 'unread', { unread: true });
      const archived = await post(archiveId, 'archive', { archived: true });
      assert.equal(archived.status, 200);
      assertOneRead(archived, 'archive true');
      const archivedSession = archived.body.session as Record<string, unknown>;
      assert.ok(archivedSession.archivedAt);
      assertAbsent(
        archivedSession,
        STATE_DERIVED_CLEARED.filter((key) => key !== 'archivedAt'),
      );
      assertParserAndActivityKept(archivedSession, archiveId);
      const restored = await post(archiveId, 'archive', { archived: false });
      assert.equal(restored.status, 200);
      assertAbsent(restored.body.session as Record<string, unknown>, STATE_DERIVED_CLEARED);

      // model set -> null.
      const modelId = seed('model');
      const modelSet = await post(modelId, 'model', { model: 'claude-opus-5' });
      assert.equal(modelSet.status, 200);
      assertOneRead(modelSet, 'model set');
      const modelSession = modelSet.body.session as Record<string, unknown>;
      assert.equal(modelSession.preferredModel, 'claude-opus-5');
      assertAbsent(modelSession, STATE_DERIVED_CLEARED);
      assertParserAndActivityKept(modelSession, modelId);
      const modelClear = await post(modelId, 'model', { model: null });
      assert.equal(modelClear.status, 200);
      assertOneRead(modelClear, 'model clear');
      assert.equal((modelClear.body.session as Record<string, unknown>).preferredModel, null);
      assertAbsent(modelClear.body.session as Record<string, unknown>, STATE_DERIVED_CLEARED);

      // effort set -> null; invalid value is rejected before any write.
      const effortId = seed('effort');
      const effortSet = await post(effortId, 'effort', { effort: 'high' });
      assert.equal(effortSet.status, 200);
      assertOneRead(effortSet, 'effort set');
      const effortSession = effortSet.body.session as Record<string, unknown>;
      assert.equal(effortSession.preferredEffort, 'high');
      assertAbsent(
        effortSession,
        STATE_DERIVED_CLEARED.filter((key) => key !== 'preferredEffort'),
      );
      assertParserAndActivityKept(effortSession, effortId);
      const notifyBeforeInvalid = counters.notify;
      const invalid = await post(effortId, 'effort', { effort: 'ultra' });
      assert.equal(invalid.status, 400);
      assert.equal(invalid.body.code, 'effort_level_unknown');
      assertOneRead(invalid, 'effort invalid');
      assert.equal(counters.notify, notifyBeforeInvalid);
      const missing = await post(effortId, 'effort', {});
      assert.equal(missing.status, 400);
      const effortClear = await post(effortId, 'effort', { effort: null });
      assert.equal(effortClear.status, 200);
      assertOneRead(effortClear, 'effort clear');
      const effortCleared = effortClear.body.session as Record<string, unknown>;
      assert.equal(effortCleared.preferredEffort, null);
      assertAbsent(
        effortCleared,
        STATE_DERIVED_CLEARED.filter((key) => key !== 'preferredEffort'),
      );

      // fast mode set -> null; invalid or missing values are rejected before any write.
      const fastId = seed('fast-mode');
      const fastSet = await post(fastId, 'fast-mode', { fastMode: true });
      assert.equal(fastSet.status, 200);
      assertOneRead(fastSet, 'fast mode set');
      const fastSession = fastSet.body.session as Record<string, unknown>;
      assert.equal(fastSession.preferredFastMode, true);
      assertAbsent(
        fastSession,
        STATE_DERIVED_CLEARED.filter((key) => key !== 'preferredFastMode'),
      );
      assertParserAndActivityKept(fastSession, fastId);
      const notifyBeforeFastInvalid = counters.notify;
      const fastInvalid = await post(fastId, 'fast-mode', { fastMode: 'fast' });
      assert.equal(fastInvalid.status, 400);
      assert.equal(fastInvalid.body.code, 'fast_mode_invalid');
      assertOneRead(fastInvalid, 'fast mode invalid');
      assert.equal(counters.notify, notifyBeforeFastInvalid);
      const fastMissing = await post(fastId, 'fast-mode', {});
      assert.equal(fastMissing.status, 400);
      const fastClear = await post(fastId, 'fast-mode', { fastMode: null });
      assert.equal(fastClear.status, 200);
      assertOneRead(fastClear, 'fast mode clear');
      const fastCleared = fastClear.body.session as Record<string, unknown>;
      assert.equal(fastCleared.preferredFastMode, null);
      assertAbsent(
        fastCleared,
        STATE_DERIVED_CLEARED.filter((key) => key !== 'preferredFastMode'),
      );

      // Ultracode set -> null; invalid or missing values are rejected before any write.
      const ultraId = seed('ultracode');
      const ultraSet = await post(ultraId, 'ultracode', { ultracode: false });
      assert.equal(ultraSet.status, 200);
      assertOneRead(ultraSet, 'ultracode set');
      const ultraSession = ultraSet.body.session as Record<string, unknown>;
      assert.equal(ultraSession.preferredUltracode, false);
      assertAbsent(
        ultraSession,
        STATE_DERIVED_CLEARED.filter((key) => key !== 'preferredUltracode'),
      );
      assertParserAndActivityKept(ultraSession, ultraId);
      const notifyBeforeUltraInvalid = counters.notify;
      const ultraInvalid = await post(ultraId, 'ultracode', { ultracode: 1 });
      assert.equal(ultraInvalid.status, 400);
      assert.equal(ultraInvalid.body.code, 'ultracode_invalid');
      assertOneRead(ultraInvalid, 'ultracode invalid');
      assert.equal(counters.notify, notifyBeforeUltraInvalid);
      const ultraMissing = await post(ultraId, 'ultracode', {});
      assert.equal(ultraMissing.status, 400);
      const ultraClear = await post(ultraId, 'ultracode', { ultracode: null });
      assert.equal(ultraClear.status, 200);
      assertOneRead(ultraClear, 'ultracode clear');
      const ultraCleared = ultraClear.body.session as Record<string, unknown>;
      assert.equal(ultraCleared.preferredUltracode, null);
      assertAbsent(
        ultraCleared,
        STATE_DERIVED_CLEARED.filter((key) => key !== 'preferredUltracode'),
      );

      // waiting-ack: invalid episode, stale episode no-op, matching episode acks.
      const waitId = seed('wait');
      const emptyEpisode = await post(waitId, 'waiting-ack', { episode: '' });
      assert.equal(emptyEpisode.status, 400);
      assertOneRead(emptyEpisode, 'waiting-ack empty');
      const notifyBeforeStale = counters.notify;
      const staleAck = await post(waitId, 'waiting-ack', { episode: 'old-episode' });
      assert.equal(staleAck.status, 200);
      const staleSession = staleAck.body.session as Record<string, unknown>;
      assertAbsent(staleSession, STATE_DERIVED_CLEARED);
      assert.equal(counters.notify, notifyBeforeStale, 'mismatched episode is a no-op');
      writeRegistryRow(waitId);
      externalSessionsFresh();
      const waiting = await post(waitId, 'pin', { pinned: true });
      const waitingSession = waiting.body.session as Record<string, unknown>;
      const episode = waitingSession.waitingEpisode;
      assert.equal(typeof episode, 'string');
      assert.equal(waitingSession.waitingAcked, false);
      const acked = await post(waitId, 'waiting-ack', { episode });
      assert.equal(acked.status, 200);
      assertOneRead(acked, 'waiting-ack matched');
      const ackedSession = acked.body.session as Record<string, unknown>;
      assert.equal(ackedSession.waitingEpisode, episode);
      assert.equal(ackedSession.waitingAcked, true);

      // Missing sessions stay 404 for every state route without writing.
      const missingId = id('missing');
      const missingFileId = id('missing-file');
      for (const [action, body] of [
        ['pin', { pinned: true }],
        ['unread', { unread: true }],
        ['waiting-ack', { episode: 'episode' }],
        ['archive', { archived: true }],
        ['model', { model: 'x' }],
        ['effort', { effort: 'high' }],
      ] as const) {
        const result = await post(missingId, action, body);
        assert.equal(result.status, 404, `${action} missing`);
        assert.equal(result.body.code, 'session_missing');
      }
      // A missing transcript file fails in the pool before any meta job.
      if (mode.name === 'poolmiss') {
        const noFile = await post(missingFileId, 'pin', { pinned: true });
        assert.equal(noFile.status, 404);
        assert.equal(noFile.metaDelta, 0);
      }
    } finally {
      await app.close();
      if (mode.name === 'poolmiss') rows.delete(id('missing-file'));
      for (const key of [...rows.keys()]) {
        if (key.startsWith(`${mode.name}-`)) {
          rows.delete(key);
          files.delete(key);
          metaSummaries.delete(key);
        }
      }
    }
  });
}

for (const mode of modes) {
  test(`state writes merge the prompt binding with the session backend in ${mode.name} mode`, async () => {
    const { deps } = mode.createDeps();
    const app = await startApp(deps);
    const id = `${mode.name}-prompt-binding`;
    const fallbackId = `${mode.name}-prompt-fallback`;
    const seed = (sessionId: string, backend: SessionSummary['backend']): SessionSummary => {
      const summary = { ...baseSummary(sessionId), backend };
      rows.set(sessionId, summary);
      files.set(sessionId, path.join(root, `${sessionId}.jsonl`));
      metaSummaries.set(sessionId, summary);
      return summary;
    };
    const pin = async (sessionId: string): Promise<{ systemPrompt?: { id?: string; kind?: string } }> => {
      const response = await fetch(`${app.base}/sessions/${sessionId}/pin`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pinned: true }),
      });
      assert.equal(response.status, 200);
      const body = (await response.json()) as { session: { systemPrompt?: { id?: string; kind?: string } } };
      return body.session;
    };
    try {
      // Recorded session state wins over a legacy binding's own backend.
      seed(id, 'claude-code');
      prompts.saveBinding(id, { backend: 'claude-code', kind: 'preset', createdAt: '2026-01-01T00:00:00.000Z' });
      await setSessionBackend(id, 'codex');
      const recorded = await pin(id);
      assert.equal(recorded.systemPrompt?.kind, 'preset');
      assert.equal(recorded.systemPrompt?.id, 'runtime_default');

      // Without a recorded state backend, the transcript summary's backend fills in.
      seed(fallbackId, 'codex');
      prompts.saveBinding(fallbackId, {
        backend: 'claude-code',
        kind: 'preset',
        createdAt: '2026-01-01T00:00:00.000Z',
      });
      const fallback = await pin(fallbackId);
      assert.equal(fallback.systemPrompt?.kind, 'preset');
      assert.equal(fallback.systemPrompt?.id, 'runtime_default');
    } finally {
      await app.close();
      for (const sessionId of [id, fallbackId]) {
        rows.delete(sessionId);
        files.delete(sessionId);
        metaSummaries.delete(sessionId);
      }
    }
  });
}

test('unread clear miss answers with the current row after a concurrent write', async () => {
  const mode = modes.find((item) => item.name === 'poolmiss');
  assert.ok(mode);
  const { deps } = mode.createDeps();
  const pool = deps.interactivePool as {
    meta: (input: { sessionId: string }) => Promise<{ summary: SessionSummary } | null>;
  };
  const originalMeta = pool.meta;
  let trigger: (() => Promise<unknown>) | null = null;
  let queued: Promise<unknown> | null = null;
  pool.meta = async (input) => {
    if (trigger) {
      const run = trigger;
      trigger = null;
      queued = run();
    }
    return originalMeta(input);
  };
  const app = await startApp(deps);
  const seed = (sessionId: string): void => {
    const summary = baseSummary(sessionId);
    rows.set(sessionId, summary);
    files.set(sessionId, path.join(root, `${sessionId}.jsonl`));
    metaSummaries.set(sessionId, summary);
  };
  const markUnread = async (sessionId: string): Promise<string> => {
    const response = await fetch(`${app.base}/sessions/${sessionId}/unread`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ unread: true }),
    });
    const body = (await response.json()) as { session: { unreadAt?: string } };
    const unreadAt = body.session.unreadAt;
    assert.equal(typeof unreadAt, 'string');
    if (typeof unreadAt !== 'string') throw new Error('unread mark missing');
    return unreadAt;
  };
  const clearUnread = async (sessionId: string, at: string): Promise<{ session: { unreadAt?: string } }> => {
    const response = await fetch(`${app.base}/sessions/${sessionId}/unread`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ unread: false, at }),
    });
    assert.equal(response.status, 200);
    return (await response.json()) as { session: { unreadAt?: string } };
  };
  try {
    const newMarkId = 'race-unread-new-mark';
    const readId = 'race-unread-concurrent-read';
    seed(newMarkId);
    seed(readId);

    // A newer turn writes a fresh unread mark before this clear runs: the
    // mismatch branch must return the newer row, not the summary captured
    // before awaiting the mutation.
    const staleAt = await markUnread(newMarkId);
    await new Promise((resolve) => setTimeout(resolve, 5));
    trigger = () => setUnread(newMarkId, true);
    const newer = await clearUnread(newMarkId, staleAt);
    await queued;
    assert.notEqual(newer.session.unreadAt, staleAt, 'must not echo the stale mark');
    assert.equal(newer.session.unreadAt, getSessionState(newMarkId).unreadAt);

    // Another window clears the same mark first: the response reflects the
    // current read row instead of returning the pre-await unread mark.
    const readAt = await markUnread(readId);
    await new Promise((resolve) => setTimeout(resolve, 5));
    trigger = () => clearUnreadIfMatches(readId, readAt);
    const alreadyRead = await clearUnread(readId, readAt);
    await queued;
    assert.equal(alreadyRead.session.unreadAt, undefined);
    assert.equal(getSessionState(readId).unreadAt, undefined);
  } finally {
    await app.close();
    for (const sessionId of ['race-unread-new-mark', 'race-unread-concurrent-read']) {
      rows.delete(sessionId);
      files.delete(sessionId);
      metaSummaries.delete(sessionId);
    }
  }
});
