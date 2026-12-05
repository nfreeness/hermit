import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { gzipSync, zstdCompressSync } from 'node:zlib';
import { alignToLineStart, DIGEST_WINDOW_BYTES } from './checkpoint.js';
import { transcriptFormat } from './format.js';
import {
  readTranscript,
  readPackedTranscript,
  readPackedTranscriptPrefix,
  readPackedTranscriptWindow,
  type ReadTranscriptOptions,
} from './read.js';

const root = mkdtempSync(path.join(tmpdir(), 'hermit-transcript-'));
test.after(() => rmSync(root, { recursive: true, force: true }));

async function read(
  file: string,
  options: ReadTranscriptOptions = {},
): Promise<{ lines: string[]; result: Awaited<ReturnType<typeof readTranscript>> }> {
  const lines: string[] = [];
  const result = await readTranscript(file, options, (line) => {
    lines.push(line.text);
  });
  return { lines, result };
}

function file(name: string, content: Buffer | string): string {
  const full = path.join(root, name);
  writeFileSync(full, content);
  return full;
}

test('a plain file resumes from its checkpoint after an append', async () => {
  const full = file('plain.jsonl', '{"a":1}\n{"b":2}\n');
  const first = await read(full);
  assert.deepEqual(first.lines, ['{"a":1}', '{"b":2}']);
  assert.equal(first.result.resumed, false);
  assert.equal(first.result.format, 'plain');
  assert.equal(first.result.seekable, true);
  assert.equal(first.result.consumedBytes, 16);
  assert.ok(first.result.prefixHash);

  appendFileSync(full, '{"c":3}\n');
  const second = await read(full, {
    startOffset: first.result.consumedBytes,
    expectedPrefixHash: first.result.prefixHash,
  });
  assert.equal(second.result.resumed, true);
  assert.deepEqual(second.lines, ['{"c":3}']);
  assert.equal(second.result.consumedBytes, 24);
});

test('a rewritten prefix is read whole instead of resumed', async () => {
  const full = file('rewrite.jsonl', '{"a":1}\n{"b":2}\n');
  const first = await read(full);
  writeFileSync(full, '{"x":9}\n{"b":2}\n');
  const second = await read(full, {
    startOffset: first.result.consumedBytes,
    expectedPrefixHash: first.result.prefixHash,
  });
  assert.equal(second.result.resumed, false);
  assert.deepEqual(second.lines, ['{"x":9}', '{"b":2}']);
});

test('a half-written line waits for its terminator', async () => {
  const full = file('partial.jsonl', '{"a":1}\n{"b":');
  const first = await read(full);
  assert.deepEqual(first.lines, ['{"a":1}']);
  assert.equal(first.result.consumedBytes, 8);

  appendFileSync(full, '2}\n');
  const second = await read(full, {
    startOffset: first.result.consumedBytes,
    expectedPrefixHash: first.result.prefixHash,
  });
  assert.equal(second.result.resumed, true);
  assert.deepEqual(second.lines, ['{"b":2}']);
});

test('a newline appended after a complete final row is not a row', async () => {
  const full = file('no-newline.jsonl', '{"a":1}');
  const first = await read(full);
  assert.deepEqual(first.lines, ['{"a":1}']);
  assert.equal(first.result.consumedBytes, 7);

  appendFileSync(full, '\n{"b":2}\n');
  const second = await read(full, {
    startOffset: first.result.consumedBytes,
    expectedPrefixHash: first.result.prefixHash,
  });
  assert.equal(second.result.resumed, true);
  assert.deepEqual(second.lines, ['{"b":2}']);
});

test('packed transcripts are read whole and never seeked', async () => {
  const content = '{"a":1}\n{"b":2}\n';
  const packed = [
    file('packed.jsonl.zst', zstdCompressSync(Buffer.from(content))),
    file('packed.jsonl.gz', gzipSync(Buffer.from(content))),
  ];
  for (const full of packed) {
    const { lines, result } = await read(full, {
      startOffset: 8,
      expectedPrefixHash: 'ignored',
    });
    assert.deepEqual(lines, ['{"a":1}', '{"b":2}']);
    assert.equal(result.resumed, false);
    assert.equal(result.seekable, false);
    assert.equal(result.consumedBytes, 0);
    assert.equal(result.prefixHash, '');
  }
});

test('a packed transcript can be read whole by a synchronous reader', () => {
  const content = '{"a":1}\n{"b":2}\n';
  const packed = [
    file('sync.jsonl.zst', zstdCompressSync(Buffer.from(content))),
    file('sync.jsonl.gz', gzipSync(Buffer.from(content))),
  ];
  for (const full of packed) {
    const format = transcriptFormat(full);
    assert.notEqual(format, 'plain');
    assert.equal(readPackedTranscript(full, format, 1024).toString('utf8'), content);
  }

  // The inflated size is what the cap bounds, and a damaged archive throws
  // instead of returning partial text.
  const small = file('sync-small.jsonl.zst', zstdCompressSync(Buffer.from(content)));
  assert.throws(() => readPackedTranscript(small, 'zstd', 4), { code: 'ERR_BUFFER_TOO_LARGE' });
  const damaged = file('sync-damaged.jsonl.zst', Buffer.from('not an archive'));
  assert.throws(() => readPackedTranscript(damaged, 'zstd', 1024));
});

test('a streaming packed read keeps the whole text under its budget', async () => {
  const content = '{"a":1}\n{"b":2}\n';
  const packed = file('window-small.jsonl.zst', zstdCompressSync(Buffer.from(content)));
  const result = await readPackedTranscriptWindow(packed, 'zstd', {
    maxBytes: 1024,
    headBytes: 256,
    tailBytes: 256,
  });
  assert.equal(result.text, content);
  assert.equal(result.truncated, false);
});

test('a streaming packed read above its budget keeps head and tail only', async () => {
  // The budget bounds the inflated text, so a poorly compressible body does
  // not matter; the middle row must disappear while both ends stay parseable.
  const headRows = '{"head":1}\n{"head":2}\n';
  const middle = `${JSON.stringify({ middle: 'x'.repeat(512) })}\n`;
  const tailRows = '{"tail":1}\n{"tail":2}\n';
  const content = `${headRows}${middle}${tailRows}`;
  const packed = file('window-big.jsonl.zst', zstdCompressSync(Buffer.from(content)));
  const result = await readPackedTranscriptWindow(packed, 'zstd', {
    maxBytes: 64,
    headBytes: headRows.length,
    tailBytes: 24,
  });
  assert.equal(result.truncated, true);
  assert.ok(result.text.startsWith(headRows));
  assert.ok(result.text.endsWith('{"tail":1}\n{"tail":2}\n'));
  assert.ok(!result.text.includes('"middle"'));
});

test('a streaming packed read rejects a damaged archive', async () => {
  const damaged = file('window-damaged.jsonl.zst', Buffer.from('not an archive'));
  await assert.rejects(readPackedTranscriptWindow(damaged, 'zstd', { maxBytes: 1024, headBytes: 64, tailBytes: 64 }));
  await assert.rejects(readPackedTranscriptPrefix(damaged, 'zstd', 1024));
});

test('a packed prefix stops at the requested byte offset', async () => {
  const first = '{"a":1}\n{"b":2}\n';
  const content = `${first}{"c":3}\n`;
  const packed = [
    file('prefix.jsonl.zst', zstdCompressSync(Buffer.from(content))),
    file('prefix.jsonl.gz', gzipSync(Buffer.from(content))),
  ];
  for (const full of packed) {
    const text = await readPackedTranscriptPrefix(full, transcriptFormat(full), first.length);
    assert.equal(text, first);
  }
});

test('the magic bytes override a plain file name', async () => {
  assert.equal(transcriptFormat('notes.jsonl'), 'plain');
  assert.equal(transcriptFormat('notes.jsonl.zst'), 'zstd');
  assert.equal(transcriptFormat('notes.jsonl.gz'), 'gzip');

  const disguised = file('disguised.jsonl', zstdCompressSync(Buffer.from('{"a":1}\n')));
  assert.equal(transcriptFormat(disguised, 'plain'), 'zstd');
  const { lines, result } = await read(disguised);
  assert.deepEqual(lines, ['{"a":1}']);
  assert.equal(result.format, 'zstd');
  assert.equal(result.seekable, false);
});

test('a bounded window starts on a line boundary and stops at the offset', async () => {
  const content = '{"a":1}\n{"b":2}\n{"c":3}\n';
  const full = file('window.jsonl', content);
  const secondLine = content.indexOf('{"b"');
  const thirdLine = content.indexOf('{"c"');
  assert.equal(alignToLineStart(full, secondLine + 3), secondLine);

  const { lines, result } = await read(full, {
    fromOffset: alignToLineStart(full, secondLine + 3),
    stopAt: thirdLine,
  });
  // A forced start is not a resume, so the caller must not reuse the offset.
  assert.equal(result.resumed, false);
  assert.deepEqual(lines, ['{"b":2}']);
});

test('alignment crosses a row longer than one digest window', async () => {
  const long = 'x'.repeat(DIGEST_WINDOW_BYTES * 3);
  const content = `{"a":1}\n${long}\n`;
  const full = file('long-row.jsonl', content);
  const start = content.indexOf(long);
  assert.equal(alignToLineStart(full, start + DIGEST_WINDOW_BYTES * 2), start);
});

test('an empty file has an empty checkpoint', async () => {
  const full = file('empty.jsonl', '');
  const { lines, result } = await read(full);
  assert.deepEqual(lines, []);
  assert.equal(result.consumedBytes, 0);
  assert.equal(result.prefixHash, '');
});
