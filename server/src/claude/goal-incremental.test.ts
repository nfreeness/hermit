import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-goal-cache-test-'));
process.env.HERMIT_STATE_DIR = stateDir;
process.env.CLAUDE_CONFIG_DIR = path.join(stateDir, 'claude');

const { readGoalIncremental, invalidateSession, __goalCacheStats } = await import('./parser.js');
const { MAX_INCREMENTAL_APPEND_BYTES, MAX_INDEX_LINE_BYTES } = await import('../transcript/read.js');

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

const CWD = '/private/tmp/hermit-goal-cache';

function row(value: Record<string, unknown>): string {
  return `${JSON.stringify({ cwd: CWD, isSidechain: false, isMeta: false, ...value })}\n`;
}

function user(uuid: string, parent?: string): string {
  return row({
    type: 'user',
    uuid,
    ...(parent ? { parentUuid: parent } : {}),
    message: { role: 'user', content: 'hi' },
  });
}

function assistant(uuid: string, parent: string): string {
  return row({
    type: 'assistant',
    uuid,
    parentUuid: parent,
    message: { id: `msg-${uuid}`, model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'ok' }] },
  });
}

function goalAttachment(uuid: string, condition: string, extra: Record<string, unknown> = {}): string {
  return row({
    type: 'attachment',
    uuid,
    attachment: {
      type: 'goal_status',
      condition,
      met: false,
      ...extra,
    },
  });
}

function clearAttachment(uuid: string): string {
  return row({
    type: 'attachment',
    uuid,
    attachment: { type: 'goal_status', condition: 'old', sentinel: true, met: true },
  });
}

function clearUser(uuid: string, parent: string): string {
  return row({
    type: 'user',
    uuid,
    parentUuid: parent,
    message: { role: 'user', content: '<command-name>/goal</command-name><command-args>clear</command-args>' },
  });
}

function fileFor(name: string): string {
  return path.join(stateDir, `${name}.jsonl`);
}

test('append reads only new bytes and tracks goalRevision', () => {
  const id = 'goal-append';
  const file = fileFor(id);
  const base = user('u1') + assistant('a1', 'u1') + goalAttachment('g1', '测试通过');
  fs.writeFileSync(file, base);
  const fullBefore = __goalCacheStats.fullBuilds;
  const incBefore = __goalCacheStats.increments;

  const first = readGoalIncremental(id, file);
  assert.equal(first?.goal?.condition, '测试通过');
  assert.equal(first?.goal?.active, true);
  assert.equal(first?.revision, 3);
  assert.equal(__goalCacheStats.fullBuilds, fullBefore + 1);

  // Same-value goal updates still advance the revision.
  fs.appendFileSync(file, goalAttachment('g2', '测试通过'));
  const second = readGoalIncremental(id, file);
  assert.equal(second?.goal?.condition, '测试通过');
  assert.equal(second?.revision, 4);
  assert.equal(second?.generation, first?.generation);
  assert.equal(__goalCacheStats.fullBuilds, fullBefore + 1);
  assert.equal(__goalCacheStats.increments, incBefore + 1);

  // A partial trailing line is buffered without advancing offset/revision.
  const next = clearAttachment('g3');
  const split = Math.floor(next.length / 2);
  fs.appendFileSync(file, next.slice(0, split));
  const partial = readGoalIncremental(id, file);
  assert.equal(partial?.goal?.condition, '测试通过');
  assert.equal(partial?.revision, 4);
  assert.equal(__goalCacheStats.fullBuilds, fullBefore + 1);

  fs.appendFileSync(file, next.slice(split));
  const cleared = readGoalIncremental(id, file);
  assert.equal(cleared?.goal, null);
  assert.equal(cleared?.revision, 5);
  assert.equal(__goalCacheStats.fullBuilds, fullBefore + 1);
});

test('a new goal after a confirmed clear replaces null', () => {
  const id = 'goal-clear-replace';
  const file = fileFor(id);
  fs.writeFileSync(file, user('u1') + assistant('a1', 'u1') + clearAttachment('g1'));
  let read = readGoalIncremental(id, file);
  assert.equal(read?.goal, null);
  assert.equal(read?.revision, 3);
  fs.appendFileSync(file, goalAttachment('g2', '新目标'));
  read = readGoalIncremental(id, file);
  assert.equal(read?.goal?.condition, '新目标');
  assert.equal(read?.revision, 4);
});

test('never-assigned goal has revision 0', () => {
  const id = 'goal-none';
  const file = fileFor(id);
  fs.writeFileSync(file, user('u1') + assistant('a1', 'u1'));
  const read = readGoalIncremental(id, file);
  assert.equal(read?.goal, null);
  assert.equal(read?.revision, 0);
});

test('active user clear counts, duplicate uuid and inactive clear do not', () => {
  const id = 'goal-clear-rules';
  const file = fileFor(id);
  fs.writeFileSync(
    file,
    user('u1') +
      // Inactive branch row (a sibling of the active leaf, written first).
      row({
        type: 'user',
        uuid: 'dead1',
        parentUuid: 'u1',
        message: { role: 'user', content: '<command-name>/goal</command-name><command-args>clear</command-args>' },
      }) +
      assistant('a1', 'u1') +
      goalAttachment('g1', '目标'),
  );
  let read = readGoalIncremental(id, file);
  assert.equal(read?.goal?.active, true);
  assert.equal(read?.revision, 4);
  // An active wrapped user clear clears and advances.
  fs.appendFileSync(file, clearUser('c1', 'a1'));
  read = readGoalIncremental(id, file);
  assert.equal(read?.goal, null);
  assert.equal(read?.revision, 5);
  // A duplicate of an active row is skipped by uuid and does not advance.
  fs.appendFileSync(file, clearUser('c1', 'a1'));
  read = readGoalIncremental(id, file);
  assert.equal(read?.goal, null);
  assert.equal(read?.revision, 5);
});

test('compact boundary and rewritten prefix fall back once and rebuild', () => {
  const id = 'goal-fallback';
  const file = fileFor(id);
  fs.writeFileSync(file, user('u1') + assistant('a1', 'u1') + goalAttachment('g1', '旧目标'));
  const base = readGoalIncremental(id, file);
  assert.equal(base?.goal?.condition, '旧目标');
  const fullBefore = __goalCacheStats.fullBuilds;

  // Compact boundary is not an appendable branch transition.
  fs.appendFileSync(file, row({ type: 'system', uuid: 'cmp1', subtype: 'compact_boundary', parentUuid: 'a1' }));
  fs.appendFileSync(file, goalAttachment('g2', '压缩后'));
  const afterCompact = readGoalIncremental(id, file);
  assert.equal(afterCompact?.generation === base?.generation, false);
  assert.equal(afterCompact?.goal?.condition, '压缩后');
  assert.equal(__goalCacheStats.fullBuilds, fullBefore + 1);

  // Appending after the rebuild stays incremental.
  fs.appendFileSync(file, goalAttachment('g3', '后续'));
  const afterAppend = readGoalIncremental(id, file);
  assert.equal(afterAppend?.generation, afterCompact?.generation);
  assert.equal(afterAppend?.goal?.condition, '后续');
  assert.equal(__goalCacheStats.fullBuilds, fullBefore + 1);

  // Rewriting the head invalidates the cache even when the file grows later.
  const rewritten =
    user('x1') + assistant('xa1', 'x1').replace('"ok"', '"different"') + goalAttachment('xg1', '重写目标');
  fs.writeFileSync(file, rewritten);
  const afterRewrite = readGoalIncremental(id, file);
  assert.equal(afterRewrite?.goal?.condition, '重写目标');
  assert.equal(afterRewrite?.generation === afterAppend?.generation, false);
  assert.equal(__goalCacheStats.fullBuilds, fullBefore + 2);
});

test('a trailing partial line is not consumed by a full build', () => {
  const id = 'goal-tail';
  const file = fileFor(id);
  const goal = goalAttachment('g1', '尾行目标');
  const partial = goalAttachment('g2', '半行目标').slice(0, 20);
  fs.writeFileSync(file, user('u1') + assistant('a1', 'u1') + goal + partial);
  const first = readGoalIncremental(id, file);
  assert.equal(first?.goal?.condition, '尾行目标');
  assert.equal(first?.revision, 3);
  const fullBefore = __goalCacheStats.fullBuilds;
  fs.appendFileSync(file, goalAttachment('g2', '半行目标').slice(20));
  const second = readGoalIncremental(id, file);
  assert.equal(second?.goal?.condition, '半行目标');
  assert.equal(second?.revision, 4);
  assert.equal(__goalCacheStats.fullBuilds, fullBefore);
});

test('a large trailing line is skipped without repeated full builds', () => {
  const id = 'goal-large';
  const file = fileFor(id);
  fs.writeFileSync(file, user('u1') + assistant('a1', 'u1') + goalAttachment('g1', '长行前'));
  const first = readGoalIncremental(id, file);
  assert.equal(first?.goal?.condition, '长行前');
  const fullBefore = __goalCacheStats.fullBuilds;
  const incBefore = __goalCacheStats.increments;

  const hugeLength = MAX_INDEX_LINE_BYTES + 1024;
  const chunkSize = Math.min(MAX_INCREMENTAL_APPEND_BYTES - 1024, 1024 * 1024);
  const chunk = Buffer.alloc(chunkSize, 0x61);
  let written = 0;
  while (written < hugeLength) {
    const length = Math.min(chunkSize, hugeLength - written);
    fs.appendFileSync(file, length === chunkSize ? chunk : chunk.subarray(0, length));
    written += length;
    readGoalIncremental(id, file);
    assert.equal(__goalCacheStats.fullBuilds, fullBefore);
  }
  fs.appendFileSync(file, '\n');
  const still = readGoalIncremental(id, file);
  assert.equal(still?.goal?.condition, '长行前');
  assert.equal(__goalCacheStats.fullBuilds, fullBefore);
  assert.equal(__goalCacheStats.increments > incBefore, true);

  fs.appendFileSync(file, goalAttachment('g2', '长行后'));
  const after = readGoalIncremental(id, file);
  assert.equal(after?.goal?.condition, '长行后');
  assert.equal(__goalCacheStats.fullBuilds, fullBefore);
});

test('a multi-megabyte unfinished line appended in large chunks never rebuilds and loses no rows', () => {
  const id = 'goal-large-chunks';
  const file = fileFor(id);
  fs.writeFileSync(file, user('u1') + assistant('a1', 'u1') + goalAttachment('g1', '长行前'));
  const first = readGoalIncremental(id, file);
  assert.equal(first?.goal?.condition, '长行前');
  assert.equal(first?.revision, 3);
  const fullBefore = __goalCacheStats.fullBuilds;
  const chunkSize = MAX_INCREMENTAL_APPEND_BYTES + 1024;
  const chunk = Buffer.alloc(chunkSize, 0x62);
  // Four >4MB chunks cross the 16MB line cap, so the path covers both the
  // buffered partial and the streaming skip branches without a full build.
  for (let index = 0; index < 4; index += 1) {
    fs.appendFileSync(file, chunk);
    const read = readGoalIncremental(id, file);
    assert.equal(read?.generation, first?.generation);
    assert.equal(read?.goal?.condition, '长行前');
    assert.equal(read?.revision, 3);
    assert.equal(__goalCacheStats.fullBuilds, fullBefore);
  }
  fs.appendFileSync(file, '\n');
  const closed = readGoalIncremental(id, file);
  assert.equal(closed?.generation, first?.generation);
  assert.equal(closed?.goal?.condition, '长行前');
  assert.equal(closed?.revision, 3);
  assert.equal(__goalCacheStats.fullBuilds, fullBefore);

  fs.appendFileSync(file, goalAttachment('g2', '长行后'));
  const after = readGoalIncremental(id, file);
  assert.equal(after?.generation, first?.generation);
  assert.equal(after?.goal?.condition, '长行后');
  assert.equal(after?.revision, 4);
  assert.equal(__goalCacheStats.fullBuilds, fullBefore);
});

test('a complete append over the budget rebuilds once and keeps the same-file generation', () => {
  const id = 'goal-budget';
  const file = fileFor(id);
  fs.writeFileSync(file, user('u1') + assistant('a1', 'u1') + goalAttachment('g1', '预算前'));
  const first = readGoalIncremental(id, file);
  assert.equal(first?.goal?.condition, '预算前');
  assert.equal(first?.revision, 3);
  const fullBefore = __goalCacheStats.fullBuilds;

  const hugeLine = `${'x'.repeat(MAX_INCREMENTAL_APPEND_BYTES + 1024)}\n`;
  fs.appendFileSync(file, hugeLine + goalAttachment('g2', '预算后'));
  const rebuilt = readGoalIncremental(id, file);
  // The complete data exceeds the append budget, so the cache rebuilds once
  // through the streaming full read; the unchanged prefix keeps its generation.
  assert.equal(__goalCacheStats.fullBuilds, fullBefore + 1);
  assert.equal(rebuilt?.generation, first?.generation);
  assert.equal(rebuilt?.goal?.condition, '预算后');
  assert.equal(rebuilt?.revision, 4);

  // Subsequent appends stay incremental on that same generation.
  fs.appendFileSync(file, goalAttachment('g3', '后续'));
  const next = readGoalIncremental(id, file);
  assert.equal(__goalCacheStats.fullBuilds, fullBefore + 1);
  assert.equal(next?.generation, first?.generation);
  assert.equal(next?.goal?.condition, '后续');
  assert.equal(next?.revision, 5);
});

test('invalidation clears the cache while LRU eviction keeps the same file generation', () => {
  const id = 'goal-lru';
  const file = fileFor(id);
  fs.writeFileSync(file, user('u1') + assistant('a1', 'u1') + goalAttachment('g1', 'LRU'));
  const first = readGoalIncremental(id, file);
  assert.ok(first);
  // Push the entry out of the 16-session LRU with unrelated sessions.
  for (let i = 0; i < 20; i += 1) {
    const other = `goal-other-${i}`;
    const otherFile = fileFor(other);
    fs.writeFileSync(otherFile, user('o1') + assistant('oa1', 'o1') + goalAttachment('og1', `其他${i}`));
    readGoalIncremental(other, otherFile);
  }
  const relied = readGoalIncremental(id, file);
  assert.equal(relied?.generation, first?.generation);
  assert.equal(relied?.goal?.condition, 'LRU');

  invalidateSession(id);
  const afterInvalidate = readGoalIncremental(id, file);
  assert.equal(afterInvalidate?.generation === relied?.generation, false);

  // Same-size different content with the same row count must not keep the old generation.
  const before = readGoalIncremental(id, file);
  fs.writeFileSync(file, user('u1') + assistant('a1', 'u1') + goalAttachment('g1', 'LR2'));
  const changed = readGoalIncremental(id, file);
  assert.equal(changed?.goal?.condition, 'LR2');
  assert.equal(changed?.generation === before?.generation, false);
});

test('missing files read as undefined, not a cleared goal', () => {
  const read = readGoalIncremental('goal-missing', fileFor('goal-missing'));
  assert.equal(read, undefined);
});

test('detail items stay identical while the goal cache advances', async () => {
  const id = 'goal-detail-independent';
  const file = fileFor(id);
  fs.writeFileSync(file, user('u1') + assistant('a1', 'u1') + goalAttachment('g1', '独立缓存'));
  const { parseSessionFile } = await import('./parser.js');
  const before = parseSessionFile(file, id, true);
  readGoalIncremental(id, file);
  fs.appendFileSync(file, goalAttachment('g2', '独立缓存2'));
  readGoalIncremental(id, file);
  const after = parseSessionFile(file, id, true);
  assert.equal(after.summary.goal?.condition, '独立缓存2');
  assert.equal(before.summary.goal?.condition, '独立缓存');
  assert.equal(
    before.items.some((item) => item.kind === 'user'),
    after.items.some((item) => item.kind === 'user'),
  );
});
