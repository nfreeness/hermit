import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The isolated stack the suite runs against by default.
 *
 * The e2e specs write global preferences (the detail level, appearance,
 * project order, permission mode) and create/remove projects. Pointed at a
 * packaged instance, those writes land in the developer's real
 * `~/.hermit-ai/config.json` — an interrupted run could leave the real
 * transcript stuck at a level nobody picked. Playwright therefore starts its
 * own server with a sandboxed data directory; `HERMIT_URL` still opts into an
 * already-running instance.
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

/**
 * Config, state, attachments and the token live here; wiped on every run.
 *
 * The env override gives each shard (or worktree) its own sandbox. Like the
 * server wrapper, only paths under the repo `tmp/` are accepted: this
 * directory is wiped, and a typo must not point it at real data.
 */
const repoRoot = fileURLToPath(new URL('../..', import.meta.url)).replace(/\/+$/, '');
const sandboxRoot = path.join(repoRoot, 'tmp');
export const E2E_SANDBOX_DIR = path.resolve(
  process.env.HERMIT_E2E_SANDBOX_DIR || path.join(sandboxRoot, 'e2e-sandbox'),
);
if (!E2E_SANDBOX_DIR.startsWith(sandboxRoot + path.sep)) {
  throw new Error(`e2e sandbox must live under ${sandboxRoot}: ${E2E_SANDBOX_DIR}`);
}
