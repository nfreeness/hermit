import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROJECT_NAMES, SESSION_IDS, projectPaths, writeCorpus } from '../tests/e2e/corpus.ts';
import { codexHomeFor, writeCodexCorpus } from '../tests/e2e/codex-corpus.ts';

/**
 * Backend for the Playwright suite.
 *
 * Playwright starts this instead of reusing `pnpm dev` so the specs can write
 * preferences and projects freely: everything lands in `tmp/e2e-sandbox`
 * (config, state, attachments, token, transcripts) and is wiped on the next
 * run. Without this, a suite pointed at a dev instance that shares production
 * data mutates the developer's real config — and an interrupted run leaves the
 * detail level changed with no user action.
 *
 * The transcript corpus is generated (`tests/e2e/corpus.ts`), not read from
 * `~/.claude`: every spec gets the same shapes on every machine, so a clean
 * checkout and CI run the same assertions instead of skipping most of them.
 * Preferences are deliberately not seeded: the timeline, appearance,
 * shortcuts and last permission mode all start at their defaults, which is
 * what the specs assume.
 */
const repoRoot = fileURLToPath(new URL('..', import.meta.url)).replace(/\/+$/, '');
const sandboxRoot = path.join(repoRoot, 'tmp');
const sandbox = path.resolve(process.env.HERMIT_E2E_SANDBOX_DIR || path.join(sandboxRoot, 'e2e-sandbox'));
// This script wipes the directory. A typo in the env override must not take
// `~/.hermit-ai` or the checkout with it, and a same-named directory elsewhere
// (`~/e2e-sandbox`) is not a good enough reason to start deleting.
if (!sandbox.startsWith(sandboxRoot + path.sep)) {
  throw new Error(`refusing to wipe ${sandbox}: e2e sandbox must live under ${sandboxRoot}`);
}
const port = process.env.HERMIT_E2E_API_PORT || '8898';
const webPort = process.env.HERMIT_E2E_WEB_PORT || '5174';
const token = randomBytes(24).toString('base64url');

rmSync(sandbox, { recursive: true, force: true });
mkdirSync(path.join(sandbox, 'attachments'), { recursive: true, mode: 0o700 });

const claudeDir = path.join(sandbox, 'claude');
writeCorpus({ claudeConfigDir: claudeDir, repoRoot });
// The Codex side gets its own generated rollout tree; `CODEX_HOME` below keeps
// the reader inside the sandbox instead of the developer's `~/.codex`.
const codexHome = codexHomeFor(sandbox);
writeCodexCorpus({ codexHome, repoRoot });

const paths = projectPaths(repoRoot);
const addedAt = '2026-10-01T00:00:00.000Z';
const config = {
  projects: [
    { path: paths.hermit, name: PROJECT_NAMES.hermit, addedAt },
    { path: paths.packages, name: PROJECT_NAMES.packages, addedAt },
    { path: paths.server, name: PROJECT_NAMES.server, addedAt },
  ],
  projectOrder: [paths.hermit, paths.packages, paths.server],
};

writeFileSync(path.join(sandbox, 'config.json'), JSON.stringify(config, null, 2) + '\n', {
  mode: 0o600,
});
// `/api/sessions` merges pinned/archived/model from app state; the archive and
// pin shapes are part of the corpus contract. Unread is deliberately absent:
// it is a live mark the attention spec creates through the API, and seeding it
// would make the count depend on the previous run.
writeFileSync(
  path.join(sandbox, 'state.json'),
  `${JSON.stringify({
    sessions: {
      [SESSION_IDS.pinnedOne]: { pinnedAt: '2026-11-20T00:00:00.000Z' },
      [SESSION_IDS.pinnedTwo]: { pinnedAt: '2026-11-19T00:00:00.000Z' },
      [SESSION_IDS.archived]: { archivedAt: '2026-11-21T00:00:00.000Z' },
    },
  })}\n`,
  { mode: 0o600 },
);
// The test process reads this; the server gets the same value via HERMIT_TOKEN.
writeFileSync(path.join(sandbox, 'token'), token + '\n', { mode: 0o600 });

// The shell that launches the suite may carry a dev/desktop configuration.
// None of Hermit's own paths may leak into the sandbox: they would point at
// real data, and an inherited token would make the specs authenticate against
// the wrong instance. `CLAUDE_CONFIG_DIR` is replaced too: the sandbox ships
// its own generated corpus, so a run never reads or forks the developer's real
// transcripts.
const env = { ...process.env };
for (const key of [
  'CLAUDE_CONFIG_DIR',
  'CODEX_BIN',
  'CODEX_HOME',
  'HERMIT_STATE_DIR',
  'HERMIT_DATA_DIR',
  'HERMIT_CONFIG_FILE',
  'HERMIT_OWNER',
  'HERMIT_TOKEN',
  'HERMIT_REMOTE',
  'HERMIT_ALLOWED_SOURCES',
  'HERMIT_ALLOWED_ORIGINS',
  'HERMIT_HTTPS_ORIGIN',
  'HERMIT_KEEP_AWAKE',
  'HERMIT_LOG_FILE',
  'HERMIT_BUILD_ID',
  'HERMIT_TERMINAL_DISABLED',
  'HERMIT_TERMINAL_OWNER_GRACE_MS',
  'HERMIT_TIME_ZONE',
  'HERMIT_COST_WORKERS',
  'PORT',
  'HOST',
]) {
  delete env[key];
}
Object.assign(env, {
  PORT: port,
  HOST: '127.0.0.1',
  CLAUDE_CONFIG_DIR: claudeDir,
  CODEX_HOME: codexHome,
  HERMIT_OWNER: 'e2e',
  HERMIT_STATE_DIR: sandbox,
  HERMIT_DATA_DIR: sandbox,
  HERMIT_CONFIG_FILE: path.join(sandbox, 'config.json'),
  HERMIT_TOKEN: token,
  HERMIT_REMOTE: '0',
  // The browser talks to Vite, and Vite forwards the page's Origin. The
  // server's built-in allow-list only knows its own port and the dev ports
  // (5173/4173), so the sandbox's web origin has to be named explicitly or
  // every write from the page is rejected as `origin not allowed`.
  HERMIT_ALLOWED_ORIGINS: `http://127.0.0.1:${webPort},http://localhost:${webPort}`,
  // Long enough for a reload to reconnect and reclaim its shells — the Vite
  // dev server can take several seconds to open the new socket — short enough
  // that the "closed page reaps its terminal" case finishes inside a test.
  HERMIT_TERMINAL_OWNER_GRACE_MS: '20000',
});

const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
  cwd: path.join(repoRoot, 'server'),
  env,
  stdio: 'inherit',
});

/**
 * Take the server down with the wrapper.
 *
 * Playwright stops a webServer with SIGTERM, but the server drains before it
 * exits and a run that ends while it is still draining used to leave the
 * process holding :8898 — the next run then fails with "already used" before
 * a single test runs.
 */
let stopping = false;
function stop(signal) {
  if (stopping) return;
  stopping = true;
  if (child.exitCode !== null) {
    process.exit(0);
    return;
  }
  child.kill(signal);
  const force = setTimeout(() => {
    if (child.exitCode === null) child.kill('SIGKILL');
  }, 5_000);
  force.unref();
}
process.on('SIGTERM', () => stop('SIGTERM'));
process.on('SIGINT', () => stop('SIGINT'));
process.on('exit', () => {
  if (child.exitCode === null) child.kill('SIGKILL');
});

// A harness that force-kills the wrapper leaves the server orphaned. Watch for
// the reparent and take the child down with it.
const parentPid = process.ppid;
setInterval(() => {
  if (process.ppid !== parentPid) {
    stop('SIGKILL');
    process.exit(0);
  }
}, 2_000).unref();

child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
