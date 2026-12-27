import { parentPort } from 'node:worker_threads';
import { register } from 'tsx/esm/api';

register();

const { sourceById } = await import('./sources/index.ts');
const { parseIndexForBackend, parseBoundedTailForBackend } = await import('../agent/index-parse.ts');
let queryWorker = null;
const loadQueryWorker = () => {
  queryWorker ??= import('./query-worker.ts');
  return queryWorker;
};

function mb(bytes) {
  return Math.round((bytes / (1024 * 1024)) * 10) / 10;
}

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
  const started = performance.now();
  try {
    let data;
    if (message.task) {
      const { runReadModelTask } = await import('../read-model/worker-task.ts');
      data = await runReadModelTask(message.task, { threadId: message.threadId, file: message.file });
    } else if (message.kind === 'index' || message.kind === 'tail') {
      // Each parser never touches another session's caches, so one file's
      // parsed objects are released when this handler returns.
      if (message.kind === 'tail' && message.metaOnly === true) {
        const { captureFileMeta } = await import('../transcript/file-meta.ts');
        data = captureFileMeta(message.file, message.sessionId, {
          turnDurationsDigest: message.turnDurationsDigest ?? '',
        });
      } else {
        data =
          message.kind === 'tail' || message.boundedTail === true
            ? await parseBoundedTailForBackend(
                message.profile,
                message.file,
                message.sessionId,
                message.turnDurationsDigest ?? '',
              )
            : await parseIndexForBackend(
                message.profile,
                message.file,
                message.sessionId,
                message.collectText === true,
                message.wantTail === true,
                message.turnDurationsDigest ?? '',
              );
      }
    } else if (message.kind === 'costQuery') {
      const { readWorkerCostSummary } = await loadQueryWorker();
      data = readWorkerCostSummary(message.request);
    } else {
      const source = sourceById(message.source);
      data = source ? await source.parseFile(message.file, message.options) : null;
    }
    const memory = process.memoryUsage();
    const usage = process.resourceUsage();
    parentPort.postMessage({
      id: message.id,
      data,
      stats: {
        ms: Math.round((performance.now() - started) * 10) / 10,
        heapUsedMB: mb(memory.heapUsed),
        rssMB: mb(memory.rss),
        maxRssMB: mb(usage.maxRSS * 1024),
      },
    });
  } catch (error) {
    const memory = process.memoryUsage();
    const usage = process.resourceUsage();
    let meta = null;
    if (message.kind === 'index' || message.kind === 'tail') {
      try {
        const { captureFileMeta } = await import('../transcript/file-meta.ts');
        meta = captureFileMeta(message.file, message.sessionId, {
          turnDurationsDigest: message.turnDurationsDigest ?? '',
        });
      } catch {
        meta = null;
      }
    }
    parentPort.postMessage({
      id: message.id,
      meta,
      error: error instanceof Error ? error.message : String(error),
      stats: {
        ms: Math.round((performance.now() - started) * 10) / 10,
        heapUsedMB: mb(memory.heapUsed),
        rssMB: mb(memory.rss),
        maxRssMB: mb(usage.maxRSS * 1024),
      },
    });
  }
});
