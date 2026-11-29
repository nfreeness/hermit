import { fileURLToPath } from 'node:url';

/**
 * The isolated stack the suite runs against by default.
 *
 * The e2e specs write global preferences (the detail level, appearance,
 * project order, permission mode) and create/remove projects. Pointed at a dev
 * or packaged instance, those writes land in the developer's real
 * `~/.hermit-ai/config.json` — and because dev can share production data, an
 * interrupted run could leave the real transcript stuck at a level nobody
 * picked. Playwright therefore starts its own server with a sandboxed data
 * directory; `HERMIT_URL` still opts into an already-running instance.
 *
 * The ports deliberately differ from `pnpm dev` (8788/5173) so both can run at
 * the same time and neither can silently adopt the other's process.
 */
// Defaults keep the suite away from `pnpm dev`; the env override lets two
// worktrees run their own isolated stack at the same time instead of fighting
// over the fixed pair.
export const E2E_API_PORT = Number(process.env.HERMIT_E2E_API_PORT) || 8898;
export const E2E_WEB_PORT = Number(process.env.HERMIT_E2E_WEB_PORT) || 5174;
export const E2E_API_URL = `http://127.0.0.1:${E2E_API_PORT}`;
export const E2E_WEB_URL = `http://127.0.0.1:${E2E_WEB_PORT}`;

/** Config, state, attachments and the token live here; wiped on every run. */
export const E2E_SANDBOX_DIR = fileURLToPath(new URL('../../tmp/e2e-sandbox', import.meta.url));
