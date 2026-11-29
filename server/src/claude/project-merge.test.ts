import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createProjectGroupIndex, createProjectResolver, validateProjectMerge } from './project-merge.js';
import { createWorktreeResolver } from './worktree-root.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-merge-'));
const a = path.join(root, 'a');
const b = path.join(root, 'b');
const c = path.join(root, 'c');
const source = path.join(root, 'source');
for (const dir of [a, b, c, source]) fs.mkdirSync(dir);
const tree = createWorktreeResolver();

test.after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

test('one source resolves to its target and a target can collect several sources', () => {
  const index = createProjectGroupIndex([
    { from: source, to: a },
    { from: b, to: a },
  ]);
  assert.equal(index.groupOf(source), fs.realpathSync(a));
  assert.equal(index.groupOf(b), fs.realpathSync(a));
  assert.deepEqual(
    index.sourcesOf(fs.realpathSync(a)).slice().sort(),
    [fs.realpathSync(b), fs.realpathSync(source)].sort(),
  );
  assert.equal(index.groupOf(c), fs.realpathSync(c));
});

test('a chain is dropped at read time instead of resolved two levels', () => {
  const index = createProjectGroupIndex([
    { from: source, to: b },
    { from: b, to: c },
  ]);
  // source → b would make b both a source and a target; only b → c survives.
  assert.equal(index.groupOf(source), fs.realpathSync(source));
  assert.equal(index.groupOf(b), fs.realpathSync(c));
});

test('a cycle is dropped instead of looping', () => {
  const index = createProjectGroupIndex([
    { from: a, to: b },
    { from: b, to: a },
  ]);
  assert.equal(index.groupOf(a), fs.realpathSync(a));
  assert.equal(index.groupOf(b), fs.realpathSync(b));
});

test('write validation rejects self, unknown paths and chains', () => {
  assert.equal(validateProjectMerge([], a, a, [a, b], tree).ok, false);
  const unknown = validateProjectMerge([], path.join(root, 'missing'), a, [a], tree);
  assert.equal(unknown.ok, false);
  if (!unknown.ok) assert.equal(unknown.code, 'project_merge_source_unknown');

  const chained = validateProjectMerge([{ from: source, to: b }], b, c, [a, b, c, source], tree);
  assert.equal(chained.ok, false);
  if (!chained.ok) assert.equal(chained.code, 'project_merge_chain');
});

test('write validation accepts a second source for the same target and is idempotent', () => {
  const first = validateProjectMerge([], source, a, [a, source], tree);
  assert.equal(first.ok, true);
  const second = validateProjectMerge([{ from: source, to: a }], b, a, [a, b, source], tree);
  assert.equal(second.ok, true);
  const again = validateProjectMerge([{ from: source, to: a }], source, a, [a, source], tree);
  assert.equal(again.ok, true);

  const index = createProjectGroupIndex([
    { from: source, to: a },
    { from: b, to: a },
  ]);
  assert.equal(index.sourcesOf(fs.realpathSync(a)).length, 2);
});

test('worktree folding runs before manual merges', () => {
  const repo = path.join(root, 'repo');
  const git = path.join(repo, '.git');
  const worktree = path.join(repo, '.claude', 'worktrees', 'feature');
  fs.mkdirSync(path.join(git, 'worktrees', 'feature'), { recursive: true });
  fs.mkdirSync(worktree, { recursive: true });
  fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${path.join(git, 'worktrees', 'feature')}\n`);
  const repoReal = fs.realpathSync(repo);
  const cReal = fs.realpathSync(c);

  // A worktree-to-root merge is the automatic grouping, not a manual entry.
  const self = createProjectResolver([{ from: worktree, to: repo }], tree);
  assert.equal(self.groupOf(worktree), repoReal);
  assert.equal(self.sourceCanonicals.size, 0);

  // A manual merge of the checkout carries every worktree with it.
  const moved = createProjectResolver([{ from: repo, to: c }], tree);
  assert.equal(moved.groupOf(worktree), cReal);
  assert.equal(moved.groupOf(repo), cReal);
  assert.equal(moved.sourceCanonicals.has(repoReal), true);
});

test('a legacy merge with a worktree endpoint never moves the main checkout', () => {
  const repo = path.join(root, 'legacy-repo');
  const git = path.join(repo, '.git');
  const worktree = path.join(repo, '.claude', 'worktrees', 'feature');
  fs.mkdirSync(path.join(git, 'worktrees', 'feature'), { recursive: true });
  fs.mkdirSync(worktree, { recursive: true });
  fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${path.join(git, 'worktrees', 'feature')}\n`);
  const repoReal = fs.realpathSync(repo);

  // Before automatic folding, a worktree was its own project and could be
  // merged elsewhere. Replaying that entry after folding would take the whole
  // checkout with it, so the entry is ignored instead.
  const legacy = createProjectResolver([{ from: worktree, to: c }], tree);
  assert.equal(legacy.groupOf(worktree), repoReal);
  assert.equal(legacy.groupOf(repo), repoReal);
  assert.equal(legacy.sourceCanonicals.size, 0);
});

test('write validation accepts a merge the read model will actually apply', () => {
  const repo = path.join(root, 'validated-repo');
  const git = path.join(repo, '.git');
  const worktree = path.join(repo, '.claude', 'worktrees', 'feature');
  fs.mkdirSync(path.join(git, 'worktrees', 'feature'), { recursive: true });
  fs.mkdirSync(worktree, { recursive: true });
  fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${path.join(git, 'worktrees', 'feature')}\n`);
  const aReal = fs.realpathSync(a);

  // The legacy entry is invisible to both sides, so merging the main checkout
  // is neither rejected as grouped nor silently swallowed after the write.
  const legacy = { from: worktree, to: b };
  const checked = validateProjectMerge([legacy], repo, a, [repo, a, b, worktree], tree);
  assert.equal(checked.ok, true);
  if (!checked.ok) return;
  const applied = createProjectResolver([legacy, checked.merge], tree);
  assert.equal(applied.groupOf(repo), aReal);
  assert.equal(applied.groupOf(worktree), aReal);
  assert.equal(applied.groupOf(b), fs.realpathSync(b));
});
