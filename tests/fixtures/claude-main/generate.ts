/**
 * Regenerate the Claude Code baseline fixtures from a `main` checkout.
 *
 *   server/node_modules/.bin/tsx tests/fixtures/claude-main/generate.ts --root <checkout>
 *
 * The checkout must be the behaviour baseline (normally a detached worktree of
 * `main`), not this branch. The script refuses to run when it resolves to the
 * same commit as this worktree, so a fixture can never be generated from the
 * code it is supposed to guard.
 *
 * It links `<checkout>/node_modules/@hermit/protocol` to that checkout's own
 * `packages/protocol` (relative import resolution for the parser) and writes
 * one JSON file per surface under `expected/`. The test calls the same module
 * paths through `collect.ts`; only the source revision differs.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  eventSnapshot,
  normalizeSnapshot,
  titleSnapshot,
  transcriptSnapshot,
  type ClaudeMapApi,
  type ClaudeParseApi,
  type ClaudeTitleApi,
  type TitleCase,
} from './collect.js';

const fixtureDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(fixtureDir, '../../..');

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

const rootIndex = process.argv.indexOf('--root');
const root = rootIndex === -1 ? null : path.resolve(process.argv[rootIndex + 1] ?? '');
if (!root) fail('usage: generate.ts --root <checkout-of-main>');
if (!existsSync(path.join(root, 'server/src/claude/parser.ts'))) {
  fail(`not a Hermit checkout: ${root}`);
}

const git = (...args: string[]): string => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();

const baselineCommit = git('rev-parse', 'HEAD');
const hereCommit = execFileSync('git', ['-C', repoRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
if (baselineCommit === hereCommit) {
  fail(
    `--root resolves to ${baselineCommit}, the same commit as this worktree. ` +
      'Check out the baseline (normally main) in a separate worktree first.',
  );
}

// A different commit is not enough: a detached v2 checkout also has its own
// HEAD. The baseline is defined as main's behaviour, so the commit must be in
// main's history; otherwise a regression fixture would be generated from the
// code under test and the comparison would be vacuously green.
try {
  execFileSync('git', ['-C', root, 'merge-base', '--is-ancestor', baselineCommit, 'main'], { stdio: 'ignore' });
} catch {
  fail(
    `baseline ${baselineCommit} is not on main in ${root}. ` +
      'The baseline must come from main (or an older commit on main), never from a branch/v2 checkout.',
  );
}

const dirty = git('status', '--porcelain');
if (dirty) {
  fail(`the baseline checkout has uncommitted changes:\n${dirty}\nClean it before generating a baseline.`);
}

// The parser imports `@hermit/protocol/...` through its own checkout. Point
// that name at the baseline's protocol source, never at this worktree's.
const hermitScope = path.join(root, 'node_modules/@hermit');
mkdirSync(hermitScope, { recursive: true });
const protocolLink = path.join(hermitScope, 'protocol');
if (!existsSync(protocolLink)) {
  symlinkSync(path.join(root, 'packages/protocol'), protocolLink, 'dir');
}

const load = async (relative: string): Promise<Record<string, unknown>> =>
  (await import(pathToFileURL(path.join(root, relative)).href)) as Record<string, unknown>;

const parser = (await load('server/src/claude/parser.ts')) as unknown as ClaudeParseApi;
const events = (await load('server/src/agent/events.ts')) as unknown as ClaudeMapApi;
const titles = (await load('server/src/claude/title-seed.ts')) as unknown as ClaudeTitleApi;
const usage = (await load('server/src/usage/normalize.ts')) as unknown as {
  normalizePlanUsage(account: unknown, usage: unknown, now?: number): unknown;
};
const pricing = (await load('server/src/costs/pricing.ts')) as unknown as {
  costOf(resolved: unknown, tokens: unknown): number;
};

const readInput = (relative: string): unknown =>
  JSON.parse(readFileSync(path.join(fixtureDir, 'input', relative), 'utf8'));

function writeExpected(relative: string, value: unknown): void {
  const file = path.join(fixtureDir, 'expected', relative);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(normalizeSnapshot(value), null, 2)}\n`);
}

for (const session of ['basic', 'compact'] as const) {
  const file = path.join(fixtureDir, 'input/transcript', `${session}.jsonl`);
  const firstLine = readFileSync(file, 'utf8')
    .split('\n')
    .find((line) => line.trim());
  const id = firstLine ? (JSON.parse(firstLine) as { sessionId?: string }).sessionId : undefined;
  if (!id) fail(`no sessionId in ${file}`);
  writeExpected(`transcript/${session}.json`, transcriptSnapshot(parser, file, id));
}

writeExpected('events.json', eventSnapshot(events, readInput('events.json') as Record<string, unknown>[]));
writeExpected('titles.json', titleSnapshot(titles, readInput('titles.json') as TitleCase[]));

const usageCases = readInput('usage.json') as Array<{ account: unknown; usage: unknown; now: number }>;
writeExpected(
  'usage.json',
  usageCases.map((testCase) => usage.normalizePlanUsage(testCase.account, testCase.usage, testCase.now)),
);

const costCases = readInput('costs.json') as Array<{ resolved: unknown; usage: unknown }>;
writeExpected(
  'costs.json',
  costCases.map((testCase) => pricing.costOf(testCase.resolved, testCase.usage)),
);

writeFileSync(
  path.join(fixtureDir, 'expected/meta.json'),
  `${JSON.stringify({ baselineCommit, generatedBy: 'tests/fixtures/claude-main/generate.ts' }, null, 2)}\n`,
);

// `pnpm check` formats fixtures too; keep regenerated output byte-identical to
// what the branch's own format check expects.
execFileSync(path.join(repoRoot, 'node_modules/.bin/biome'), ['format', '--write', path.join(fixtureDir, 'expected')], {
  cwd: repoRoot,
  stdio: 'ignore',
});

process.stdout.write(`wrote fixtures from ${baselineCommit}\n`);
