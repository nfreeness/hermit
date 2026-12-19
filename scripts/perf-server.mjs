import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Supervisor for the performance sandbox server.
 *
 * `perf-sandbox.mjs` is imported by the gate scripts themselves, so when a
 * gate is killed outright its `finally { stop() }` never runs. A separate
 * wrapper outlives that kill long enough to notice it was reparented and take
 * the server down with it — the same shape as `e2e-server.mjs`.
 *
 * Signal handlers are installed before the child spawns so an immediate stop
 * (for example a gate that throws right after starting the sandbox) cannot
 * kill this wrapper before it forwards SIGTERM to the server.
 */
const repoRoot = fileURLToPath(new URL('..', import.meta.url)).replace(/\/+$/, '');
// `HERMIT_SERVER_DIR` lets the relative-baseline gate boot a staged main or
// release server with the same sandbox layout and supervisor.
const serverDir = process.env.HERMIT_SERVER_DIR || path.join(repoRoot, 'server');

let child = null;
let stopping = false;

function stop(signal) {
  if (stopping) return;
  stopping = true;
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    process.exit(0);
    return;
  }
  child.kill(signal);
  // The server's own shutdown caps at 6.5s; give it that before forcing it.
  const force = setTimeout(() => {
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }, 7_000);
  force.unref();
}
process.on('SIGTERM', () => stop('SIGTERM'));
process.on('SIGINT', () => stop('SIGINT'));
process.on('SIGHUP', () => stop('SIGHUP'));
process.on('exit', () => {
  if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
});

child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
  cwd: serverDir,
  env: process.env,
  stdio: 'inherit',
});
if (process.env.HERMIT_PERF_PID_FILE) {
  try {
    writeFileSync(process.env.HERMIT_PERF_PID_FILE, `${child.pid}\n`, { mode: 0o600 });
  } catch {
    /* diagnostics only */
  }
}

// A harness that force-kills the gate leaves this wrapper reparented. Nobody
// is waiting on a graceful drain at that point, so take the server down hard.
const parentPid = process.ppid;
setInterval(() => {
  if (process.ppid !== parentPid) {
    stop('SIGKILL');
    process.exit(0);
  }
}, 2_000).unref();

child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
