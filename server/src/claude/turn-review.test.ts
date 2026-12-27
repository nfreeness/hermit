import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { Item, SessionDetail } from '@hermit/protocol';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-turn-review-'));
const configDir = path.join(stateDir, 'claude');
const projectDir = path.join(configDir, 'projects', '-private-tmp-hermit-turn-review');
fs.mkdirSync(projectDir, { recursive: true });
process.env.HERMIT_STATE_DIR = stateDir;
process.env.CLAUDE_CONFIG_DIR = configDir;

const {
  withSubagentChanges,
  withSubagentChangesAsync,
  withSubagentTurnChanges,
  subagentChangeCacheStats,
  clearSubagentChangeCache,
  turnByToolUse,
} = await import('./turn-review.js');
await import('./backend.js');
const { __seedSessionIndexForTests } = await import('../read-model/session-index.js');

test.after(() => {
  clearSubagentChangeCache();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

const SESSION = 'turn-review-session';
const CWD = '/private/tmp/hermit-turn-review';
const parentFile = path.join(projectDir, `${SESSION}.jsonl`);
const subagentsDir = path.join(projectDir, SESSION, 'subagents');
fs.mkdirSync(subagentsDir, { recursive: true });
__seedSessionIndexForTests([{ backend: 'claude-code', id: SESSION, file: parentFile }]);

function line(value: Record<string, unknown>): string {
  return `${JSON.stringify({ sessionId: SESSION, cwd: CWD, isSidechain: true, isMeta: false, ...value })}\n`;
}

function childEdit(filePath: string, removed: number, added: number): string {
  return JSON.stringify({
    filePath,
    structuredPatch: [
      {
        oldStart: 1,
        oldLines: removed,
        newStart: 1,
        newLines: added,
        lines: [...Array.from({ length: removed }, () => '-old'), ...Array.from({ length: added }, () => '+new')],
      },
    ],
  });
}

function childRow(filePath: string, removed: number, added: number, minute: number): string {
  return line({
    type: 'user',
    uuid: `c-${minute}`,
    parentUuid: null,
    timestamp: `2026-01-01T10:0${minute}:00.000Z`,
    toolUseResult: JSON.parse(childEdit(filePath, removed, added)),
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'child-tool', content: 'ok' }] },
  });
}

function detail(): SessionDetail {
  return {
    summary: {
      id: SESSION,
      projectId: 'proj',
      projectPath: CWD,
      backend: 'claude-code',
      title: 'review',
      createdAt: '2026-01-01T09:00:00.000Z',
      updatedAt: '2026-01-01T09:10:00.000Z',
      messageCount: 2,
      model: null,
      permissionMode: null,
      costUsd: null,
      size: 100,
    },
    items: [
      {
        kind: 'assistant',
        id: 'a1',
        turnId: 'turn-1',
        blocks: [{ kind: 'tool', id: 'tu1', name: 'Task', input: {} }],
      } as unknown as Item,
    ],
    turns: [{ id: 'turn-1' } as never],
  };
}

test('withSubagentChanges recomputes when the child transcript grows while the parent is unchanged', () => {
  fs.writeFileSync(
    parentFile,
    line({
      type: 'user',
      uuid: 'u1',
      timestamp: '2026-01-01T09:59:00.000Z',
      message: { role: 'user', content: 'delegate' },
    }),
  );
  const childFile = path.join(subagentsDir, 'agent-child1.jsonl');
  fs.writeFileSync(
    path.join(subagentsDir, 'agent-child1.meta.json'),
    JSON.stringify({ agentType: 'general-purpose', description: 'edit files', toolUseId: 'tu1', finished: true }),
  );
  fs.writeFileSync(childFile, childRow(`${CWD}/a.txt`, 1, 1, 0));
  clearSubagentChangeCache();

  const parent = detail();
  const parentBefore = JSON.stringify(parent);
  const first = withSubagentChanges(SESSION, parent);
  const firstSub = first.turns?.[0]?.changes?.subagents?.[0];
  assert.ok(firstSub);
  assert.equal(firstSub!.additions, 1);
  assert.equal(firstSub!.deletions, 1);
  assert.equal(firstSub!.files[0]?.path, 'a.txt');
  assert.equal(JSON.stringify(parent), parentBefore);
  const stats = subagentChangeCacheStats();
  assert.equal(stats.entries, 1);
  assert.ok(stats.bytes > 0);

  // The parent stays byte-identical; only the child file keeps writing.
  fs.appendFileSync(childFile, childRow('/repo/b.txt', 2, 3, 1));
  const childStat = fs.statSync(childFile);
  // Force a distinct snapshot even on filesystems with coarse mtime.
  const bumped = new Date(childStat.mtimeMs + 2000);
  fs.utimesSync(childFile, bumped, bumped);

  const second = withSubagentChanges(SESSION, parent);
  const secondSub = second.turns?.[0]?.changes?.subagents?.[0];
  assert.ok(secondSub);
  assert.equal(secondSub!.additions, 4);
  assert.equal(secondSub!.deletions, 3);
  assert.equal(secondSub!.files.length, 2);
  assert.notEqual(second.turns, first.turns);

  // The compact path precomputes the tool map and must agree.
  const toolTurns = turnByToolUse(parent.items);
  const compact = withSubagentTurnChanges(SESSION, parent.turns!, toolTurns, CWD);
  assert.deepEqual(compact[0]?.changes?.subagents?.[0], secondSub);
});

test('async subagent overlay matches the synchronous attribution', async () => {
  clearSubagentChangeCache();
  const childFile = path.join(subagentsDir, 'agent-child1.jsonl');
  fs.writeFileSync(
    path.join(subagentsDir, 'agent-child1.meta.json'),
    JSON.stringify({ agentType: 'general-purpose', description: 'edit files', toolUseId: 'tu1', finished: true }),
  );
  fs.writeFileSync(childFile, childRow(`${CWD}/async-a.txt`, 1, 2, 2));
  const parent = detail();
  const sync = withSubagentChanges(SESSION, parent);
  const asyncResult = await withSubagentChangesAsync(SESSION, parent);
  assert.deepEqual(asyncResult, sync);
  assert.equal(asyncResult.turns?.[0]?.changes?.subagents?.[0]?.files[0]?.path, 'async-a.txt');

  fs.appendFileSync(childFile, childRow('/repo/async-b.txt', 0, 1, 1));
  const childStat = fs.statSync(childFile);
  const bumped = new Date(childStat.mtimeMs + 2000);
  fs.utimesSync(childFile, bumped, bumped);
  const grown = await withSubagentChangesAsync(SESSION, parent);
  assert.equal(grown.turns?.[0]?.changes?.subagents?.[0]?.files.length, 2);
  assert.deepEqual(grown, withSubagentChanges(SESSION, parent));
});

test('the subagent change cache is bounded independently and clears', () => {
  clearSubagentChangeCache();
  assert.equal(subagentChangeCacheStats().entries, 0);
  assert.equal(subagentChangeCacheStats().bytes, 0);
  fs.writeFileSync(path.join(subagentsDir, 'agent-child1.jsonl'), childRow('/repo/c.txt', 1, 2, 2));
  withSubagentChanges(SESSION, detail());
  const stats = subagentChangeCacheStats();
  assert.equal(stats.entries, 1);
  assert.ok(stats.bytes > 0);
  assert.ok(stats.limitBytes > 0);
  assert.ok(stats.entries <= stats.limitEntries);
  clearSubagentChangeCache();
  assert.equal(subagentChangeCacheStats().entries, 0);
});
