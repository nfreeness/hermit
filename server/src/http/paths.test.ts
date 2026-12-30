import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

// config.ts resolves state paths at import time; keep the test out of ~/.hermit-ai.
process.env.HERMIT_STATE_DIR = mkdtempSync(path.join(tmpdir(), 'hermit-paths-'));

const { HOME } = await import('../config.js');
const {
  projectRootAsync,
  registeredProjectPath,
  registeredProjectPathAsync,
  resolveFileRequest,
  resolveFileRequestAsync,
  terminalCwd,
  terminalCwdAsync,
} = await import('./paths.js');

const workDir = mkdtempSync(path.join(tmpdir(), 'hermit-terminal-cwd-'));

test('a terminal may start in any existing directory, not only a project', () => {
  assert.equal(terminalCwd(workDir), workDir);
});

test('a tilde path resolves to the home directory', () => {
  assert.equal(terminalCwd('~'), HOME);
});

test('empty, stale and non-string cwds fall back to home', () => {
  assert.equal(terminalCwd(''), HOME);
  assert.equal(terminalCwd('   '), HOME);
  assert.equal(terminalCwd(path.join(workDir, 'missing')), HOME);
  assert.equal(terminalCwd(42), HOME);
});

test('a registered project is returned in its configured spelling', () => {
  assert.equal(
    registeredProjectPath(workDir, () => new Set([workDir])),
    workDir,
  );
});

test('a directory outside the project list is rejected', () => {
  assert.equal(
    registeredProjectPath(workDir, () => new Set()),
    null,
  );
});

test('an invalid cwd is rejected without reading the project list', () => {
  let reads = 0;
  const known = () => {
    reads++;
    return new Set([workDir]);
  };
  assert.equal(registeredProjectPath('', known), null);
  assert.equal(registeredProjectPath('   ', known), null);
  assert.equal(registeredProjectPath(42, known), null);
  assert.equal(registeredProjectPath(path.join(workDir, 'missing'), known), null);
  assert.equal(reads, 0);
});

test('a symlinked spelling resolves to the configured project', () => {
  const linkDir = mkdtempSync(path.join(tmpdir(), 'hermit-link-'));
  const link = path.join(linkDir, 'project');
  symlinkSync(workDir, link);
  try {
    assert.equal(
      registeredProjectPath(link, () => new Set([workDir])),
      workDir,
    );
  } finally {
    rmSync(linkDir, { recursive: true, force: true });
  }
});

test('a file request resolves relative, absolute and home paths', () => {
  const project = mkdtempSync(path.join(tmpdir(), 'hermit-project-'));
  const outside = mkdtempSync(path.join(tmpdir(), 'hermit-outside-'));
  const insideFile = path.join(project, 'a.ts');
  const outsideFile = path.join(outside, 'b.txt');
  writeFileSync(insideFile, '');
  writeFileSync(outsideFile, '');
  try {
    assert.equal(resolveFileRequest(project, 'a.ts'), realpathSync(insideFile));
    assert.equal(resolveFileRequest(project, insideFile), realpathSync(insideFile));
    assert.equal(resolveFileRequest(project, outsideFile), realpathSync(outsideFile));
    assert.equal(resolveFileRequest(project, '~'), realpathSync(HOME));
    // Windows writes the home-relative prefix with a backslash; both spellings
    // name the home directory.
    assert.equal(resolveFileRequest(project, '~\\'), realpathSync(HOME));
    // A relative escape lands on the sibling directory, not on a project file.
    assert.equal(resolveFileRequest(project, `../${path.basename(outside)}/b.txt`), realpathSync(outsideFile));
    assert.equal(resolveFileRequest(project, 'missing.ts'), null);
    assert.equal(resolveFileRequest(project, '  '), null);
  } finally {
    rmSync(project, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('a relative reference in a linked worktree falls back to the main checkout', () => {
  const repo = mkdtempSync(path.join(tmpdir(), 'hermit-repo-'));
  const worktree = path.join(repo, '.claude', 'worktrees', 'feature');
  // A linked worktree's `.git` is a file naming the main checkout's gitdir.
  mkdirSync(path.join(repo, '.git', 'worktrees', 'feature'), { recursive: true });
  mkdirSync(path.join(worktree, 'artifacts'), { recursive: true });
  writeFileSync(path.join(worktree, '.git'), `gitdir: ${path.join(repo, '.git', 'worktrees', 'feature')}\n`);
  const mainShot = path.join(repo, 'artifacts', 'shot.png');
  mkdirSync(path.dirname(mainShot), { recursive: true });
  writeFileSync(mainShot, 'main');
  try {
    // Ignored output is written to the main checkout and never lands in the
    // worktree; the same relative path names it there.
    assert.equal(resolveFileRequest(worktree, 'artifacts/shot.png'), realpathSync(mainShot));
    // A file that exists in the worktree keeps winning: the reference is read
    // where its session wrote it.
    const localShot = path.join(worktree, 'artifacts', 'shot.png');
    writeFileSync(localShot, 'worktree');
    assert.equal(resolveFileRequest(worktree, 'artifacts/shot.png'), realpathSync(localShot));
    rmSync(localShot);
    // A path missing from both checkouts stays missing; the fallback is not a
    // same-name search across the repository.
    assert.equal(resolveFileRequest(worktree, 'artifacts/missing.png'), null);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('async path helpers keep the same resolution, fallback and rejection rules', async () => {
  const project = mkdtempSync(path.join(tmpdir(), 'hermit-project-async-'));
  const outside = mkdtempSync(path.join(tmpdir(), 'hermit-outside-async-'));
  const insideFile = path.join(project, 'a.ts');
  const outsideFile = path.join(outside, 'b.txt');
  writeFileSync(insideFile, '');
  writeFileSync(outsideFile, '');
  try {
    assert.equal(await registeredProjectPathAsync(project, () => new Set([project])), project);
    assert.equal(await registeredProjectPathAsync(project, () => new Set()), null);
    assert.equal(await registeredProjectPathAsync('', () => new Set([project])), null);
    assert.equal(await registeredProjectPathAsync(path.join(project, 'missing'), () => new Set([project])), null);
    assert.equal(await resolveFileRequestAsync(project, 'a.ts'), realpathSync(insideFile));
    assert.equal(await resolveFileRequestAsync(project, insideFile), realpathSync(insideFile));
    assert.equal(await resolveFileRequestAsync(project, outsideFile), realpathSync(outsideFile));
    assert.equal(await resolveFileRequestAsync(project, '~'), realpathSync(HOME));
    assert.equal(await resolveFileRequestAsync(project, 'missing.ts'), null);
    assert.equal(await resolveFileRequestAsync(project, '  '), null);
    assert.equal(await terminalCwdAsync(project), project);
    assert.equal(await terminalCwdAsync(path.join(project, 'missing')), HOME);
    assert.equal(await terminalCwdAsync(42), HOME);
  } finally {
    rmSync(project, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('async relative file resolution falls back to the main checkout in a linked worktree', async () => {
  const repo = mkdtempSync(path.join(tmpdir(), 'hermit-repo-async-'));
  const worktree = path.join(repo, '.claude', 'worktrees', 'feature');
  mkdirSync(path.join(repo, '.git', 'worktrees', 'feature'), { recursive: true });
  mkdirSync(path.join(worktree, 'artifacts'), { recursive: true });
  writeFileSync(path.join(worktree, '.git'), `gitdir: ${path.join(repo, '.git', 'worktrees', 'feature')}\n`);
  const mainShot = path.join(repo, 'artifacts', 'shot.png');
  mkdirSync(path.dirname(mainShot), { recursive: true });
  writeFileSync(mainShot, 'main');
  try {
    assert.equal(await resolveFileRequestAsync(worktree, 'artifacts/shot.png'), realpathSync(mainShot));
    const localShot = path.join(worktree, 'artifacts', 'shot.png');
    writeFileSync(localShot, 'worktree');
    assert.equal(await resolveFileRequestAsync(worktree, 'artifacts/shot.png'), realpathSync(localShot));
    rmSync(localShot);
    assert.equal(await resolveFileRequestAsync(worktree, 'artifacts/missing.png'), null);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('project roots accept a linked worktree of a configured project', async () => {
  const repo = mkdtempSync(path.join(tmpdir(), 'hermit-repo-root-'));
  const worktree = path.join(repo, '.claude', 'worktrees', 'feature');
  mkdirSync(path.join(repo, '.git', 'worktrees', 'feature'), { recursive: true });
  mkdirSync(worktree, { recursive: true });
  writeFileSync(path.join(worktree, '.git'), `gitdir: ${path.join(repo, '.git', 'worktrees', 'feature')}\n`);

  const otherRepo = mkdtempSync(path.join(tmpdir(), 'hermit-other-repo-'));
  const otherWorktree = path.join(otherRepo, '.claude', 'worktrees', 'feature');
  mkdirSync(path.join(otherRepo, '.git', 'worktrees', 'feature'), { recursive: true });
  mkdirSync(otherWorktree, { recursive: true });
  writeFileSync(path.join(otherWorktree, '.git'), `gitdir: ${path.join(otherRepo, '.git', 'worktrees', 'feature')}\n`);
  try {
    const known = () => new Set([repo]);
    // The worktree stays the root so its own files win over the main checkout.
    assert.equal(await projectRootAsync(worktree, known), realpathSync(worktree));
    assert.equal(await projectRootAsync(otherWorktree, known), null);
    assert.equal(await projectRootAsync(workDir, known), null);
    assert.equal(await projectRootAsync('', known), null);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(otherRepo, { recursive: true, force: true });
  }
});

test('a removed worktree falls back to its registered main checkout', async () => {
  const repo = mkdtempSync(path.join(tmpdir(), 'hermit-repo-gone-'));
  mkdirSync(path.join(repo, '.git'), { recursive: true });
  try {
    const removed = path.join(repo, '.claude', 'worktrees', 'gone');
    assert.equal(await projectRootAsync(removed, () => new Set([repo])), repo);
    assert.equal(await projectRootAsync(removed, () => new Set()), null);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test.after(() => {
  rmSync(workDir, { recursive: true, force: true });
  rmSync(process.env.HERMIT_STATE_DIR!, { recursive: true, force: true });
});
