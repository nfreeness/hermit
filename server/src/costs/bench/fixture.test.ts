import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { generateFixture } from './fixture.js';

const roots: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'hermit-cost-bench-fixture-'));
  roots.push(dir);
  return dir;
}

test.after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function jsonlFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.jsonl')) out.push(full);
    }
  };
  walk(root);
  return out.sort();
}

function digest(root: string): { path: string; size: number; sha256: string }[] {
  return jsonlFiles(root).map((file) => {
    const bytes = readFileSync(file);
    return {
      path: path.relative(root, file),
      size: statSync(file).size,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  });
}

const NOW = new Date('2026-11-25T12:00:00.000Z');

function build(root: string, seed: number, targetBytes = 2 << 20) {
  return generateFixture({
    outDir: root,
    targetBytes,
    activeBytes: 512 << 10,
    seed,
    now: NOW,
    projectCount: 2,
    forkRate: 1,
    subagentRate: 1,
  });
}

test('the fixture has the shapes the adapter consumes', () => {
  const root = tempDir();
  const summary = build(root, 7);

  assert.ok(summary.files >= 4, `files ${summary.files}`);
  assert.ok(summary.sessions >= 2, `sessions ${summary.sessions}`);
  assert.ok(summary.events > 0);
  assert.ok(summary.bytes >= 512 << 10);
  assert.ok(summary.activeFile);
  assert.equal(statSync(summary.activeFile).isFile(), true);

  const files = jsonlFiles(root);
  assert.ok(files.some((file) => file.includes(`${path.sep}subagents${path.sep}`)));
  assert.ok(files.some((file) => file.includes('-fork.jsonl')));

  const rows = files.flatMap((file) =>
    readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>),
  );
  const types = new Set(rows.map((row) => String(row.type)));
  assert.ok(types.has('cost-state'));
  assert.ok(types.has('custom-title') || types.has('ai-title'));
  assert.ok(
    rows.some(
      (row) =>
        row.type === 'user' &&
        Array.isArray((row.message as { content?: unknown })?.content) &&
        ((row.message as { content: { type?: unknown }[] }).content ?? []).some(
          (block) => block.type === 'tool_result',
        ),
    ),
  );
  assert.ok(
    rows.some(
      (row) => row.type === 'assistant' && (row.message as { model?: unknown } | undefined)?.model === '<synthetic>',
    ),
  );
  assert.ok(
    rows.some(
      (row) =>
        row.type === 'assistant' && (row.message as { model?: unknown } | undefined)?.model === 'unknown-model-x',
    ),
  );

  const idsByFile = new Map<string, Set<string>>();
  for (const file of files) {
    const ids = new Set<string>();
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line) continue;
      const row = JSON.parse(line) as Record<string, unknown>;
      const id = (row.message as { id?: unknown } | undefined)?.id;
      if (typeof id === 'string') ids.add(id);
    }
    idsByFile.set(file, ids);
  }
  const mainFiles = files.filter((file) => !file.includes(`${path.sep}subagents${path.sep}`));
  const duplicated = mainFiles.some((file, index) => {
    const ids = idsByFile.get(file);
    if (!ids) return false;
    return mainFiles.slice(index + 1).some((other) => {
      const otherIds = idsByFile.get(other);
      return otherIds ? [...ids].some((id) => otherIds.has(id)) : false;
    });
  });
  assert.equal(duplicated, true, 'a fork copies message ids');
});

test('the same seed and clock produce the same bytes', () => {
  const first = build(tempDir(), 11);
  const second = build(tempDir(), 11);
  assert.deepEqual(digest(first.outDir), digest(second.outDir));
  assert.deepEqual(
    { ...first, outDir: '', projectsDir: '', activeFile: '', generatedAt: '' },
    { ...second, outDir: '', projectsDir: '', activeFile: '', generatedAt: '' },
  );
});

test('a different seed changes the corpus', () => {
  const first = build(tempDir(), 11);
  const second = build(tempDir(), 12);
  assert.notDeepEqual(digest(first.outDir), digest(second.outDir));
});
