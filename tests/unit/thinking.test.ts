import assert from 'node:assert/strict';
import test from 'node:test';
import { thinkingSummary } from '../../web/src/utils/thinking.ts';

test('a settled block previews its first non-empty line', () => {
  assert.equal(thinkingSummary('第一行\n第二行'), '第一行');
  assert.equal(thinkingSummary('\r\n  第一行  \r\n第二行'), '第一行');
  assert.equal(thinkingSummary('只有一行'), '只有一行');
  assert.equal(thinkingSummary('  \n  '), '');
});

test('a preview drops Markdown emphasis markers', () => {
  assert.equal(thinkingSummary('**重点**\n细节'), '重点');
  assert.equal(thinkingSummary('前 **中** 后\n细节'), '前 中 后');
});

// A running block has no content preview at all: it shows its clock. That is
// why this module no longer has a streaming mode — the last completed paragraph
// used to change with every paragraph, which is the churn the row must not do.
test('the preview never depends on how far the block has streamed', () => {
  assert.equal(thinkingSummary('第一段\n\n第二段\n细节'), '第一段');
  assert.equal(thinkingSummary('第一段\n第二段还没写完'), '第一段');
});
