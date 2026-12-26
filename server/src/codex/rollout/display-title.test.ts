import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { FileKey, TitleOverride } from '../../read-model/title-overrides.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-codex-display-title-'));
const previousHome = process.env.CODEX_HOME;
process.env.CODEX_HOME = root;
const index = path.join(root, 'session_index.jsonl');

const { __resetCodexNamesForTests, codexNamesSnapshot, refreshCodexNames } = await import('./names.js');
const { CODEX_TITLE_OVERRIDE_TTL_MS, resolveCodexDisplayTitle, resolveCodexTitleForSession } = await import(
  './display-title.js'
);
const {
  __titleTtlTimerCountForTests,
  clearAllTitleOverrides,
  clearCodexTitleOverride,
  compareFileKeys,
  getCodexTitleOverride,
  parseFileKey,
  scheduleTitleTtlTimer,
  setCodexTitleOverride,
} = await import('../../read-model/title-overrides.js');

const NOW = 1_800_000_000_000;
const OLD: FileKey = { mtimeMs: 1_700_000_000_000, size: 900 };
const NEW: FileKey = { mtimeMs: 1_700_000_001_000, size: 100 };

function override(overrides: Partial<TitleOverride> = {}): TitleOverride {
  return {
    title: '覆盖标题',
    token: 7,
    baseKey: OLD,
    writeKey: NEW,
    appliedAt: NOW - 1_000,
    ...overrides,
  };
}

test.beforeEach(() => {
  clearAllTitleOverrides();
  __resetCodexNamesForTests();
  fs.rmSync(index, { recursive: true, force: true });
});

test.after(() => {
  clearAllTitleOverrides();
  __resetCodexNamesForTests();
  if (previousHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = previousHome;
  fs.rmSync(root, { recursive: true, force: true });
});

test('file keys compare numerically by mtime then size, not as strings', () => {
  assert.equal(compareFileKeys({ mtimeMs: 10, size: 900 }, { mtimeMs: 10, size: 1000 }) < 0, true);
  assert.equal(compareFileKeys({ mtimeMs: 1000, size: 1 }, { mtimeMs: 999, size: 9_999 }) > 0, true);
  assert.equal(compareFileKeys({ mtimeMs: 10, size: 900 }, { mtimeMs: 10, size: 900 }), 0);
  assert.deepEqual(parseFileKey('1700000000000.5:900'), { mtimeMs: 1700000000000.5, size: 900 });
  assert.equal(parseFileKey('not-a-key'), null);
  assert.equal(parseFileKey('1:'), null);
});

test('no active override shows the runtime name or the rollout fallback', () => {
  const named = resolveCodexDisplayTitle(
    '基准标题',
    { initialized: true, indexKey: OLD, name: '运行时名称' },
    undefined,
    NOW,
  );
  assert.deepEqual(named, { title: '运行时名称', cleared: false });

  const unnamed = resolveCodexDisplayTitle('基准标题', { initialized: true, indexKey: OLD, name: null }, null, NOW);
  assert.deepEqual(unnamed, { title: '基准标题', cleared: false });
});

test('an override confirms and clears when the index carries the same title', () => {
  const resolved = resolveCodexDisplayTitle(
    '基准标题',
    { initialized: true, indexKey: NEW, name: '覆盖标题' },
    override(),
    NOW,
  );
  assert.deepEqual(resolved, { title: '覆盖标题', cleared: true });
});

test('an index key newer than the write evidence is an external rename', () => {
  const numeric = resolveCodexDisplayTitle(
    '基准标题',
    {
      initialized: true,
      // Same mtime, larger size: string ordering would have called `:900` newer.
      indexKey: { mtimeMs: OLD.mtimeMs, size: 1000 },
      name: '外部新标题',
    },
    override({ baseKey: OLD, writeKey: OLD }),
    NOW,
  );
  assert.deepEqual(numeric, { title: '外部新标题', cleared: true });

  const noRuntimeName = resolveCodexDisplayTitle(
    '基准标题',
    { initialized: true, indexKey: NEW, name: null },
    override({ baseKey: OLD, writeKey: OLD }),
    NOW,
  );
  assert.deepEqual(noRuntimeName, { title: '基准标题', cleared: true });
});

test('before stat binds a write key, the base key is the evidence', () => {
  const staleIndex = resolveCodexDisplayTitle(
    '基准标题',
    { initialized: true, indexKey: OLD, name: null },
    override({ writeKey: null }),
    NOW,
  );
  assert.deepEqual(staleIndex, { title: '覆盖标题', cleared: false });

  const newerIndex = resolveCodexDisplayTitle(
    '基准标题',
    { initialized: true, indexKey: NEW, name: '另一个名称' },
    override({ writeKey: null }),
    NOW,
  );
  assert.deepEqual(newerIndex, { title: '另一个名称', cleared: true });
});

test('missing index evidence never clears an active override before the TTL', () => {
  for (const memory of [
    { initialized: false, indexKey: NEW, name: '旧名称' },
    { initialized: true, indexKey: null, name: null },
  ]) {
    const resolved = resolveCodexDisplayTitle('基准标题', memory, override({ writeKey: null }), NOW);
    assert.deepEqual(resolved, { title: '覆盖标题', cleared: false });
  }
  const noBase = resolveCodexDisplayTitle(
    '基准标题',
    { initialized: true, indexKey: NEW, name: '旧名称' },
    override({ baseKey: null, writeKey: null }),
    NOW,
  );
  assert.deepEqual(noBase, { title: '覆盖标题', cleared: false });
});

test('an unconfirmed override expires at the TTL and falls back to the file', () => {
  const justBefore = resolveCodexDisplayTitle(
    '基准标题',
    { initialized: false, indexKey: null, name: null },
    override({ writeKey: null }),
    NOW - 1_000 + CODEX_TITLE_OVERRIDE_TTL_MS - 1,
  );
  assert.deepEqual(justBefore, { title: '覆盖标题', cleared: false });

  const expiredBase = resolveCodexDisplayTitle(
    '基准标题',
    { initialized: false, indexKey: null, name: null },
    override({ writeKey: null }),
    NOW - 1_000 + CODEX_TITLE_OVERRIDE_TTL_MS,
  );
  assert.deepEqual(expiredBase, { title: '基准标题', cleared: true });

  const expiredNamed = resolveCodexDisplayTitle(
    '基准标题',
    { initialized: true, indexKey: OLD, name: '运行时名称' },
    override({ writeKey: null }),
    NOW - 1_000 + CODEX_TITLE_OVERRIDE_TTL_MS,
  );
  assert.deepEqual(expiredNamed, { title: '运行时名称', cleared: true });
});

test('the read-boundary wrapper clears only the resolved override and leaves others', async () => {
  fs.writeFileSync(index, `${JSON.stringify({ id: 'other', thread_name: '别的会话' })}\n`);
  await refreshCodexNames({ force: true });
  const indexKey = codexNamesSnapshot().key;
  assert.ok(indexKey);
  setCodexTitleOverride('session-a', override({ baseKey: indexKey, writeKey: indexKey }));
  setCodexTitleOverride('session-b', override({ token: 8, title: '会话 B', baseKey: indexKey, writeKey: indexKey }));

  // Session A has no matching name and its evidence is not older than the
  // index key, so the override stays active.
  const active = resolveCodexTitleForSession('session-a', '基准标题', NOW);
  assert.deepEqual(active, { title: '覆盖标题', cleared: false });
  assert.equal(getCodexTitleOverride('session-a')?.token, 7);

  // Advance the index beyond the write evidence: A clears, B stays.
  fs.appendFileSync(index, `${JSON.stringify({ id: 'session-a', thread_name: '外部改名' })}\n`);
  await refreshCodexNames({ force: true });
  const cleared = resolveCodexTitleForSession('session-a', '基准标题', NOW);
  assert.deepEqual(cleared, { title: '外部改名', cleared: true });
  assert.equal(getCodexTitleOverride('session-a'), undefined);
  assert.equal(getCodexTitleOverride('session-b')?.title, '会话 B');

  // Clearing with a stale token does not remove the current override.
  assert.equal(clearCodexTitleOverride('session-b', 7), false);
  assert.equal(getCodexTitleOverride('session-b')?.token, 8);
  assert.equal(clearCodexTitleOverride('session-b', 8), true);
});

test('read-boundary clears cancel their own TTL timer without touching a newer override timer', async () => {
  fs.writeFileSync(index, `${JSON.stringify({ id: 'other', thread_name: '别的会话' })}\n`);
  await refreshCodexNames({ force: true });
  let indexKey = codexNamesSnapshot().key;
  assert.ok(indexKey);
  const fired: string[] = [];
  const schedule = (id: string, token: number, ttlMs: number) => {
    scheduleTitleTtlTimer(id, 'codex', token, ttlMs, (sid, _domain, firedToken) => {
      fired.push(`${sid}:${firedToken}`);
      clearCodexTitleOverride(sid, firedToken);
    });
  };

  // Name match: the resolved override clears and cancels its timer.
  fs.appendFileSync(index, `${JSON.stringify({ id: 'session-c', thread_name: '覆盖标题' })}\n`);
  await refreshCodexNames({ force: true });
  indexKey = codexNamesSnapshot().key;
  setCodexTitleOverride('session-c', override({ token: 9, title: '覆盖标题', baseKey: indexKey, writeKey: indexKey }));
  schedule('session-c', 9, 20);
  assert.equal(__titleTtlTimerCountForTests('codex', 'session-c'), 1);
  const byName = resolveCodexTitleForSession('session-c', '基准标题', NOW);
  assert.deepEqual(byName, { title: '覆盖标题', cleared: true });
  assert.equal(getCodexTitleOverride('session-c'), undefined);
  assert.equal(__titleTtlTimerCountForTests('codex', 'session-c'), 0);

  // External update: the resolved override clears and cancels its timer.
  setCodexTitleOverride('session-a', override({ token: 7, baseKey: indexKey, writeKey: indexKey }));
  schedule('session-a', 7, 20);
  assert.equal(__titleTtlTimerCountForTests('codex', 'session-a'), 1);
  fs.appendFileSync(index, `${JSON.stringify({ id: 'session-a', thread_name: '外部改名' })}\n`);
  await refreshCodexNames({ force: true });
  indexKey = codexNamesSnapshot().key;
  const byIndex = resolveCodexTitleForSession('session-a', '基准标题', NOW);
  assert.deepEqual(byIndex, { title: '外部改名', cleared: true });
  assert.equal(getCodexTitleOverride('session-a'), undefined);
  assert.equal(__titleTtlTimerCountForTests('codex', 'session-a'), 0);

  // A newer override on the same session keeps its own timer; stale-token
  // clears leave it alone, and the cancelled older timer never fires.
  setCodexTitleOverride('session-a', override({ token: 10, title: '新覆盖', baseKey: indexKey, writeKey: indexKey }));
  schedule('session-a', 10, 10_000);
  assert.equal(__titleTtlTimerCountForTests('codex', 'session-a'), 1);
  assert.equal(clearCodexTitleOverride('session-a', 7), false);
  assert.equal(__titleTtlTimerCountForTests('codex', 'session-a'), 1);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual(fired, []);
  assert.equal(getCodexTitleOverride('session-a')?.token, 10);
  assert.equal(__titleTtlTimerCountForTests('codex', 'session-a'), 1);
});
