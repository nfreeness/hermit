import { applyBaselineEnv, stripHostSessionEnv } from './process/host-env.js';

/**
 * Runs before anything else in the server, because two consumers read the
 * environment at import time: `config.ts` resolves HERMIT_* and
 * CLAUDE_CONFIG_DIR, and the Agent SDK builds its child environment from
 * `process.env` when a run starts. Cleaning it later would leave both holding
 * host values.
 *
 * Two passes, in this order: the first records whether we were started inside
 * another Claude session and drops that session's namespace; the second keeps
 * only what a Finder-launched app would have seen, so a shell launch behaves
 * the same.
 */
stripHostSessionEnv(process.env);
applyBaselineEnv(process.env);
