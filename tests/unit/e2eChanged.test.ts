import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * `test:e2e:changed` previews/runs the changed e2e scope locally using the same
 * router as CI. Tests only exercise `--dry-run`, so no browser or server starts.
 */

const script = path.join(process.cwd(), 'scripts', 'e2e-changed.mjs');

function git(cwd: string, args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'commit.gpgsign=false', '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();
}

function tempBranch(files: Record<string, string>): { root: string; work: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-e2e-changed-'));
  const main = path.join(root, 'main');
  fs.mkdirSync(main);
  git(main, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(main, 'README.md'), '# demo\n');
  git(main, ['add', '.']);
  git(main, ['commit', '-m', 'docs: init']);
  const work = path.join(root, 'work');
  git(main, ['worktree', 'add', '-b', 'fix/demo', work]);
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(work, file)), { recursive: true });
    fs.writeFileSync(path.join(work, file), content);
  }
  git(work, ['add', '.']);
  git(work, ['commit', '-m', 'feat: demo']);
  return { root, work };
}

function runChanged(work: string, args: string[] = []) {
  return spawnSync(process.execPath, [script, '--dry-run', ...args], { cwd: work, encoding: 'utf8' });
}

test('changes unrelated to browser e2e skip the local preflight', () => {
  const repo = tempBranch({ 'desktop/electron/main.ts': 'export {};\n' });
  try {
    const result = runChanged(repo.work);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /跳过/);
    assert.doesNotMatch(result.stdout, /pnpm test:e2e/);
  } finally {
    fs.rmSync(repo.root, { recursive: true, force: true });
  }
});

test('mapped leaf web changes run their affected specs plus the base set', () => {
  const repo = tempBranch({ 'web/src/components/costs/CostsView.tsx': 'export {};\n' });
  try {
    const result = runChanged(repo.work);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /受影响 spec/);
    assert.match(result.stdout, /pnpm test:e2e /);
    assert.match(result.stdout, /tests\/e2e\/costs-view\.spec\.ts/);
    for (const base of [
      'tests/e2e/smoke.spec.ts',
      'tests/e2e/features.spec.ts',
      'tests/e2e/sidebar-nav.spec.ts',
      'tests/e2e/lazy-view-skeleton.spec.ts',
    ]) {
      assert.ok(result.stdout.includes(base), base);
    }
    assert.match(result.stdout, /--grep-invert @quarantine/);
    assert.doesNotMatch(result.stdout, /scroll-position\.spec\.ts/);
    assert.doesNotMatch(result.stdout, /test:e2e:sharded/);
  } finally {
    fs.rmSync(repo.root, { recursive: true, force: true });
  }
});

test('shared web changes default to the base set and only run full with --full', () => {
  const repo = tempBranch({ 'web/src/App.tsx': 'export {};\n' });
  try {
    const baseOnly = runChanged(repo.work);
    assert.equal(baseOnly.status, 0, baseOnly.stdout + baseOnly.stderr);
    assert.match(baseOnly.stdout, /回退 full/);
    assert.match(baseOnly.stdout, /tests\/e2e\/smoke\.spec\.ts/);
    assert.match(baseOnly.stdout, /完整全量用 --full/);
    assert.doesNotMatch(baseOnly.stdout, /test:e2e:sharded/);

    const full = runChanged(repo.work, ['--full']);
    assert.equal(full.status, 0, full.stdout + full.stderr);
    assert.match(full.stdout, /pnpm test:e2e:sharded/);
    assert.doesNotMatch(full.stdout, /tests\/e2e\/smoke\.spec\.ts/);
  } finally {
    fs.rmSync(repo.root, { recursive: true, force: true });
  }
});

test('--full upgrades an affected change to the sharded full run', () => {
  const repo = tempBranch({ 'web/src/components/costs/CostsView.tsx': 'export {};\n' });
  try {
    const result = runChanged(repo.work, ['--full']);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /全量（--full）/);
    assert.match(result.stdout, /pnpm test:e2e:sharded/);
  } finally {
    fs.rmSync(repo.root, { recursive: true, force: true });
  }
});

test('--base selects a different comparison base', () => {
  const repo = tempBranch({ 'docs/note.md': 'note\n' });
  try {
    const result = runChanged(repo.work, ['--base', 'main']);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /跳过/);

    const missing = runChanged(repo.work, ['--base', 'no-such-ref']);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /无法计算 no-such-ref/);
  } finally {
    fs.rmSync(repo.root, { recursive: true, force: true });
  }
});
