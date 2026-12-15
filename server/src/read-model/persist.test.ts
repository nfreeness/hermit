import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { SessionSummary } from '@hermit/protocol';
import type { ReadModelSnapshot } from './model.js';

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

function snapshot(): ReadModelSnapshot {
  return {
    sessions: new Map([
      [
        's1',
        {
          id: 's1',
          backend: 'claude-code' as const,
          parserVersion: 1,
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
          parserVersion: 1,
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
  assert.equal(loaded.sessions.get('s1')?.parserVersion, 1);
  assert.equal(loaded.units.get('s1')?.[0]?.text, 'hello world');
  assert.equal(loaded.units.has('s2'), false);
  assert.deepEqual([...loaded.discoveredPaths].sort(), ['/tmp/a', '/tmp/b']);
});

test('round-trips ignored negative results without overlapping sessions', async () => {
  const ignored = new Map([
    [
      'agent',
      {
        key: '3:3',
        file: '/tmp/agent.jsonl',
        backend: 'codex' as const,
        parserVersion: 2,
      },
    ],
    [
      's1',
      {
        key: '9:9',
        file: '/tmp/s1.jsonl',
        backend: 'claude-code' as const,
        parserVersion: 1,
      },
    ],
  ]);
  const payload = buildPersisted(snapshot(), ignored);
  assert.deepEqual(payload.ignored.agent, ignored.get('agent'));
  assert.equal(payload.ignored.s1, undefined);
  assert.equal(await savePersisted(payload), true);

  const loaded = loadPersisted();
  assert.ok(loaded);
  assert.deepEqual(loaded.ignored.get('agent'), ignored.get('agent'));
  assert.equal(loaded.ignored.has('s1'), false);
});

test('malformed ignored entries and older versions are not trusted', () => {
  const record = {
    key: '3:3',
    file: '/tmp/agent.jsonl',
    backend: 'claude-code' as const,
    parserVersion: 1,
  };
  const payload = buildPersisted(snapshot(), new Map([['good', record]]));
  for (const version of [7, 9, 10]) {
    fs.writeFileSync(READ_MODEL_FILE, JSON.stringify({ ...payload, version }));
    const loaded = loadPersisted();
    assert.ok(loaded);
    assert.equal(loaded.ignored.size, 0);
  }
  fs.writeFileSync(
    READ_MODEL_FILE,
    JSON.stringify({
      ...payload,
      ignored: {
        good: record,
        s1: { ...record, file: '/tmp/s1.jsonl' },
        badKey: { ...record, key: 1 },
        badFile: { ...record, file: null },
        badBackend: { ...record, backend: 'other' },
        badVersion: { ...record, parserVersion: -1 },
        notObject: 'x',
      },
    }),
  );
  const loaded = loadPersisted();
  assert.ok(loaded);
  assert.deepEqual([...loaded.ignored.keys()], ['good']);
  assert.deepEqual([...loaded.sessions.keys()].sort(), ['s1', 's2']);
});

test('a different version is discarded', () => {
  const payload = buildPersisted(snapshot());
  for (const version of [1, 6, 8, 12]) {
    fs.writeFileSync(READ_MODEL_FILE, JSON.stringify({ ...payload, version }));
    assert.equal(loadPersisted(), null);
  }
});

test('round-trips search truncation metadata', async () => {
  const base = snapshot();
  base.sessions.set('s1', {
    ...base.sessions.get('s1')!,
    unitsTruncated: true,
    unitsDropped: 7,
  });
  assert.equal(await savePersisted(buildPersisted(base)), true);
  const loaded = loadPersisted();
  assert.ok(loaded);
  assert.equal(loaded.sessions.get('s1')?.unitsTruncated, true);
  assert.equal(loaded.sessions.get('s1')?.unitsDropped, 7);
  assert.equal(loaded.sessions.get('s2')?.unitsTruncated, undefined);
});

test('malformed truncation metadata drops the session; flags without units are cleared', () => {
  const payload = buildPersisted(snapshot());
  const good = payload.sessions.s1!;
  fs.writeFileSync(
    READ_MODEL_FILE,
    JSON.stringify({
      ...payload,
      sessions: {
        ...payload.sessions,
        badType: { ...good, key: '/tmp/bad-type', unitsTruncated: 'yes' },
        badDroppedType: { ...good, key: '/tmp/bad-dropped', unitsDropped: '3' },
        badDroppedValue: { ...good, key: '/tmp/bad-dropped-value', unitsDropped: -1 },
        badDroppedFraction: { ...good, key: '/tmp/bad-dropped-frac', unitsDropped: 1.5 },
        s2: { ...payload.sessions.s2, unitsTruncated: true, unitsDropped: 2 },
      },
      units: { s1: payload.units.s1 },
    }),
  );
  const loaded = loadPersisted();
  assert.ok(loaded);
  assert.deepEqual([...loaded.sessions.keys()], ['s1', 's2']);
  const s2 = loaded.sessions.get('s2');
  assert.equal(s2?.unitsTruncated, undefined);
  assert.equal(s2?.unitsDropped, undefined);
});

test('a v10 projection loads stale entries without search truncation flags', () => {
  const base = snapshot();
  base.sessions.set('s1', {
    ...base.sessions.get('s1')!,
    unitsTruncated: true,
    unitsDropped: 4,
  });
  const payload = buildPersisted(base);
  fs.writeFileSync(READ_MODEL_FILE, JSON.stringify({ ...payload, version: 10 }));
  const loaded = loadPersisted();
  assert.ok(loaded);
  assert.equal(loaded.sessions.get('s1')?.parserVersion, 0);
  assert.equal(loaded.sessions.get('s1')?.unitsTruncated, undefined);
  assert.equal(loaded.sessions.get('s1')?.unitsDropped, undefined);
  assert.equal(loaded.units.get('s1')?.[0]?.text, 'hello world');
});

test('v7, v9 and v10 projections load as stale entries without a parser version', () => {
  const payload = buildPersisted(snapshot());
  const oldSessions = Object.fromEntries(
    Object.entries(payload.sessions).map(([id, session]) => {
      const { parserVersion: _parserVersion, ...rest } = session;
      return [id, rest];
    }),
  );
  for (const version of [7, 9, 10]) {
    fs.writeFileSync(READ_MODEL_FILE, JSON.stringify({ ...payload, version, sessions: oldSessions }));
    const loaded = loadPersisted();
    assert.ok(loaded);
    assert.deepEqual([...loaded.sessions.keys()].sort(), ['s1', 's2']);
    for (const session of loaded.sessions.values()) {
      assert.equal(session.parserVersion, 0);
    }
    assert.equal(loaded.units.get('s1')?.[0]?.text, 'hello world');
  }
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
          parserVersion: 1,
          substantive: true,
          summary: summary('good', '/tmp/a'),
        },
        missingVersion: {
          key: '2:2',
          file: '/tmp/missing.jsonl',
          backend: 'claude-code',
          substantive: true,
          summary: summary('missingVersion', '/tmp/a'),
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
