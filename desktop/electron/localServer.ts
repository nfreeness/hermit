import os from 'node:os';
import path from 'node:path';
import type { HostAdapter } from '@hermit/platform';
import { createHostAdapter } from '@hermit/platform';
import { LocalServer as RuntimeLocalServer, type LocalServerOptions } from '@hermit/runtime/localServer';
import { DESKTOP_HOST_PATHS, HERMIT_HOME } from './paths.js';
import { logDesktopEvent } from './log.js';

/**
 * Desktop binding of the shared local-server lifecycle: fixed desktop paths,
 * the platform host adapter and the desktop log writer. The lifecycle itself
 * lives in `@hermit/runtime/localServer`.
 */
export const desktopHost: HostAdapter = createHostAdapter({
  env: process.env,
  home: HERMIT_HOME,
  defaultHome: path.join(os.homedir(), '.hermit-ai'),
});

export class LocalServer extends RuntimeLocalServer {
  constructor(options: LocalServerOptions) {
    super(DESKTOP_HOST_PATHS, desktopHost, {
      ...options,
      service: options.service ?? desktopHost.service,
      log: options.log ?? ((msg, data) => logDesktopEvent(msg, undefined, data)),
    });
  }
}

export { isHermitServer } from '@hermit/runtime/localServer';

/** @public Desktop export surface kept for shell/script callers. */
export type {
  IntentionalStopInfo,
  LocalServerOptions,
  ServerHealth,
  ServerRecoveryHandlers,
  StopFailureReason,
  StopMethod,
  StopOptions,
  StopResult,
} from '@hermit/runtime/localServer';
