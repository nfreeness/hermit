/**
 * Sandbox probe for the user settings tier.
 *
 * The resolver locates the user tier through `CLAUDE_CONFIG_DIR`, which it reads
 * from `process.env` on every call. That variable is process-global, so pointing
 * it at the probe's throwaway directory on the server thread would also point
 * every concurrent snapshot read, write and SDK session there. A worker thread
 * gets its own copy of the environment, so the swap stays inside this file.
 *
 * Plain ESM rather than TypeScript: a `.ts` entry point needs the dev runner's
 * loader in the worker too, which is not worth the fragility.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parentPort } from 'node:worker_threads';
import { resolveSettings } from '@anthropic-ai/claude-agent-sdk';

/** @type {{ root: string, scope: 'user' | 'project' | 'local' } | null} */
let job = null;

function accept(value) {
  const dir = job.scope === 'user' ? job.root : path.join(job.root, '.claude');
  const name = job.scope === 'local' ? 'settings.local.json' : 'settings.json';
  writeFileSync(path.join(dir, name), JSON.stringify(value));
  return resolveSettings({
    ...(job.scope === 'user' ? {} : { cwd: job.root }),
    settingSources: [job.scope],
  }).then((resolved) => resolved.sources.some((source) => source.source === job.scope));
}

parentPort.on('message', async (message) => {
  try {
    if (message.type === 'init') {
      job = { root: message.root, scope: message.scope };
      if (job.scope !== 'user') mkdirSync(path.join(job.root, '.claude'), { recursive: true });
      parentPort.postMessage({ type: 'ready' });
      return;
    }
    if (message.type === 'test') {
      const accepted = await accept(message.value);
      parentPort.postMessage({ type: 'result', id: message.id, accepted });
      return;
    }
    parentPort.postMessage({ type: 'result', id: message.id, error: 'unknown message' });
  } catch (error) {
    parentPort.postMessage({
      type: 'result',
      id: message.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
});
