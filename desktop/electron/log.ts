import { DESKTOP_HOST_PATHS } from './paths.js';
import { bindDesktopLogPaths } from '@hermit/runtime/log';

/**
 * Desktop log entry: bind the shared implementation in `@hermit/runtime/log`
 * to the desktop host paths once, then re-export the same module-level surface.
 * Importing this module still has no file side effects.
 */
bindDesktopLogPaths(DESKTOP_HOST_PATHS);

export {
  abortDesktopSession,
  beginDesktopSession,
  desktopEventLevel,
  desktopLogLevelFromEnv,
  initDesktopLog,
  logDesktopEvent,
  markDesktopCleanExit,
  markDesktopCrash,
  migrateLegacyDesktopLog,
  resetDesktopLogForTests,
} from '@hermit/runtime/log';
export type {
  BeginDesktopSessionOptions,
  DesktopLogData,
  DesktopLogScalar,
  DesktopLogValue,
  DesktopRunMarker,
  InitDesktopLogOptions,
} from '@hermit/runtime/log';
