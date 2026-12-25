import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AsyncLineFile } from './line-file.js';

const root = mkdtempSync(path.join(os.tmpdir(), 'hermit-line-file-'));
test.after(() => rmSync(root, { recursive: true, force: true }));

function messages(file: string): string[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line).msg as string);
}

test('lines stay ordered across rotations and flush drains the queue', async () => {
  const file = path.join(root, 'order.jsonl');
  const writer = new AsyncLineFile({ file, maxBytes: 24, keep: 6, mode: 0o600 });
  for (let index = 0; index < 7; index += 1) writer.write(JSON.stringify({ msg: `line-${index}` }));
  await writer.flush();

  const collected: string[] = [];
  for (let generation = 6; generation >= 1; generation -= 1) {
    collected.push(...messages(`${file}.${generation}`));
  }
  collected.push(...messages(file));
  assert.deepEqual(collected, ['line-0', 'line-1', 'line-2', 'line-3', 'line-4', 'line-5', 'line-6']);
});

test('the bounded queue drops the oldest waiting lines first', async () => {
  const file = path.join(root, 'bounded.jsonl');
  const writer = new AsyncLineFile({ file, maxBytes: 1024, keep: 1, mode: 0o600, maxQueueLines: 2 });
  for (let index = 0; index < 5; index += 1) writer.write(JSON.stringify({ msg: `line-${index}` }));
  await writer.flush();

  const kept = messages(file);
  assert.equal(kept.includes('line-0'), true);
  assert.equal(kept.includes('line-1'), false);
  assert.equal(kept.includes('line-2'), false);
  assert.deepEqual(kept.slice(kept.indexOf('line-0') + 1), ['line-3', 'line-4']);
});

test('a line larger than the whole byte budget is dropped without blocking the next one', async () => {
  const file = path.join(root, 'bytes.jsonl');
  const writer = new AsyncLineFile({ file, maxBytes: 1024, keep: 1, mode: 0o600, maxQueueBytes: 40 });
  writer.write(JSON.stringify({ msg: 'x'.repeat(80) }));
  writer.write(JSON.stringify({ msg: 'kept' }));
  await writer.flush();

  assert.deepEqual(messages(file), ['kept']);
});
