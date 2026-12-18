import { parentPort } from 'node:worker_threads';
import { register } from 'tsx/esm/api';

register();

const core = await import('./interactive-core.ts');
core.configureWorkerCaches();
core.startWorkerStatsHeartbeat((message) => parentPort.postMessage(message));

// Nothing is preloaded after ready: an idle detail worker must stay cheap to
// spawn and keep its event loop free. Export jobs import @hermit/export on
// demand for the first export only.
parentPort.postMessage({ type: 'ready' });

parentPort.on('message', (message) => {
  void core.handleInteractiveMessage(message, (result) => parentPort.postMessage(result));
});
