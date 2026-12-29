import type { HostAdapter } from '@hermit/platform';
import { createHostAdapter } from '@hermit/platform';
import { LocalServer as RuntimeLocalServer, type LocalServerOptions } from '@hermit/runtime/localServer';
import { DESKTOP_HOST_PATHS } from './paths.js';
import { logDesktopEvent } from './log.js';

/**
 * Desktop binding of the shared local-server lifecycle: fixed desktop paths,
 * the platform host adapter and the desktop log writer. The lifecycle itself
 * lives in `@hermit/runtime/localServer`.
 */
const desktopHost: HostAdapter = createHostAdapter();

export class LocalServer extends RuntimeLocalServer {
  constructor(options: LocalServerOptions) {
    super(DESKTOP_HOST_PATHS, desktopHost, {
      ...options,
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
