import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * T26: the new tail read logs are emitted as structured fields only. A child
 * process runs with the real file logger because node --test disables root
 * logger sinks in-process.
 */
const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-tail-logging-'));
const stateDir = path.join(root, 'state');
const projectsDir = path.join(root, 'claude', 'projects', '-tmp-log');
const projectPath = path.join(root, 'proj-log');
const configFile = path.join(root, 'config.json');
fs.mkdirSync(projectsDir, { recursive: true });
fs.mkdirSync(projectPath, { recursive: true });
fs.mkdirSync(stateDir, { recursive: true });

const sentinel = 'BODY_SENTINEL_DO_NOT_LOG';
const id = 'tail-log-session';
{
  const rows: string[] = [];
  let parent: string | null = null;
  for (let i = 0; i < 500; i += 1) {
    const u = `${id.slice(0, 8)}-${String(i).padStart(4, '0')}-${'a'.repeat(24)}`;
    const a = `assistant-${i}`;
    rows.push(
      JSON.stringify({
        type: 'user',
        sessionId: id,
        cwd: projectPath,
        uuid: u,
        ...(parent ? { parentUuid: parent } : {}),
        timestamp: `2026-01-01T00:${String(Math.floor(i / 60) % 60).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
        message: { role: 'user', content: `${sentinel} question ${i} ${'q'.repeat(2048)}` },
      }),
    );
    rows.push(
      JSON.stringify({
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
          content: [{ type: 'text', text: `answer ${i} ${'r'.repeat(6144)}` }],
        },
      }),
    );
    parent = a;
  }
  fs.writeFileSync(path.join(projectsDir, `${id}.jsonl`), `${rows.join('\n')}\n`);
}
fs.writeFileSync(
  configFile,
  JSON.stringify({
    projects: [{ path: projectPath, name: 'Log', addedAt: '2026-01-01T00:00:00.000Z' }],
    projectVisibility: 'manual',
    hiddenProjects: [],
  }),
);

const script = path.join(root, 'child.mjs');
fs.writeFileSync(
  script,
  `
const readModel = await import(process.env.READ_MODEL_URL);
await import(process.env.BACKEND_URL);
const id = process.env.SESSION_ID;
readModel.startReadModel({ notifySessionsChanged: () => {} });
const deadline = Date.now() + 15_000;
while (Date.now() < deadline) {
  const status = readModel.readModelStatus();
  if (status.ready && !status.building && !status.textBuilding && readModel.readModelTail(id)) break;
  await new Promise((resolve) => setTimeout(resolve, 25));
}
if (!readModel.readModelTail(id)) throw new Error('session tail never arrived');
readModel.clearModelTail(id);
const background = readModel.ensureModelTail(id, { background: true });
readModel.promoteModelTail(id);
const priority = readModel.ensureModelTail(id);
const [backgroundOutcome, priorityOutcome] = await Promise.all([background, priority]);
if (backgroundOutcome.status !== 'superseded') throw new Error('background was not superseded');
if (priorityOutcome.status !== 'unavailable' || priorityOutcome.reason !== 'uncertified') {
  throw new Error('priority outcome was not uncertified');
}
await readModel.shutdownReadModel();
process.exit(0);
`,
);

test.after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

test('T26: new tail read logs carry structured fields and never the transcript body', () => {
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: path.join(root, 'home'),
    HERMIT_STATE_DIR: stateDir,
    HERMIT_DATA_DIR: path.join(root, 'data'),
    HERMIT_CONFIG_FILE: configFile,
    CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
    HERMIT_LOG_LEVEL: 'debug',
    SESSION_ID: id,
    READ_MODEL_URL: pathToFileURL(path.join(serverDir, 'src', 'read-model', 'index.ts')).href,
    BACKEND_URL: pathToFileURL(path.join(serverDir, 'src', 'claude', 'backend.ts')).href,
  };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ['--import', 'tsx', script], {
    cwd: serverDir,
    encoding: 'utf8',
    timeout: 25_000,
    env,
  });
  assert.equal(result.error, undefined, String(result.error));
  assert.equal(result.status, 0, `stdout=${result.stdout}\nstderr=${result.stderr}`);

  const logFile = path.join(stateDir, 'logs', 'server.jsonl');
  const raw = fs.readFileSync(logFile, 'utf8');
  assert.equal(raw.includes(sentinel), false, 'transcript body never reaches the server log');
  const lines = raw
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { msg: string; data?: Record<string, unknown> });
  const events = new Map<string, Array<{ msg: string; data?: Record<string, unknown> }>>();
  for (const line of lines) {
    const list = events.get(line.msg) ?? [];
    list.push(line);
    events.set(line.msg, list);
  }
  for (const msg of ['tail_read_superseded', 'tail_read_canceled', 'tail_unavailable']) {
    const entries = events.get(msg) ?? [];
    assert.ok(entries.length > 0, `${msg} was emitted`);
    for (const line of entries) {
      assert.equal(line.data?.sessionId, id);
      for (const key of Object.keys(line.data ?? {})) {
        assert.ok(
          ['sessionId', 'from', 'outcome', 'priority', 'reason', 'detail'].includes(key),
          `${msg} must not log an unexpected payload field: ${key}`,
        );
      }
    }
  }
  assert.ok(
    events.get('tail_read_superseded')?.some((line) => line.data?.outcome === 'cancel-requested'),
    'promotion logs its superseded outcome',
  );
  assert.ok(events.get('tail_unavailable')?.some((line) => line.data?.reason === 'uncertified'));

  const windowEntries = events.get('tail_window') ?? [];
  assert.ok(windowEntries.length > 0, 'tail_window was emitted');
  for (const line of windowEntries) {
    assert.equal(line.data?.sessionId, id);
    for (const key of Object.keys(line.data ?? {})) {
      assert.ok(
        ['sessionId', 'reason', 'requested', 'keptRows', 'droppedRows', 'updatedItemsComplete'].includes(key),
        `tail_window must not log an unexpected payload field: ${key}`,
      );
    }
  }
});
