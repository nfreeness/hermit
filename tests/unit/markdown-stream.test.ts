import assert from 'node:assert/strict';
import test from 'node:test';
import { splitMarkdownChunks, streamingRenderInterval } from '../../web/src/utils/markdownStream.ts';

function paragraph(label: string, size = 300): string {
  return `${label}\n\n${'word '.repeat(size).trim()}`;
}

function reconstruct(chunks: { content: string }[]): string {
  return chunks.map((chunk) => chunk.content).join('');
}

test('short text stays one chunk', () => {
  const text = '# Title\n\nA short answer.';
  assert.deepEqual(splitMarkdownChunks(text), [{ start: 0, content: text }]);
});

test('a long answer splits at a top-level block boundary', () => {
  const text = `${paragraph('First paragraph', 900)}\n\n## Second\n\n${paragraph('Body', 900)}`;
  const chunks = splitMarkdownChunks(text);
  const [first, second] = chunks;
  assert.ok(chunks.length > 1);
  assert.ok(first && second);
  assert.equal(reconstruct(chunks), text);
  assert.equal(first.start, 0);
  assert.ok(second.content.startsWith('## Second'));
});

test('blank lines inside a fence do not split it', () => {
  const code = `\`\`\`ts\n${'const value = 1;\n\n'.repeat(400)}\`\`\``;
  const text = `Intro\n\n${code}\n\nAfter`;
  const chunks = splitMarkdownChunks(text);
  // The fence is one block; only the paragraph after it may start a chunk.
  assert.ok(chunks.every((chunk) => !chunk.content.startsWith('const value')));
  assert.equal(reconstruct(chunks), text);
});

test('an indented fence keeps the document whole', () => {
  // A fenced block inside a list item: its closing line is indented too, and
  // whether it still belongs to the item depends on the content indentation.
  // The code and the document as a whole must be long enough that a correct
  // line scan would otherwise split it, so this test fails if the bail is lost.
  const body = Array.from({ length: 400 }, (_, index) => `print(${index})`).join('\n');
  const text = `- 第一步\n\n  \`\`\`python\n${body}\n  \`\`\`\n\n说明：脚本会打印每一行。`;
  assert.ok(text.length > 4_000);
  assert.equal(splitMarkdownChunks(text).length, 1);
});

test('a reference definition keeps the document whole', () => {
  const text = `${paragraph('Intro', 900)}\n\n${paragraph('More', 900)}\n\n[ref]: https://example.com`;
  assert.equal(splitMarkdownChunks(text).length, 1);
});

test('a raw HTML block keeps the document whole', () => {
  const text = `${paragraph('Intro', 900)}\n\n<div>\n\ninside\n\n</div>`;
  assert.equal(splitMarkdownChunks(text).length, 1);
});

test('a list or quote after a blank line keeps its container', () => {
  const text = `${paragraph('Intro', 900)}\n\n- item\n\n- item`;
  assert.equal(splitMarkdownChunks(text).length, 1);
});

test('the streamed interval grows with the answer', () => {
  assert.ok(streamingRenderInterval(500) < streamingRenderInterval(10_000));
  assert.ok(streamingRenderInterval(10_000) < streamingRenderInterval(100_000));
});
