import { createHostAdapter } from '@hermit/platform';
import { childProcessEnv } from './host-env.js';

/**
 * Shared host adapter for server process management. The child environment is
 * stripped first so helper processes launched by the adapter (`ps`,
 * `caffeinate`, `systemd-inhibit`, PowerShell) never inherit Hermit's private
 * launch variables.
 */
export const host = createHostAdapter({
  env: childProcessEnv(process.env),
  warn: (message) => console.warn(message),
});
