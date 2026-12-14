import assert from 'node:assert/strict';
import test from 'node:test';
import { commandEntry, leadingCommand } from '../../web/src/utils/commandTokens.ts';
import type { SlashEntry } from '../../web/src/utils/slashCommands.ts';

const ENTRIES: SlashEntry[] = [
  { kind: 'command', name: 'goal', description: '为目标设置完成条件' },
  { kind: 'command', name: '/compact', aliases: ['cmp'] },
  { kind: 'skill', name: 'zoho-support-mailbox', description: '客服邮箱' },
];

test('the leading catalog command is the token; its argument stays text', () => {
  assert.deepEqual(leadingCommand('/goal 所有测试通过', ENTRIES), {
    token: '/goal',
    name: 'goal',
    start: 0,
    end: 5,
    description: '为目标设置完成条件',
  });
  assert.deepEqual(leadingCommand('/zoho-support-mailbox', ENTRIES), {
    token: '/zoho-support-mailbox',
    name: 'zoho-support-mailbox',
    start: 0,
    end: 21,
    description: '客服邮箱',
  });
});

test('a name with no catalog entry stays prose', () => {
  assert.equal(leadingCommand('/goalkeeper 说明', ENTRIES), null);
  assert.equal(leadingCommand('/nope', ENTRIES), null);
  // A command only counts at the start of the prompt.
  assert.equal(leadingCommand('请用 /goal 说明', ENTRIES), null);
});

test('leading whitespace stays outside the token', () => {
  assert.deepEqual(leadingCommand('  /goal 条件', ENTRIES), {
    token: '/goal',
    name: 'goal',
    start: 2,
    end: 7,
    description: '为目标设置完成条件',
  });
});

test('an alias resolves to its catalog command but keeps the typed spelling', () => {
  assert.deepEqual(leadingCommand('/cmp 现在', ENTRIES), {
    token: '/cmp',
    name: 'cmp',
    start: 0,
    end: 4,
  });
  assert.equal(commandEntry('/compact', ENTRIES)?.name, '/compact');
  assert.equal(commandEntry('cmp', ENTRIES)?.name, '/compact');
  assert.equal(commandEntry('missing', ENTRIES), null);
});

test('a command needs a boundary before its argument', () => {
  assert.equal(leadingCommand('/goal:现在', ENTRIES), null);
  assert.equal(leadingCommand('/goal', ENTRIES)?.end, 5);
});
