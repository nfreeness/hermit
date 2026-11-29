import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  agentFileChanges,
  changeFromToolResult,
  foldTurnChanges,
  mergeFileChange,
  subagentFileDiff,
  turnFileDiff,
} from './changes.js';
import { parseSessionFile } from './parser.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-changes-test-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

let sequence = 0;
function transcript(rows: Record<string, unknown>[]): { file: string; id: string } {
  sequence += 1;
  const id = `changes-${sequence}`;
  const file = path.join(dir, `${id}.jsonl`);
  let previous: string | null = null;
  const body = rows
    .map((row, index) => {
      const uuid = typeof row.uuid === 'string' ? row.uuid : `row-${id}-${index}`;
      const value = {
        sessionId: id,
        cwd: dir,
        timestamp: `2026-01-01T00:00:${String(index).padStart(2, '0')}.000Z`,
        parentUuid: previous,
        ...row,
        uuid,
      };
      previous = uuid;
      return JSON.stringify(value);
    })
    .join('\n');
  fs.writeFileSync(file, `${body}\n`);
  return { file, id };
}

const editResult = (filePath: string, lines: string[], oldLines: number, newLines: number) => ({
  filePath,
  oldString: 'old',
  newString: 'new',
  structuredPatch: [{ oldStart: 1, oldLines, newStart: 1, newLines, lines }],
});

test('one edit folds its patch counts and display path', () => {
  const absolute = path.join(dir, 'a.txt');
  const change = changeFromToolResult('Edit', {
    filePath: absolute,
    structuredPatch: [
      { oldStart: 1, oldLines: 2, newStart: 1, newLines: 3, lines: [' same', '-gone', '+new', '+extra'] },
    ],
  });
  assert.ok(change);
  assert.equal(change.status, 'modified');
  assert.equal(change.additions, 2);
  assert.equal(change.deletions, 1);
  const changes = foldTurnChanges('t1', [change], dir);
  assert.ok(changes);
  assert.equal(changes.total, 1);
  assert.equal(changes.files[0]?.path, 'a.txt');
  assert.equal(changes.additions, 2);
  assert.equal(changes.deletions, 1);
});

test('Write create counts its content when the patch is empty', () => {
  const absolute = path.join(dir, 'new.txt');
  const change = changeFromToolResult('Write', {
    type: 'create',
    filePath: absolute,
    content: 'one\ntwo\n',
  });
  assert.ok(change);
  assert.equal(change.status, 'added');
  assert.equal(change.additions, 2);
  assert.equal(change.deletions, 0);
});

test('repeated edits to one file keep a single row with summed counts', () => {
  const absolute = path.join(dir, 'b.txt');
  const first = changeFromToolResult('Edit', editResult(absolute, ['-a', '+b'], 1, 1));
  const second = changeFromToolResult('Edit', editResult(absolute, ['+c'], 0, 1));
  assert.ok(first && second);
  const merged = mergeFileChange(first, second);
  assert.equal(merged.edits, 2);
  assert.equal(merged.additions, 2);
  assert.equal(merged.deletions, 1);
  const changes = foldTurnChanges('t1', [merged], dir);
  assert.ok(changes);
  assert.equal(changes.total, 1);
});

test('a turn stores its changes in the parsed TurnInfo', () => {
  const absolute = path.join(dir, 'edited.txt');
  const { file, id } = transcript([
    { type: 'user', uuid: 'turn-1', promptId: 'p1', message: { role: 'user', content: 'do it' } },
    {
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tool-1', name: 'Edit', input: {} }],
      },
    },
    {
      type: 'user',
      promptId: 'p1',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'ok' }],
      },
      toolUseResult: editResult(absolute, ['-old', '+new', '+extra'], 1, 2),
    },
  ]);
  const parsed = parseSessionFile(file, id, true);
  const turn = parsed.turns.find((candidate) => candidate.id === 'turn-1');
  assert.ok(turn?.changes);
  assert.equal(turn.changes.total, 1);
  assert.equal(turn.changes.files[0]?.path, 'edited.txt');
  assert.equal(turn.changes.additions, 2);
  assert.equal(turn.changes.deletions, 1);
});

test('turnFileDiff reads the recorded hunks back for that prompt only', () => {
  const first = path.join(dir, 'one.txt');
  const second = path.join(dir, 'two.txt');
  const { file } = transcript([
    { type: 'user', uuid: 'turn-1', promptId: 'p1', message: { role: 'user', content: 'first' } },
    {
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tool-1', name: 'Edit', input: {} }],
      },
    },
    {
      type: 'user',
      promptId: 'p1',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'ok' }],
      },
      toolUseResult: editResult(first, ['-old', '+new'], 1, 1),
    },
    { type: 'user', uuid: 'turn-2', promptId: 'p2', message: { role: 'user', content: 'second' } },
    {
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tool-2', name: 'Edit', input: {} }],
      },
    },
    {
      type: 'user',
      promptId: 'p2',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tool-2', content: 'ok' }],
      },
      toolUseResult: editResult(second, ['+only'], 0, 1),
    },
  ]);
  const diff = turnFileDiff(file, 'turn-1', 'one.txt', dir);
  assert.ok(diff);
  assert.equal(diff.edits, 1);
  assert.equal(diff.additions, 1);
  assert.equal(diff.deletions, 1);
  assert.deepEqual(diff.hunks[0]?.lines, ['-old', '+new']);
  assert.equal(turnFileDiff(file, 'turn-1', 'two.txt', dir), null);
});

test('turnFileDiff follows the turn window when promptId changes mid-turn', () => {
  const one = path.join(dir, 'one.txt');
  const other = path.join(dir, 'other.txt');
  const { file } = transcript([
    { type: 'user', uuid: 'turn-1', promptId: 'p1', message: { role: 'user', content: 'go' } },
    {
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tool-1', name: 'Edit', input: {} }],
      },
    },
    {
      type: 'user',
      promptId: 'p1',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'ok' }],
      },
      toolUseResult: editResult(one, ['+a'], 0, 1),
    },
    // An injected notification starts a new prompt id but the turn continues.
    {
      type: 'user',
      promptId: 'p2',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tool-2', content: 'ok' }],
      },
      toolUseResult: editResult(one, ['+b'], 0, 1),
    },
    { type: 'user', uuid: 'turn-2', promptId: 'p3', message: { role: 'user', content: 'next' } },
    {
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tool-3', name: 'Edit', input: {} }],
      },
    },
    {
      type: 'user',
      promptId: 'p3',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tool-3', content: 'ok' }],
      },
      toolUseResult: editResult(other, ['+later'], 0, 1),
    },
  ]);
  const diff = turnFileDiff(file, 'turn-1', 'one.txt', dir, {
    since: '2026-01-01T00:00:00.000Z',
    until: '2026-01-01T00:00:03.000Z',
  });
  assert.ok(diff);
  assert.equal(diff.edits, 2);
  assert.equal(diff.additions, 2);
  assert.equal(
    turnFileDiff(file, 'turn-1', 'other.txt', dir, {
      since: '2026-01-01T00:00:00.000Z',
      until: '2026-01-01T00:00:03.000Z',
    }),
    null,
  );
});

test('subagentFileDiff reads the whole agent transcript', () => {
  const early = path.join(dir, 'early.txt');
  const late = path.join(dir, 'late.txt');
  const { file } = transcript([
    {
      type: 'user',
      isSidechain: true,
      promptId: 'p1',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }] },
      toolUseResult: editResult(early, ['+early'], 0, 1),
    },
    {
      type: 'user',
      isSidechain: true,
      promptId: 'p1',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'y', content: 'ok' }] },
      toolUseResult: editResult(late, ['+late'], 0, 1),
    },
  ]);
  // Resumed agents keep appending here; every edit counts as that launch's
  // work, including ones written after the parent turn ended.
  assert.equal(subagentFileDiff(file, 'early.txt', dir)?.additions, 1);
  assert.equal(subagentFileDiff(file, 'late.txt', dir)?.additions, 1);
});

test('agentFileChanges merges one path across turns and sidechain rows', () => {
  const shared = path.join(dir, 'shared.txt');
  const other = path.join(dir, 'other.txt');
  const { file } = transcript([
    {
      type: 'user',
      isSidechain: true,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }] },
      toolUseResult: editResult(shared, ['+a', '-b'], 1, 1),
    },
    {
      type: 'user',
      isSidechain: true,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'y', content: 'ok' }] },
      toolUseResult: editResult(shared, ['+c'], 0, 1),
    },
    {
      type: 'user',
      isSidechain: true,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'z', content: 'ok' }] },
      toolUseResult: editResult(other, ['+d'], 0, 1),
    },
  ]);
  const files = agentFileChanges(file, dir);
  assert.equal(files.length, 2);
  const merged = files.find((entry) => entry.path === 'shared.txt');
  assert.ok(merged);
  assert.equal(merged.additions, 2);
  assert.equal(merged.deletions, 1);
  assert.equal(merged.edits, 2);
});

test('the main-agent diff does not claim inline sidechain edits', () => {
  const side = path.join(dir, 'side.txt');
  const { file } = transcript([
    { type: 'user', uuid: 'turn-1', promptId: 'p1', message: { role: 'user', content: 'go' } },
    {
      type: 'user',
      uuid: 'r1',
      promptId: 'p1',
      isSidechain: true,
      parentUuid: 'turn-1',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }] },
      toolUseResult: editResult(side, ['+side'], 0, 1),
    },
  ]);
  assert.equal(turnFileDiff(file, 'turn-1', 'side.txt', dir), null);
});

test('opaque tools never become file changes', () => {
  assert.equal(changeFromToolResult('Bash', { stdout: 'ok' }), null);
  assert.equal(changeFromToolResult('Read', { file: { filePath: '/tmp/a' } }), null);
});

test('a Bash call beside a recorded edit marks the turn as partial', () => {
  const absolute = path.join(dir, 'partial.txt');
  const { file, id } = transcript([
    { type: 'user', uuid: 'turn-1', promptId: 'p1', message: { role: 'user', content: 'do it' } },
    {
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'bash-1', name: 'Bash', input: {} }],
      },
    },
    {
      type: 'user',
      promptId: 'p1',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'bash-1', content: 'ok' }],
      },
      toolUseResult: { stdout: 'ok', stderr: '', interrupted: false },
    },
    {
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'edit-1', name: 'Edit', input: {} }],
      },
    },
    {
      type: 'user',
      promptId: 'p1',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'edit-1', content: 'ok' }],
      },
      toolUseResult: editResult(absolute, ['+new'], 0, 1),
    },
  ]);
  const parsed = parseSessionFile(file, id, true);
  const turn = parsed.turns.find((candidate) => candidate.id === 'turn-1');
  assert.deepEqual(turn?.changes?.partial, ['opaque-tool']);
});

test('an opaque result that lands in a later turn marks its own turn', () => {
  const absolute = path.join(dir, 'background.txt');
  const { file, id } = transcript([
    { type: 'user', uuid: 'turn-1', promptId: 'p1', message: { role: 'user', content: 'do it' } },
    {
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'edit-1', name: 'Edit', input: {} }],
      },
    },
    {
      type: 'user',
      promptId: 'p1',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'edit-1', content: 'ok' }],
      },
      toolUseResult: editResult(absolute, ['+new'], 0, 1),
    },
    {
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'bash-1', name: 'Bash', input: {} }],
      },
    },
    { type: 'user', uuid: 'turn-2', promptId: 'p2', message: { role: 'user', content: 'next' } },
    {
      type: 'user',
      promptId: 'p1',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'bash-1', content: 'ok' }],
      },
      toolUseResult: { stdout: 'ok', stderr: '' },
    },
  ]);
  const parsed = parseSessionFile(file, id, true);
  const first = parsed.turns.find((candidate) => candidate.id === 'turn-1');
  const second = parsed.turns.find((candidate) => candidate.id === 'turn-2');
  assert.deepEqual(first?.changes?.partial, ['opaque-tool']);
  assert.equal(second?.changes, undefined);
});

test('an interrupted turn marks its change list as partial', () => {
  const absolute = path.join(dir, 'interrupted.txt');
  const { file, id } = transcript([
    { type: 'user', uuid: 'turn-1', promptId: 'p1', message: { role: 'user', content: 'do it' } },
    {
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'edit-1', name: 'Edit', input: {} }],
      },
    },
    {
      type: 'user',
      promptId: 'p1',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'edit-1', content: 'ok' }],
      },
      toolUseResult: editResult(absolute, ['+new'], 0, 1),
    },
    { type: 'user', message: { role: 'user', content: '[Request interrupted by user]' } },
  ]);
  const parsed = parseSessionFile(file, id, true);
  const turn = parsed.turns.find((candidate) => candidate.id === 'turn-1');
  assert.equal(turn?.aborted, true);
  assert.deepEqual(turn?.changes?.partial, ['interrupted']);
});
