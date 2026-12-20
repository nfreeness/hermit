import assert from 'node:assert/strict';
import test from 'node:test';
import type { MdNode } from '../../web/src/utils/file-links.ts';
import { joinCjkSoftBreaks, remarkCjkSoftBreaks } from '../../packages/protocol/src/cjk-soft-breaks.ts';
import { markdownPlainBlocks } from '../../web/src/utils/markdownText.ts';

test('soft breaks between Chinese characters or full-width punctuation disappear', () => {
  assert.equal(joinCjkSoftBreaks('和\n子代理'), '和子代理');
  assert.equal(joinCjkSoftBreaks('对话、\n子代理'), '对话、子代理');
  assert.equal(joinCjkSoftBreaks('界面语言\n「默认」'), '界面语言「默认」');
  assert.equal(joinCjkSoftBreaks('第一行\n第二行\n第三行'), '第一行第二行第三行');
  assert.equal(joinCjkSoftBreaks('中文\r\n中文\r\n中文'), '中文中文中文');
  assert.equal(joinCjkSoftBreaks('没有换行'), '没有换行');
});

test('other soft breaks keep the space CommonMark gives them', () => {
  assert.equal(joinCjkSoftBreaks('接入 Codex\nworks'), '接入 Codex\nworks');
  assert.equal(joinCjkSoftBreaks('word\n中文'), 'word\n中文');
  assert.equal(joinCjkSoftBreaks('中文\nword'), '中文\nword');
  assert.equal(joinCjkSoftBreaks('line one\nline two'), 'line one\nline two');
});

test('remarkCjkSoftBreaks rewrites text nodes and leaves code untouched', () => {
  const tree: MdNode = {
    type: 'root',
    children: [
      {
        type: 'paragraph',
        children: [
          { type: 'text', value: '会话列表、\n子代理' },
          { type: 'emphasis', children: [{ type: 'text', value: '保持\n原样' }] },
          { type: 'code', value: '中文\n中文' },
        ],
      },
    ],
  };
  remarkCjkSoftBreaks()(tree);
  const paragraph = tree.children?.[0];
  assert.equal(paragraph?.children?.[0]?.value, '会话列表、子代理');
  assert.equal(paragraph?.children?.[1]?.children?.[0]?.value, '保持原样');
  assert.equal(paragraph?.children?.[2]?.value, '中文\n中文');
});

test('soft breaks at inline formatting boundaries are joined too', () => {
  assert.deepEqual(markdownPlainBlocks('**重点**\n说明'), ['重点说明']);
  assert.deepEqual(markdownPlainBlocks('中文\n**重点**'), ['中文重点']);
  assert.deepEqual(markdownPlainBlocks('中文\n[链接](https://example.com)'), ['中文链接']);
  assert.deepEqual(markdownPlainBlocks('中文\n~~删掉~~'), ['中文删掉']);
  assert.deepEqual(markdownPlainBlocks('会话列表、对话、\n子代理'), ['会话列表、对话、子代理']);
  assert.deepEqual(markdownPlainBlocks('中文\r\n中文'), ['中文中文']);
});

test('hard line breaks are left alone', () => {
  const tree: MdNode = {
    type: 'paragraph',
    children: [{ type: 'text', value: '中文\n' }, { type: 'break' }, { type: 'text', value: '\n中文' }],
  };
  remarkCjkSoftBreaks()(tree);
  assert.equal(tree.children?.[0]?.value, '中文\n');
  assert.equal(tree.children?.[2]?.value, '\n中文');
});
