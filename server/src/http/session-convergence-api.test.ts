import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';

/**
 * Bounded detail HTTP contract (`bounded=1`), item slice reader and the
 * independent state snapshot route, exercised against the real read model and
 * router in an isolated state directory.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-session-convergence-api-'));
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
process.env.HERMIT_TOKEN = 'session-tail-metadata-token';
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

const NORMAL = 'conv-normal';
const OVERSIZED = 'conv-oversized-row';
const UNAVAILABLE = 'conv-unavailable-row';
const HIDDEN = 'conv-hidden';
const MANY = 'conv-many-turns';
const MALFORMED = 'conv-malformed';
const BIG_ITEM = 'a-oversized';
const BIG_TEXT = 'x'.repeat(800 * 1024);

function writeRows(id: string, rows: unknown[]): void {
  const dir = path.join(projectsDir, '-tmp-a');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.jsonl`), `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
}

function writeNormal(id: string): void {
  writeRows(id, [
    {
      type: 'user',
      sessionId: id,
      cwd: projectPath,
      uuid: 'u1',
      timestamp: '2026-01-01T00:00:00.000Z',
      message: { role: 'user', content: 'hello' },
    },
    {
      type: 'assistant',
      sessionId: id,
      cwd: projectPath,
      uuid: 'a1',
      parentUuid: 'u1',
      timestamp: '2026-01-01T00:00:01.000Z',
      message: {
        id: 'm1',
        role: 'assistant',
        model: 'claude-sonnet-5-5',
        content: [{ type: 'text', text: 'world' }],
      },
    },
    { type: 'last-prompt', sessionId: id, lastPrompt: 'hello', leafUuid: 'a1' },
  ]);
}

function writeOversized(id: string): void {
  writeRows(id, [
    {
      type: 'user',
      sessionId: id,
      cwd: projectPath,
      uuid: 'u1',
      timestamp: '2026-01-01T00:00:00.000Z',
      message: { role: 'user', content: 'old question' },
    },
    {
      type: 'assistant',
      sessionId: id,
      cwd: projectPath,
      uuid: 'a0',
      parentUuid: 'u1',
      timestamp: '2026-01-01T00:00:01.000Z',
      message: {
        id: 'm0',
        role: 'assistant',
        model: 'claude-sonnet-5-5',
        content: [{ type: 'text', text: 'old answer' }],
      },
    },
    {
      type: 'user',
      sessionId: id,
      cwd: projectPath,
      uuid: 'u2',
      parentUuid: 'a0',
      timestamp: '2026-01-01T00:01:00.000Z',
      message: { role: 'user', content: 'question with huge answer' },
    },
    {
      type: 'assistant',
      sessionId: id,
      cwd: projectPath,
      uuid: BIG_ITEM,
      parentUuid: 'u2',
      timestamp: '2026-01-01T00:01:01.000Z',
      message: {
        id: 'm-big',
        role: 'assistant',
        model: 'claude-sonnet-5-5',
        content: [{ type: 'text', text: BIG_TEXT }],
      },
    },
    { type: 'last-prompt', sessionId: id, lastPrompt: 'question with huge answer', leafUuid: BIG_ITEM },
  ]);
}

function writeMany(id: string, turns: number): void {
  const dir = path.join(projectsDir, '-tmp-a');
  fs.mkdirSync(dir, { recursive: true });
  const rows: unknown[] = [];
  let parent: string | null = null;
  for (let i = 0; i < turns; i += 1) {
    const u = `${id.slice(0, 8)}-${String(i).padStart(4, '0')}-${'a'.repeat(24)}`;
    const a = `assistant-${i}`;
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
  fs.writeFileSync(path.join(dir, `${id}.jsonl`), `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
}

writeNormal(NORMAL);
writeOversized(OVERSIZED);
writeOversized(UNAVAILABLE);
writeMany(MANY, 400);
const hiddenFile = path.join(projectsDir, '-tmp-a', `${HIDDEN}.jsonl`);
fs.writeFileSync(
  hiddenFile,
  `${JSON.stringify({ type: 'last-prompt', sessionId: HIDDEN, lastPrompt: 'x', leafUuid: 'none' })}\n`,
);
{
  const dir = path.join(projectsDir, '-tmp-a');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${MALFORMED}.jsonl`), '{"type":"user","sessionId":"' + MALFORMED + '"\nnot-json\n');
}

const readModel = await import('../read-model/index.js');
await import('../claude/backend.js');
const model = await import('../read-model/model.js');
const { apiRouter } = await import('./api.js');
const { PromptStore } = await import('../agent/system-prompts.js');
const { projectIdFor } = await import('../claude/project-id.js');
const { markStateGap } = await import('../transcript/state-gaps.js');

const runManager = {
  isWorking: () => false,
  isRunning: () => false,
  sessionActivity: () => null,
  taskSnapshot: () => null,
  runStartedAt: () => null,
  turnState: () => null,
  refreshTasks: async () => null,
};

const transcript = {
  listSessions: () => model.listSessions(),
  listedSummary: (id: string) => model.listedSessionSummary(id),
  getSession: () => {
    throw new Error('main-thread parse must not run on bounded/state paths');
  },
  hasSession: (id: string) => model.hasSession(id),
  transcriptFile: (id: string) => (id === HIDDEN ? hiddenFile : model.sessionFilePath(id)),
  sessionsForProject: (projectPathValue: string) =>
    model.listSessions().filter((session) => session.projectPath === projectPathValue),
  projectIdFor,
  projectPathFromId: () => null,
  listProjects: () => [],
  knownProjectPaths: () => new Set([projectPath]),
};

const fakePool = {
  detail: async (input: { sessionId: string }) => {
    if (input.sessionId !== OVERSIZED) return null;
    return {
      summary: model.listedSessionSummary(OVERSIZED),
      items: [
        {
          kind: 'user',
          id: 'u1',
          text: 'old question',
          timestamp: '2026-01-01T00:00:00.000Z',
        },
        {
          kind: 'assistant',
          id: 'a0',
          timestamp: '2026-01-01T00:00:01.000Z',
          blocks: [{ kind: 'text', text: 'old answer' }],
        },
        {
          kind: 'user',
          id: 'u2',
          text: 'question with huge answer',
          timestamp: '2026-01-01T00:01:00.000Z',
        },
        {
          kind: 'assistant',
          id: BIG_ITEM,
          timestamp: '2026-01-01T00:01:01.000Z',
          blocks: [{ kind: 'text', text: BIG_TEXT }],
        },
      ],
      turns: [],
      branches: [],
      tasks: [],
      tasksComplete: true,
    };
  },
};

const deps = {
  runManager,
  transcript,
  prompts: new PromptStore(),
  broadcast: () => {},
  notifySessionsChanged: () => {},
  runtime: {},
  rotateAccessToken: async () => ({ token: '' }),
  revokeDevice: () => null,
  refreshPublicMode: async () => {},
  interactivePool: fakePool,
};

const app = express();
app.use(express.json());
app.use('/api', apiRouter(deps as unknown as Parameters<typeof apiRouter>[0]));
const server = app.listen(0, '127.0.0.1');
await new Promise<void>((resolve) => server.once('listening', resolve));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;

async function waitFor(predicate: () => boolean, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test.before(async () => {
  readModel.startReadModel({ notifySessionsChanged: () => {} });
  await waitFor(() => {
    const status = readModel.readModelStatus();
    return status.ready && !status.building && !status.textBuilding;
  });
  await waitFor(() => Boolean(readModel.readModelTail(NORMAL)));
});

test.after(async () => {
  server.close();
  await readModel.shutdownReadModel();
  fs.rmSync(root, { recursive: true, force: true });
});

test('plain tail response keeps the old shape without a bounded marker', async () => {
  const res = await fetch(`${base}/sessions/${NORMAL}?tail=1&acceptMetadataPartial=1&limit=160`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>;
  assert.equal('bounded' in body, false);
  assert.equal(typeof body.stateOrder, 'object');
  assert.ok(Array.isArray(body.items));
  assert.ok((body.items as Array<{ id: string }>).some((item) => item.id === 'm1'));
});

test('bounded=1 on a normal session returns a deterministic bounded marker', async () => {
  const res = await fetch(`${base}/sessions/${NORMAL}?tail=1&acceptMetadataPartial=1&limit=160&bounded=1`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>;
  const bounded = body.bounded as Record<string, unknown>;
  assert.ok(bounded);
  assert.equal(bounded.outcome, 'bounded');
  assert.equal(bounded.reason, 'none');
  assert.equal(typeof bounded.stateOrder, 'object');
  assert.equal(typeof bounded.epoch, 'string');
  assert.equal(typeof body.stateOrder, 'object');
  assert.ok((body.items as Array<{ id: string }>).some((item) => item.id === 'm1'));
});

test('bounded=1 with the current known version answers unchanged current without items', async () => {
  const first = await fetch(`${base}/sessions/${NORMAL}?tail=1&acceptMetadataPartial=1&limit=160&bounded=1`);
  const body = (await first.json()) as {
    metaVersion: string;
    contentOrder: { epoch: string; ms: number; seq: number };
  };
  const params = new URLSearchParams({
    tail: '1',
    acceptMetadataPartial: '1',
    limit: '160',
    bounded: '1',
    metaVersion: body.metaVersion,
    contentOrder: JSON.stringify(body.contentOrder),
  });
  const current = await fetch(`${base}/sessions/${NORMAL}?${params.toString()}`);
  assert.equal(current.status, 200);
  const currentBody = (await current.json()) as {
    unchanged?: boolean;
    items?: unknown[];
    sessionId?: string;
    bounded?: { outcome?: string; reason?: string };
  };
  assert.equal(currentBody.unchanged, true);
  assert.equal('items' in currentBody, false);
  assert.equal(currentBody.sessionId, NORMAL);
  assert.equal(currentBody.bounded?.outcome, 'current');
  assert.equal(currentBody.bounded?.reason, 'none');
});

test('bounded=1 answers unavailable when no bounded projection can be produced', async () => {
  const res = await fetch(`${base}/sessions/${UNAVAILABLE}?tail=1&acceptMetadataPartial=1&limit=160&bounded=1`);
  assert.equal(res.status, 422);
  const body = (await res.json()) as {
    code?: string;
    bounded?: { outcome?: string; reason?: string; detail?: string };
  };
  assert.equal(body.code, 'session_detail_unavailable');
  assert.equal(body.bounded?.outcome, 'unavailable');
  assert.equal(body.bounded?.reason, 'oversized');
  assert.equal(body.bounded?.detail, 'latest-unit-over-limit');
});

test('bounded=1 answers hidden as an unchanged 200 without items', async () => {
  const res = await fetch(`${base}/sessions/${HIDDEN}?tail=1&acceptMetadataPartial=1&limit=160&bounded=1`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    unchanged?: boolean;
    items?: unknown[];
    sessionId?: string;
    bounded?: { outcome?: string; reason?: string; retryAfterMs?: number };
  };
  assert.equal(body.unchanged, true);
  assert.equal('items' in body, false);
  assert.equal(body.sessionId, HIDDEN);
  assert.equal(body.bounded?.outcome, 'hidden');
  assert.equal(body.bounded?.reason, 'hidden');
  assert.equal(typeof body.bounded?.retryAfterMs, 'number');
});

test('bounded=1 answers transient 503 when metadata needs partial acceptance', async () => {
  const res = await fetch(`${base}/sessions/${MANY}?tail=1&limit=160&bounded=1`, {
    signal: AbortSignal.timeout(20000),
  });
  assert.equal(res.status, 503);
  const body = (await res.json()) as {
    code?: string;
    bounded?: { outcome?: string; reason?: string; detail?: string; retryAfterMs?: number };
  };
  assert.equal(body.code, 'session_detail_unavailable');
  assert.equal(body.bounded?.outcome, 'transient');
  assert.equal(body.bounded?.reason, 'budget');
  assert.equal(body.bounded?.detail, 'metadata-partial-required');
  assert.equal(res.headers.get('Retry-After'), '1');
});

test('bounded=1 on an oversized row keeps the newest turn, truncates in place and names the item', async () => {
  const res = await fetch(`${base}/sessions/${OVERSIZED}?tail=1&acceptMetadataPartial=1&limit=160&bounded=1`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as Record<string, unknown>;
  const bounded = body.bounded as Record<string, unknown>;
  assert.ok(bounded);
  assert.equal(bounded.outcome, 'bounded');
  assert.equal(bounded.reason, 'oversized');
  assert.equal(typeof bounded.stateOrder, 'object');
  assert.equal(typeof bounded.epoch, 'string');
  assert.equal(bounded.partialTurn, true);
  assert.equal(bounded.hasMoreBefore, true);
  const items = body.items as Array<Record<string, unknown>>;
  const ids = items.map((item) => item.id);
  assert.equal(ids.includes(BIG_ITEM), true);
  assert.equal(ids.includes('a0'), false, 'older turn rows are not part of the bounded newest turn');
  const big = items.find((item) => item.id === BIG_ITEM)!;
  assert.equal(big.truncated, true);
  assert.equal(typeof big.originalBytes, 'number');
  assert.ok((big.originalBytes as number) > 512 * 1024);
  assert.equal(typeof big.previewBytes, 'number');
  assert.ok((big.previewBytes as number) <= 512 * 1024);
  const truncated = bounded.truncatedItems as Array<Record<string, unknown>>;
  assert.equal(truncated.length, 1);
  assert.equal(truncated[0]!.itemId, BIG_ITEM);
  assert.equal(truncated[0]!.originalBytes, big.originalBytes);
  assert.equal(truncated[0]!.previewBytes, big.previewBytes);
  assert.ok(Buffer.byteLength(JSON.stringify(body)) <= 768 * 1024);
});

test('item slice reader reassembles the full serialized item in bounded chunks', async () => {
  let offset = 0;
  let text = '';
  let done = false;
  let chunks = 0;
  while (!done) {
    const res = await fetch(`${base}/sessions/${OVERSIZED}/items/${BIG_ITEM}?slice=${offset}&maxBytes=${16 * 1024}`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      itemId: string;
      offset: number;
      nextOffset: number;
      totalChars: number;
      done: boolean;
      chunk: string;
    };
    assert.equal(body.itemId, BIG_ITEM);
    assert.equal(body.offset, offset);
    assert.equal(body.nextOffset, offset + body.chunk.length);
    assert.ok(Buffer.byteLength(JSON.stringify(body)) <= 16 * 1024);
    text += body.chunk;
    offset = body.nextOffset;
    done = body.done;
    chunks += 1;
    assert.ok(chunks < 100, 'slice loop must terminate');
  }
  assert.ok(chunks > 1, 'content must be split across chunks');
  const full = JSON.parse(text) as { id: string; kind: string; blocks: Array<{ text?: string }> };
  assert.equal(full.id, BIG_ITEM);
  assert.equal(full.kind, 'assistant');
  assert.equal(full.blocks[0]!.text?.length, BIG_TEXT.length);
});

test('item slice reader reports missing items and out-of-range offsets with stable codes', async () => {
  const missing = await fetch(`${base}/sessions/${OVERSIZED}/items/missing-item?slice=0`);
  assert.equal(missing.status, 404);
  const tooFar = await fetch(`${base}/sessions/${OVERSIZED}/items/${BIG_ITEM}?slice=99999999`);
  assert.equal(tooFar.status, 400);
  const tooFarBody = (await tooFar.json()) as { code?: string };
  assert.equal(tooFarBody.code, 'request_malformed');
});

test('state snapshot route is independent of content metadata and supports since unchanged', async () => {
  const res = await fetch(`${base}/sessions/${OVERSIZED}/state`);
  assert.equal(res.status, 200);
  const snapshot = (await res.json()) as Record<string, unknown>;
  assert.equal(snapshot.sessionId, OVERSIZED);
  assert.equal(typeof snapshot.epoch, 'string');
  assert.equal(typeof snapshot.stateOrder, 'object');
  assert.equal((snapshot.summary as { id?: string }).id, OVERSIZED);
  assert.equal(typeof snapshot.tasksComplete, 'boolean');
  assert.equal('unchanged' in snapshot, false);

  const since = JSON.stringify({ epoch: snapshot.epoch, ms: 9_999_999_999_999, seq: 9_999_999 });
  const unchangedRes = await fetch(`${base}/sessions/${OVERSIZED}/state?since=${encodeURIComponent(since)}`);
  assert.equal(unchangedRes.status, 200);
  const unchanged = (await unchangedRes.json()) as Record<string, unknown>;
  assert.equal(unchanged.unchanged, true);
  assert.equal(unchanged.sessionId, OVERSIZED);
  assert.equal('summary' in unchanged, false);

  const staleSince = JSON.stringify({ epoch: snapshot.epoch, ms: 0, seq: 0 });
  const freshRes = await fetch(`${base}/sessions/${OVERSIZED}/state?since=${encodeURIComponent(staleSince)}`);
  assert.equal(freshRes.status, 200);
  const fresh = (await freshRes.json()) as Record<string, unknown>;
  assert.equal('unchanged' in fresh, false);
  assert.equal((fresh.summary as { id?: string }).id, OVERSIZED);
});

test('state snapshot for an unknown session fails with session_missing', async () => {
  const res = await fetch(`${base}/sessions/does-not-exist/state`);
  assert.equal(res.status, 404);
  const body = (await res.json()) as { code?: string };
  assert.equal(body.code, 'session_missing');
});

test('session list carries a per-row stateOrder and compact keeps it', async () => {
  const res = await fetch(`${base}/sessions?compact=1`);
  assert.equal(res.status, 200);
  const rows = (await res.json()) as Array<{ id: string; stateOrder?: { epoch?: string; ms?: number; seq?: number } }>;
  const normal = rows.find((row) => row.id === NORMAL);
  assert.ok(normal);
  assert.equal(typeof normal.stateOrder?.epoch, 'string');
  assert.equal(typeof normal.stateOrder?.ms, 'number');
  assert.equal(typeof normal.stateOrder?.seq, 'number');
});

test('state snapshot delivers an explicit stateGap once and clears it', async () => {
  markStateGap(NORMAL);
  const first = await fetch(`${base}/sessions/${NORMAL}/state`);
  assert.equal(first.status, 200);
  const firstBody = (await first.json()) as { stateGap?: boolean };
  assert.equal(firstBody.stateGap, true);
  const second = await fetch(`${base}/sessions/${NORMAL}/state`);
  assert.equal(second.status, 200);
  const secondBody = (await second.json()) as { stateGap?: boolean };
  assert.equal(secondBody.stateGap, undefined);
});

test('malformed transcript does not block the independent state snapshot when state metadata exists', async () => {
  // No state record/listing for this malformed file: the route must still
  // answer cleanly instead of reading the content projection on the request path.
  const res = await fetch(`${base}/sessions/${MALFORMED}/state`);
  assert.ok(res.status === 200 || res.status === 404);
});
