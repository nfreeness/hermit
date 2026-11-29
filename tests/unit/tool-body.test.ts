import assert from 'node:assert/strict';
import test from 'node:test';
import { toolInputText, toolPlainBody } from '../../web/src/utils/tools.ts';

test('readable results render without a card', () => {
  assert.equal(toolPlainBody('Read', 'file contents'), true);
  assert.equal(toolPlainBody('Grep', 'match list'), true);
  assert.equal(toolPlainBody('WebFetch', 'page text'), true);
  assert.equal(toolPlainBody('WebSearch', 'results'), true);
});

test('a call with no result keeps the card that holds its input', () => {
  assert.equal(toolPlainBody('Read', undefined), false);
});

test('raw payload tools keep the input/output card', () => {
  assert.equal(toolPlainBody('Bash', 'Exit code 0'), false);
  assert.equal(toolPlainBody('Edit', 'Edited 1 file'), false);
  assert.equal(toolPlainBody('mcp__server__tool', 'ok'), false);
});

test('a shell call shows its command instead of wrapper JSON', () => {
  assert.equal(toolInputText('Bash', { command: 'pnpm test', description: '跑测试' }), 'pnpm test');
});

test('other calls show their input as JSON', () => {
  assert.match(toolInputText('Read', { file_path: '/a/b.ts' }), /"file_path": "\/a\/b\.ts"/);
  assert.equal(toolInputText('Bash', { description: '没有 command' }), '{\n  "description": "没有 command"\n}');
});
