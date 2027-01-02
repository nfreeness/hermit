import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { localMergeBlockReason } from '../../scripts/ci-scope.mjs';

/**
 * `merge:local` only accepts fast-lane changes. The guard ignores docs and
 * ordinary test sources but never build/test configuration or check scripts.
 */

test('docs and ordinary tests do not block merge:local', () => {
  assert.equal(localMergeBlockReason([]), null);
  assert.equal(localMergeBlockReason(['docs/DEVELOPMENT.md', 'README.md', 'LICENSE']), null);
  assert.equal(
    localMergeBlockReason([
      'tests/unit/mergeTier.test.ts',
      'tests/e2e/smoke.spec.ts',
      'tests/e2e/corpus.ts',
      'server/src/agent/run.test.ts',
      'web/src/components/settings/ClaudeCodeSection.tsx',
      'web/src/locales/zh-CN.po',
      'packages/export/src/generated/styles.ts',
    ]),
    null,
  );
  assert.equal(localMergeBlockReason(['docs/COPY.md', 'tests/unit/example.test.ts']), null);
});

test('generated export styles are allowed alone or with web, mixed with server blocks', () => {
  assert.equal(localMergeBlockReason(['packages/export/src/generated/styles.ts']), null);
  assert.equal(localMergeBlockReason(['packages/export/src/generated/styles.ts', 'web/src/App.tsx']), null);
  assert.match(
    String(localMergeBlockReason(['packages/export/src/generated/styles.ts', 'server/src/index.ts'])),
    /跨多个包/,
  );
});

test('verification infrastructure stays in full and blocks merge:local even under tests/ or docs', () => {
  for (const file of [
    'package.json',
    'web/package.json',
    'pnpm-lock.yaml',
    'playwright.config.ts',
    'web/vite.config.ts',
    'web/tsconfig.json',
    'web/lingui.config.ts',
    'web/scripts/check-i18n.mjs',
    'server/tsconfig.json',
    'desktop/scripts/dist.mjs',
    'packages/export/scripts/build-assets.mjs',
    'tests/tsconfig.json',
    'tests/perf/perf-budgets.json',
    '.github/workflows/ci.yml',
    'scripts/ci-scope.mjs',
    '.claude/settings.json',
    '.claude/notes.md',
    'packages/protocol/src/index.ts',
    'packages/export/src/generated/locales.ts',
  ]) {
    const reason = localMergeBlockReason([file]);
    assert.notEqual(reason, null, file);
    assert.match(String(reason), /验证基础设施|跨多个包/, file);
  }
});

test('CI paths stay blocked even when combined with a single package', () => {
  for (const files of [
    ['web/src/App.tsx', '.github/workflows/ci.yml'],
    ['server/src/x.ts', 'scripts/merge-to-main.mjs'],
    ['desktop/src/main.ts', '.claude/settings.json'],
    ['web/src/components/costs/CostsView.tsx', 'scripts/ci-scope.mjs'],
  ]) {
    const reason = localMergeBlockReason(files);
    assert.notEqual(reason, null, files.join(','));
    assert.match(String(reason), /验证基础设施/, files.join(','));
  }
});

test('cross-package changes block merge:local', () => {
  for (const files of [
    ['web/src/App.tsx', 'desktop/src/main.ts'],
    ['server/src/index.ts', 'desktop/src/main.ts'],
    ['web/src/App.tsx', 'server/src/index.ts', 'desktop/src/main.ts'],
  ]) {
    assert.match(String(localMergeBlockReason(files)), /跨多个包/, files.join(','));
  }
});

function git(cwd: string, args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'commit.gpgsign=false', '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args],
    {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  ).trim();
}

function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
  }
}

function initTempRepo(baseFiles: Record<string, string> = {}): { root: string; main: string; work: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-merge-tier-'));
  const main = path.join(root, 'main');
  fs.mkdirSync(main);
  git(main, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(main, 'README.md'), '# demo\n');
  writeFiles(main, baseFiles);
  git(main, ['add', '.']);
  git(main, ['commit', '-m', 'docs: init']);
  const work = path.join(root, 'work');
  git(main, ['worktree', 'add', '-b', 'fix/demo', work]);
  return { root, main, work };
}

function tempRepo(files: Record<string, string>, subject: string): { root: string; main: string; work: string } {
  const repo = initTempRepo();
  writeFiles(repo.work, files);
  git(repo.work, ['add', '.']);
  git(repo.work, ['commit', '-m', subject]);
  return repo;
}

const mergeScript = path.join(process.cwd(), 'scripts/merge-to-main.mjs');

function runLocalDry(dir: string) {
  return spawnSync(process.execPath, [mergeScript, '--local', '--dry-run'], { cwd: dir, encoding: 'utf8' });
}

test('merge:local refuses a cross-package branch before running checks and points to merge:ci', () => {
  const repo = tempRepo({ 'packages/protocol/src/index.ts': 'export {};\n' }, 'feat: protocol change');
  try {
    const mainBefore = git(repo.main, ['rev-parse', 'main']);
    const result = runLocalDry(repo.work);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /merge:ci/);
    assert.doesNotMatch(result.stdout, /本地门禁 1\//);
    assert.equal(git(repo.main, ['rev-parse', 'main']), mainBefore);
  } finally {
    fs.rmSync(repo.root, { recursive: true, force: true });
  }
});

test('merge:local refuses a pure-rename protocol file moved into web (git mv keeps the old path)', () => {
  const repo = initTempRepo({ 'packages/protocol/src/index.ts': 'export const keep = 1;\n' });
  try {
    fs.mkdirSync(path.join(repo.work, 'web/src'), { recursive: true });
    git(repo.work, ['mv', 'packages/protocol/src/index.ts', 'web/src/moved.ts']);
    git(repo.work, ['commit', '-m', 'refactor: move protocol file']);
    const result = runLocalDry(repo.work);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /merge:ci/);
    assert.doesNotMatch(result.stdout, /改动范围：web/);

    const ciScope = spawnSync(process.execPath, [mergeScript, '--ci', '--dry-run'], {
      cwd: repo.work,
      encoding: 'utf8',
    });
    assert.equal(ciScope.status, 0, ciScope.stdout + ciScope.stderr);
    assert.match(ciScope.stdout, /改动范围：full/);
  } finally {
    fs.rmSync(repo.root, { recursive: true, force: true });
  }
});

test('merge:local --dry-run accepts docs-only and prints without merging', () => {
  const repo = tempRepo({ 'docs/note.md': 'note\n' }, 'docs: add note');
  try {
    const mainBefore = git(repo.main, ['rev-parse', 'main']);
    const result = runLocalDry(repo.work);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /改动范围：docs/);
    assert.match(result.stdout, /dry-run/);
    assert.equal(git(repo.main, ['rev-parse', 'main']), mainBefore);
  } finally {
    fs.rmSync(repo.root, { recursive: true, force: true });
  }
});

test('a tests-only branch runs the ci local gate, not docs-only or full', () => {
  const repo = tempRepo({ 'tests/unit/example.test.ts': 'export {};\n' }, 'test: add example');
  try {
    const result = runLocalDry(repo.work);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /改动范围：ci/);
    assert.match(result.stdout, /pnpm typecheck/);
    assert.match(result.stdout, /pnpm test:unit/);
    assert.doesNotMatch(result.stdout, /pnpm test:server/);
    assert.doesNotMatch(result.stdout, /Web 构建/);
  } finally {
    fs.rmSync(repo.root, { recursive: true, force: true });
  }
});

test('merge:ci passes local main SHA as CI base and follows e2e routing instead of forcing full', () => {
  const repo = tempRepo({ 'web/src/components/costs/CostsView.tsx': 'export {};\n' }, 'feat: costs view');
  try {
    const mainSha = git(repo.main, ['rev-parse', 'main']);
    const result = spawnSync(process.execPath, [mergeScript, '--ci', '--dry-run'], {
      cwd: repo.work,
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, new RegExp(`-f base=${mainSha}`));
    assert.match(result.stdout, /e2e=受影响 spec/);
    assert.doesNotMatch(result.stdout, /e2e=full|e2e full|全量分片/);
  } finally {
    fs.rmSync(repo.root, { recursive: true, force: true });
  }
});

test('merge:ci run from the main worktree with a branch argument matches the branch CI run', () => {
  const repo = tempRepo({ 'web/src/components/costs/CostsView.tsx': 'export {};\n' }, 'feat: costs view');
  const remote = path.join(repo.root, 'remote.git');
  const bin = path.join(repo.root, 'bin');
  try {
    git(repo.root, ['init', '--bare', remote]);
    git(repo.main, ['remote', 'add', 'origin', remote]);
    const branchSha = git(repo.work, ['rev-parse', 'HEAD']);
    const stateFile = path.join(repo.root, 'gh-dispatched');
    fs.mkdirSync(bin);
    const fakeGh = path.join(bin, 'gh');
    fs.writeFileSync(
      fakeGh,
      `#!/bin/sh
if [ "$1" = "workflow" ] && [ "$2" = "run" ]; then
  : > "$FAKE_GH_STATE"
  exit 0
fi
if [ "$1" = "run" ] && [ "$2" = "list" ]; then
  if [ -f "$FAKE_GH_STATE" ]; then
    printf '%s\\n' '[{"databaseId":1,"headSha":"'"$FAKE_HEAD_SHA"'","status":"completed","conclusion":"success","createdAt":"2027-01-01T00:00:00Z","url":"https://example.invalid/run/1"}]'
  else
    printf '%s\\n' '[]'
  fi
  exit 0
fi
if [ "$1" = "run" ] && [ "$2" = "view" ]; then
  printf '%s\\n' '{"jobs":[]}'
  exit 0
fi
exit 0
`,
    );
    fs.chmodSync(fakeGh, 0o755);
    const result = spawnSync(process.execPath, [mergeScript, 'fix/demo', '--ci'], {
      cwd: repo.main,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        FAKE_HEAD_SHA: branchSha,
        FAKE_GH_STATE: stateFile,
      },
      timeout: 15000,
      killSignal: 'SIGKILL',
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /CI 通过/);
    assert.equal(git(repo.main, ['rev-parse', 'main']), branchSha);
  } finally {
    fs.rmSync(repo.root, { recursive: true, force: true });
  }
});

test('merge gate refuses a branch that is behind the latest local main', () => {
  const repo = tempRepo({ 'web/src/components/costs/CostsView.tsx': 'export {};\n' }, 'feat: costs view');
  try {
    fs.writeFileSync(path.join(repo.main, 'README.md'), '# demo\n\nmoved\n');
    git(repo.main, ['add', 'README.md']);
    git(repo.main, ['commit', '-m', 'docs: advance main']);
    for (const args of [
      ['--local', '--dry-run'],
      ['--ci', '--dry-run'],
    ]) {
      const result = spawnSync(process.execPath, [mergeScript, ...args], {
        cwd: repo.work,
        encoding: 'utf8',
      });
      assert.equal(result.status, 1, result.stdout + result.stderr);
      assert.match(result.stderr, /落后 main/);
    }
  } finally {
    fs.rmSync(repo.root, { recursive: true, force: true });
  }
});
