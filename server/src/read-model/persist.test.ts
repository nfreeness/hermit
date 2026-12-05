import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { SessionSummary } from '@hermit/protocol';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-persist-'));
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.HERMIT_CONFIG_FILE = path.join(root, 'config.json');
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
fs.mkdirSync(path.join(root, 'state'), { recursive: true });

const { READ_MODEL_FILE, READ_MODEL_VERSION, buildPersisted, loadPersisted, savePersisted } = await import(
  './persist.js'
);

test.after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function summary(id: string, projectPath: string): SessionSummary {
  return {
    id,
    projectId: 'p',
    projectPath,
    title: id,
    createdAt: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
    messageCount: 1,
    model: null,
    permissionMode: null,
    costUsd: null,
    size: 1,
    goal: null,
    context: null,
  };
}

function snapshot() {
  return {
    sessions: new Map([
      [
        's1',
        {
          id: 's1',
          backend: 'claude-code' as const,
          file: '/tmp/s1.jsonl',
          key: '1:1',
          summary: summary('s1', '/tmp/a'),
          substantive: true,
          units: [
            {
              id: 'user:u1',
              itemId: 'u1',
              role: 'user' as const,
              timestamp: null,
              text: 'hello world',
            },
          ],
        },
      ],
      [
        's2',
        {
          id: 's2',
          backend: 'claude-code' as const,
          file: '/tmp/s2.jsonl',
          key: '2:2',
          summary: summary('s2', '/tmp/b'),
          substantive: true,
        },
      ],
    ]),
    discoveredPaths: new Set<string>(),
    builtAt: null,
  };
}

test('round-trips sessions and visible text', async () => {
  const payload = buildPersisted(snapshot());
  assert.deepEqual(payload.discoveredPaths.sort(), ['/tmp/a', '/tmp/b']);
  assert.equal(await savePersisted(payload), true);

  const loaded = loadPersisted();
  assert.ok(loaded);
  assert.equal(loaded.sessions.get('s1')?.summary.title, 's1');
  assert.equal(loaded.units.get('s1')?.[0]?.text, 'hello world');
  assert.equal(loaded.units.has('s2'), false);
  assert.deepEqual([...loaded.discoveredPaths].sort(), ['/tmp/a', '/tmp/b']);
});

test('a different version is discarded', () => {
  const payload = buildPersisted(snapshot());
  fs.writeFileSync(READ_MODEL_FILE, JSON.stringify({ ...payload, version: 1 }));
  assert.equal(loadPersisted(), null);
});

test('a corrupt file is discarded, not trusted', () => {
  fs.writeFileSync(READ_MODEL_FILE, '{"version":2,"sessions":');
  assert.equal(loadPersisted(), null);
});

test('malformed units and sessions are dropped individually', () => {
  fs.writeFileSync(
    READ_MODEL_FILE,
    JSON.stringify({
      version: READ_MODEL_VERSION,
      builtAt: '2026-01-01T00:00:00.000Z',
      visibility: 'manual',
      claimedSignature: '',
      hiddenSignature: '',
      discoveredPaths: ['/tmp/a'],
      sessions: {
        good: {
          key: '1:1',
          file: '/tmp/good.jsonl',
          backend: 'claude-code',
          substantive: true,
          summary: summary('good', '/tmp/a'),
        },
        bad: { key: 1, file: null },
      },
      units: {
        good: [{ id: 'u', itemId: 'i', role: 'user', timestamp: null, text: 'ok' }],
        missing: [{ id: 'u', itemId: 'i', role: 'user', timestamp: null, text: 'no session' }],
        broken: [{ id: 'u', itemId: 'i', role: 'nope', timestamp: null, text: 'bad role' }],
      },
    }),
  );
  const loaded = loadPersisted();
  assert.ok(loaded);
  assert.deepEqual([...loaded.sessions.keys()], ['good']);
  assert.deepEqual([...loaded.units.keys()], ['good']);
});
