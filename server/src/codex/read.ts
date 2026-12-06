import type { Harness } from '../agent/registry.js';

/**
 * The read side of the Codex harness: everything except starting a turn.
 *
 * Split out so the transcript reader and the driver can be built and reviewed
 * independently — `backend.ts` joins them into the one registration the
 * registry expects.
 */
export type CodexReadSide = Omit<
  Harness,
  'backend' | 'features' | 'builtinPrompts' | 'readModel' | 'startRun' | 'availability'
>;

export { codexRead } from './rollout/transcript.js';
