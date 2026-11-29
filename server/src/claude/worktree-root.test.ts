import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createWorktreeResolver } from './worktree-root.js';

/**
 * Worktree detection without running git: the `.git` file names the main
 * checkout, and a deleted worktree is still recognizable by the default
 * `.claude/worktrees/` layout. A normal repository subdirectory must not be
 * folded into its parent.
 */

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-worktree-root-'));
const repo = path.join(root, 'repo');
const repoGit = path.join(repo, '.git');
fs.mkdirSync(repoGit, { recursive: true });

function makeWorktree(name: string, gitDir = path.join(repoGit, 'worktrees', name)): string {
  const worktree = path.join(repo, '.claude', 'worktrees', name);
  fs.mkdirSync(worktree, { recursive: true });
  fs.mkdirSync(gitDir, { recursive: true });
  fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${gitDir}\n`);
  return worktree;
}

test.after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

test('the main checkout resolves to itself', () => {
  const resolver = createWorktreeResolver();
  assert.equal(resolver.rootOf(repo), fs.realpathSync(repo));
  assert.equal(resolver.isWorktree(repo), false);
});

test('a linked worktree resolves to the main checkout', () => {
  const worktree = makeWorktree('linked');
  const resolver = createWorktreeResolver();
  assert.equal(resolver.rootOf(worktree), fs.realpathSync(repo));
  assert.equal(resolver.isWorktree(worktree), true);
});

test('a worktree subdirectory resolves to the main checkout', () => {
  const worktree = makeWorktree('nested');
  const source = path.join(worktree, 'src', 'deep');
  fs.mkdirSync(source, { recursive: true });
  const resolver = createWorktreeResolver();
  assert.equal(resolver.rootOf(source), fs.realpathSync(repo));
});

test('a relative gitdir resolves against the worktree root', () => {
  const worktree = path.join(repo, '.claude', 'worktrees', 'relative');
  fs.mkdirSync(worktree, { recursive: true });
  const gitDir = path.join(repoGit, 'worktrees', 'relative');
  fs.mkdirSync(gitDir, { recursive: true });
  const relative = path.relative(worktree, gitDir);
  fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${relative}\n`);
  const resolver = createWorktreeResolver();
  assert.equal(resolver.rootOf(worktree), fs.realpathSync(repo));
});

test('a deleted worktree is recognized by the default layout', () => {
  const deleted = path.join(repo, '.claude', 'worktrees', 'deleted');
  const resolver = createWorktreeResolver();
  assert.equal(resolver.rootOf(deleted), fs.realpathSync(repo));
  assert.equal(resolver.isWorktree(deleted), true);
});

test('a plain child of .claude/worktrees is not a worktree', () => {
  const plain = path.join(repo, '.claude', 'worktrees', 'plain');
  fs.mkdirSync(plain, { recursive: true });
  const resolver = createWorktreeResolver();
  assert.equal(resolver.rootOf(plain), fs.realpathSync(plain));
  assert.equal(resolver.isWorktree(plain), false);
});

test('a normal repository subdirectory is not folded into the repository', () => {
  const source = path.join(repo, 'packages', 'app');
  fs.mkdirSync(source, { recursive: true });
  const resolver = createWorktreeResolver();
  assert.equal(resolver.rootOf(source), fs.realpathSync(source));
});

test('a submodule gitdir is not treated as a linked worktree', () => {
  const submodule = path.join(repo, 'sub');
  fs.mkdirSync(submodule, { recursive: true });
  fs.writeFileSync(path.join(submodule, '.git'), `gitdir: ${path.join(repoGit, 'modules', 'sub')}\n`);
  const resolver = createWorktreeResolver();
  assert.equal(resolver.rootOf(submodule), fs.realpathSync(submodule));
});

test('a submodule inside a linked worktree is not folded into the main repository', () => {
  const worktree = makeWorktree('with-sub');
  const submodule = path.join(worktree, 'sub');
  fs.mkdirSync(submodule, { recursive: true });
  fs.writeFileSync(
    path.join(submodule, '.git'),
    `gitdir: ${path.join(repoGit, 'worktrees', 'with-sub', 'modules', 'sub')}\n`,
  );
  const resolver = createWorktreeResolver();
  assert.equal(resolver.rootOf(submodule), fs.realpathSync(submodule));
});

test('a missing main checkout leaves the path alone', () => {
  const deleted = path.join(root, 'gone-repo', '.claude', 'worktrees', 'wt');
  const resolver = createWorktreeResolver();
  assert.equal(resolver.rootOf(deleted), deleted);
});

test('clear re-resolves a path after a worktree appears', () => {
  const late = path.join(root, 'late-worktree');
  fs.mkdirSync(late, { recursive: true });
  const resolver = createWorktreeResolver();
  assert.equal(resolver.rootOf(late), fs.realpathSync(late));

  const gitDir = path.join(repoGit, 'worktrees', 'late');
  fs.mkdirSync(gitDir, { recursive: true });
  fs.writeFileSync(path.join(late, '.git'), `gitdir: ${gitDir}\n`);
  assert.equal(resolver.rootOf(late), fs.realpathSync(late));
  resolver.clear();
  assert.equal(resolver.rootOf(late), fs.realpathSync(repo));
});

test('a fresh lookup ignores a cached answer in both directions', () => {
  const repo = path.join(root, 'fresh-repo');
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
  const path_ = path.join(repo, '.claude', 'worktrees', 'fresh');
  fs.mkdirSync(path_, { recursive: true });
  const resolver = createWorktreeResolver();
  // Cached as a plain directory first.
  assert.equal(resolver.rootOf(path_), fs.realpathSync(path_));

  const gitDir = path.join(repo, '.git', 'worktrees', 'fresh');
  fs.mkdirSync(gitDir, { recursive: true });
  fs.writeFileSync(path.join(path_, '.git'), `gitdir: ${gitDir}\n`);
  assert.equal(resolver.rootOf(path_), fs.realpathSync(path_));
  assert.equal(resolver.rootOfFresh(path_), fs.realpathSync(repo));
  // The fresh lookup refreshes the read cache too.
  assert.equal(resolver.rootOf(path_), fs.realpathSync(repo));

  // And back to a plain directory.
  fs.rmSync(path.join(path_, '.git'));
  assert.equal(resolver.rootOf(path_), fs.realpathSync(repo));
  assert.equal(resolver.rootOfFresh(path_), fs.realpathSync(path_));
});
