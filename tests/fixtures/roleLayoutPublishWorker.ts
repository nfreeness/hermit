/**
 * Child-process worker for real multi-process role layout publish races.
 * Prints `__READY__`, waits for the orchestrator's go file, then publishes
 * into the shared home via the async ensure path.
 */
import { existsSync } from 'node:fs';
import { ensureRuntimeAsync } from '../../packages/runtime/src/runtime.ts';

const [stageRoot, home, platform, arch, buildId, goFile] = process.argv.slice(2);
if (!stageRoot || !home || !platform || !arch || !buildId || !goFile) {
  process.stderr.write('usage: roleLayoutPublishWorker <stageRoot> <home> <platform> <arch> <buildId> <goFile>\n');
  process.exit(2);
}

process.stdout.write('__READY__\n');
const deadline = Date.now() + 15_000;
while (!existsSync(goFile) && Date.now() < deadline) {
  await new Promise((resolve) => setTimeout(resolve, 5));
}

try {
  const layout = await ensureRuntimeAsync({
    stageRoot,
    home,
    buildId,
    platform,
    arch,
    roleLayout: true,
  });
  process.stdout.write(`__RESULT__${JSON.stringify({ runtimeDir: layout.runtimeDir })}\n`);
} catch (error) {
  process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
  process.exitCode = 1;
}
