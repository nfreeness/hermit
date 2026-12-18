import { parentPort } from 'node:worker_threads';
import { register } from 'tsx/esm/api';

register();

const core = await import('./run-spool-worker.ts');
core.startSpoolWorker((message) => parentPort.postMessage(message));

parentPort.on('message', (message) => {
  core.handleSpoolMessage(message);
});
