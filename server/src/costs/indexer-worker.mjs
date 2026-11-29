import os from 'node:os';
import { register } from 'tsx/esm/api';

// The indexer owns its parse pool. Keep it below the read model's budget: the
// main thread's pool and this one are separate module instances in separate
// threads, so the default eight-per-pool would double the machine's workers.
// An explicit HERMIT_COST_WORKERS is respected in both threads.
if (!process.env.HERMIT_COST_WORKERS) {
  const parallel = os.availableParallelism?.() ?? 4;
  process.env.HERMIT_COST_WORKERS = String(Math.max(1, Math.min(4, Math.floor(parallel / 2))));
}

register();

// The indexer module starts discovery as soon as it loads; the host waits for
// its `ready` message before opening the read-only connection.
await import('./indexer.ts');
