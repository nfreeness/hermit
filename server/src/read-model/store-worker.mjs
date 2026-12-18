import { register } from 'tsx/esm/api';

register();

await import('./store-worker.ts');
