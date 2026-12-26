/**
 * Isolated server sandbox for the performance gates and ledger.
 *
 * Mirrors `scripts/e2e-server.mjs`: the generated corpus lives under
 * `tmp/perf-<name>` (never the developer's `~/.claude` or `~/.hermit-ai`),
 * and the child server serves the already-built `web/dist`.
 */
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const repoRoot = fileURLToPath(new URL('..', import.meta.url)).replace(/\/+$/, '');

let configuredHarness = null;
let defaultHarness = null;

/**
 * Gates with trusted-mode rules pass base copies of the harness modules and
 * server wrapper here so candidate corpus/fixture edits are never executed.
 */
export function setPerfSandboxHarness(harness) {
  configuredHarness = harness;
}

async function getHarness() {
  if (configuredHarness) return configuredHarness;
  if (!defaultHarness) {
    const [corpus, codexCorpus] = await Promise.all([
      import('../tests/e2e/corpus.ts'),
      import('../tests/e2e/codex-corpus.ts'),
    ]);
    defaultHarness = {
      corpus,
      codexCorpus,
      serverScript: path.join(repoRoot, 'scripts', 'perf-server.mjs'),
    };
  }
  return defaultHarness;
}

/** Source revision recorded in performance evidence. */
export function gitInfo() {
  try {
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
    const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: repoRoot, encoding: 'utf8' }).trim().length > 0;
    return { commit, dirty };
  } catch {
    return { commit: null, dirty: null };
  }
}

export function argValue(name, fallback = undefined) {
  const index = process.argv.indexOf(`--${name}`);
  if (index < 0) return fallback;
  const value = process.argv[index + 1];
  return value && !value.startsWith('--') ? value : fallback;
}

export function flag(name) {
  return process.argv.includes(`--${name}`);
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

/**
 * Write the deterministic e2e corpus into `tmp/perf-<name>` and boot a server
 * on a free loopback port. The caller must call `stop()`.
 */
export async function startPerfSandbox(name, options = {}) {
  const harness = await getHarness();
  const { PROJECT_NAMES, SESSION_IDS, projectPaths, writeCorpus } = harness.corpus;
  const { codexHomeFor, writeCodexCorpus } = harness.codexCorpus;
  const sandbox = path.join(repoRoot, 'tmp', `perf-${name}`);
  const sandboxRoot = path.join(repoRoot, 'tmp') + path.sep;
  if (!sandbox.startsWith(sandboxRoot)) throw new Error(`refusing to wipe ${sandbox}`);
  if (!options.preserve) {
    rmSync(sandbox, { recursive: true, force: true });
    mkdirSync(path.join(sandbox, 'attachments'), { recursive: true, mode: 0o700 });
  }
  const home = path.join(sandbox, 'home');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(path.join(sandbox, 'attachments'), { recursive: true, mode: 0o700 });

  const claudeDir = path.join(sandbox, 'claude');
  const codexHome = codexHomeFor(sandbox);
  let token;
  if (options.preserve) {
    token = readFileSync(path.join(sandbox, 'token'), 'utf8').trim();
  } else {
    writeCorpus({ claudeConfigDir: claudeDir, repoRoot });
    writeCodexCorpus({ codexHome, repoRoot });
    options.extraCorpus?.({ sandbox, claudeDir, codexHome });

    const paths = projectPaths(repoRoot);
    const addedAt = '2026-10-01T00:00:00.000Z';
    const projects = [
      { path: paths.hermit, name: PROJECT_NAMES.hermit, addedAt },
      { path: paths.packages, name: PROJECT_NAMES.packages, addedAt },
      { path: paths.server, name: PROJECT_NAMES.server, addedAt },
    ];
    for (const project of options.extraProjects ?? []) {
      if (!project || typeof project.path !== 'string' || !project.path) continue;
      if (projects.some((item) => item.path === project.path)) continue;
      projects.push({
        path: project.path,
        name: typeof project.name === 'string' && project.name ? project.name : path.basename(project.path),
        addedAt: typeof project.addedAt === 'string' && project.addedAt ? project.addedAt : addedAt,
      });
    }
    writeFileSync(
      path.join(sandbox, 'config.json'),
      `${JSON.stringify(
        {
          projects,
          projectOrder: projects.map((project) => project.path),
        },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );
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

    token = randomBytes(24).toString('base64url');
    writeFileSync(path.join(sandbox, 'token'), `${token}\n`, { mode: 0o600 });
  }

  const configuredPort = options.port ?? Number(process.env.HERMIT_PERF_PORT || 0);
  const port = configuredPort || (await freePort());
  const env = { ...process.env };
  for (const key of [
    'CLAUDE_CONFIG_DIR',
    'CODEX_BIN',
    'CODEX_HOME',
    'HOME',
    'USERPROFILE',
    'XDG_CONFIG_HOME',
    'XDG_CACHE_HOME',
    'XDG_DATA_HOME',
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
    'HERMIT_SERVER_DIR',
    'HERMIT_PERF_PID_FILE',
    'PORT',
    'HOST',
  ]) {
    delete env[key];
  }
  const pidFile = path.join(sandbox, 'server.pid');
  Object.assign(env, {
    PORT: String(port),
    HOST: '127.0.0.1',
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    CLAUDE_CONFIG_DIR: claudeDir,
    CODEX_HOME: codexHome,
    HERMIT_OWNER: 'perf',
    HERMIT_STATE_DIR: sandbox,
    HERMIT_DATA_DIR: sandbox,
    HERMIT_CONFIG_FILE: path.join(sandbox, 'config.json'),
    HERMIT_TOKEN: token,
    HERMIT_REMOTE: '0',
    HERMIT_PERF_OBSERVE: '1',
    HERMIT_PERF_PID_FILE: pidFile,
    HERMIT_SERVER_DIR: path.resolve(repoRoot, options.serverDir ?? 'server'),
    ...options.env,
  });

  let output = '';
  // A wrapper process supervises the server so a gate killed outright cannot
  // leave it orphaned; see scripts/perf-server.mjs.
  const child = spawn(process.execPath, [harness.serverScript], {
    cwd: path.join(repoRoot, 'server'),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => {
    output += chunk.toString();
    if (output.length > 64 * 1024) output = output.slice(-32 * 1024);
  });
  child.stderr.on('data', (chunk) => {
    output += chunk.toString();
    if (output.length > 64 * 1024) output = output.slice(-32 * 1024);
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  const headers = { authorization: `Bearer ${token}` };

  async function waitReady(timeoutMs = 90_000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (child.exitCode !== null) {
        throw new Error(`perf server exited early (${child.exitCode}): ${output.slice(-2000)}`);
      }
      try {
        const response = await fetch(`${baseUrl}/api/index/status`, { headers });
        if (response.ok) {
          const status = await response.json();
          if (status.ready && !status.building && !status.textBuilding) return status;
        }
      } catch {
        /* not listening yet */
      }
      if (Date.now() > deadline) throw new Error(`perf server not ready: ${output.slice(-2000)}`);
      await sleep(50);
    }
  }

  async function stop(options = {}) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      // The wrapper forwards SIGTERM and waits up to 7s for the server's own
      // shutdown before forcing it; leave a margin so the wrapper, not this
      // kill, is what takes the server down.
      const timer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }, 9000);
      timer.unref();
      await new Promise((resolve) => child.once('exit', resolve));
    }
    if (!options.preserve) rmSync(sandbox, { recursive: true, force: true });
  }

  return {
    sandbox,
    claudeDir,
    codexHome,
    port,
    baseUrl,
    token,
    headers,
    child,
    pidFile,
    waitReady,
    stop,
    output: () => output,
  };
}
