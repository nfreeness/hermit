/**
 * Generate a deterministic synthetic transcript corpus for cost benchmarks.
 *
 *   pnpm -C server costs:fixture --out /tmp/hermit-corpus --size 1GB
 *
 * `--out` becomes `CLAUDE_CONFIG_DIR`; it must be empty. The generator writes
 * only `projects/` and `fixture.json`, and never touches `~/.claude`.
 */
import { generateFixture } from '../src/costs/bench/fixture.js';
import { formatBytes, parseBytes } from '../src/costs/bench/bytes.js';

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const out = arg('out');
if (!out) {
  console.error('usage: pnpm -C server costs:fixture --out <empty dir> [--size 1GB] [--seed 1] [--now ISO]');
  process.exit(1);
}

const size = parseBytes(arg('size') ?? '1GB');
const seed = Number(arg('seed') ?? 1);
if (!Number.isInteger(seed)) throw new Error(`--seed must be an integer, got ${arg('seed')}`);
const nowArg = arg('now');
const now = nowArg ? new Date(nowArg) : new Date();
if (Number.isNaN(now.getTime())) throw new Error(`invalid --now: ${nowArg}`);
const activeArg = arg('active');
const activeBytes = activeArg ? parseBytes(activeArg) : undefined;

const summary = generateFixture({ outDir: out, targetBytes: size, activeBytes, seed, now });
console.log(
  JSON.stringify(
    {
      ...summary,
      bytesLabel: formatBytes(summary.bytes),
    },
    null,
    2,
  ),
);
