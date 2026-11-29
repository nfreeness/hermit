import { parentPort } from 'node:worker_threads';
import { register } from 'tsx/esm/api';

register();

const { sourceById } = await import('./sources/index.ts');
const { parseForIndex } = await import('../claude/parser.ts');

/**
 * One worker module for both transcript jobs. Cost scans and read-model parses
 * share the pool, so a worker must be able to take either one; per-kind workers
 * would leave cost scans queued behind the whole text pass.
 *
 * The pool waits for this before trusting the worker with a job: a module that
 * fails to load emits `error`, but a pool cannot tell that apart from a worker
 * that died later unless it knows the worker got this far.
 */
parentPort.postMessage({ ready: true });

parentPort.on('message', async (message) => {
  try {
    let data;
    if (message.kind === 'index') {
      // `parseForIndex` never touches the parser's caches, so one file's parsed
      // objects are released when this handler returns.
      data = parseForIndex(message.file, message.sessionId, message.collectText === true);
    } else {
      const source = sourceById(message.source);
      data = source ? await source.parseFile(message.file, message.options) : null;
    }
    parentPort.postMessage({ id: message.id, data });
  } catch (error) {
    parentPort.postMessage({
      id: message.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
});
