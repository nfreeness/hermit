/**
 * Self-check for the `generate.ts` baseline guard.
 *
 *   server/node_modules/.bin/tsx tests/fixtures/claude-main/guard-check.ts
 *
 * It builds a throwaway detached worktree at a commit outside main's history
 * (a child of this branch's HEAD) and requires the generator to refuse it.
 * That is the counterexample the guard exists for: a detached v2-style
 * checkout has a different HEAD but must never become the baseline.
 *
 * The worktree lives under the repository's ignored `tmp/` and is removed in a
 * `finally` block, so no v2 checkout is left behind.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const fixtureDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(fixtureDir, '../../..');
const tsx = path.join(repoRoot, 'server/node_modules/.bin/tsx');
const generator = path.join(fixtureDir, 'generate.ts');

const sandbox = mkdtempSync(path.join(repoRoot, 'tmp/baseline-guard-'));
const checkout = path.join(sandbox, 'checkout');
let worktreeAdded = false;

function git(...args: string[]): string {
  return execFileSync('git', ['-C', repoRoot, ...args], { encoding: 'utf8' }).trim();
}

try {
  // Neither the same commit as this worktree nor reachable from main: the
  // same-HEAD check cannot be what rejects this input.
  const commit = execFileSync(
    'git',
    [
      '-C',
      repoRoot,
      '-c',
      'user.name=baseline-guard',
      '-c',
      'user.email=baseline-guard@example.invalid',
      'commit-tree',
      '-p',
      'HEAD',
      '-m',
      'baseline guard self-check',
      'HEAD^{tree}',
    ],
    { encoding: 'utf8' },
  ).trim();
  git('worktree', 'add', '--detach', checkout, commit);
  worktreeAdded = true;

  const result = spawnSync(tsx, [generator, '--root', checkout], { encoding: 'utf8' });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  if (result.status !== 1 || !output.includes('not on main')) {
    process.stderr.write(output);
    throw new Error(`expected exit 1 with a main-ancestry error, got ${result.status}`);
  }
  process.stdout.write('guard-check: detached non-main checkout rejected\n');
} finally {
  if (worktreeAdded) git('worktree', 'remove', '--force', checkout);
  rmSync(sandbox, { recursive: true, force: true });
}
