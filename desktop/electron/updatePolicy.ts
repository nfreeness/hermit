export {
  isBusyPhase,
  compareVersions,
  isNewerVersion,
  normalizeProgress,
  nextCheckDelayMs,
  classifyUpdateError,
  STARTUP_CHECK_DELAY_MS,
  ACTIVITY_CHECK_INTERVAL_MS,
} from '@hermit/runtime/updatePolicy';
export type { UpdatePhase, UpdateErrorCode, UpdateOperation, UpdatePresentation } from '@hermit/runtime/updatePolicy';
