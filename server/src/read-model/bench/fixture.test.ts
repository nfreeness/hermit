import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { generateReadModelFixture, writeDenseTextTranscript, writeSyntheticTranscript } from './fixture.js';

const roots: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'hermit-read-model-fixture-'));
  roots.push(dir);
  return dir;
}

test.after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

test('the fixture is deterministic and has the read-model shapes', () => {
  const a = generateReadModelFixture({ outDir: tempDir(), targetBytes: 256 * 1024, files: 3, seed: 11 });
  const b = generateReadModelFixture({ outDir: tempDir(), targetBytes: 256 * 1024, files: 3, seed: 11 });
  assert.equal(a.bytes, b.bytes);
  assert.equal(a.largestBytes, b.largestBytes);
  assert.ok(a.files >= 4);
  assert.ok(a.sessions >= 3);
  assert.equal(statSync(a.largestFile).isFile(), true);
  const first = readFileSync(a.largestFile, 'utf8').split('\n')[0]!;
  const firstB = readFileSync(b.largestFile, 'utf8').split('\n')[0]!;
  assert.equal(first, firstB);
  const rows = readFileSync(a.largestFile, 'utf8')
    .split('\n')
    .filter(Boolean)
    .slice(0, 20)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.ok(rows.some((row) => row.type === 'user'));
  assert.ok(rows.some((row) => row.type === 'assistant'));
  assert.ok(rows.some((row) => row.type === 'attachment'));
});

test('a single transcript reaches approximately the requested size', () => {
  const dir = tempDir();
  const file = path.join(dir, 'one.jsonl');
  const bytes = writeSyntheticTranscript(file, 6 * 1024 * 1024, 3);
  assert.ok(bytes >= 6 * 1024 * 1024 - 4096, `bytes ${bytes}`);
  assert.equal(statSync(file).size, bytes);
});

test('a dense transcript is mostly text and reaches the requested size', () => {
  const dir = tempDir();
  const file = path.join(dir, 'dense.jsonl');
  const bytes = writeDenseTextTranscript(file, 1024 * 1024, { rowBytes: 8 * 1024, seed: 5 });
  assert.ok(bytes >= 1024 * 1024);
  const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
  const rows = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.ok(rows.length < 140);
  assert.ok(rows.some((row) => row.type === 'user'));
  assert.ok(rows.some((row) => row.type === 'assistant'));
  const first = rows[0] as { message: { content: string } };
  assert.ok(first.message.content.length >= 8 * 1024 - 100);
  const generated = generateReadModelFixture({ outDir: tempDir(), targetBytes: 512 * 1024, files: 2, dense: true });
  assert.equal(generated.files, 3);
  assert.ok(generated.largestBytes > 512 * 1024);
});
