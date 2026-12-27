import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const COMMIT_PATTERN = /^[0-9a-f]{40}$/;
const DEFAULT_COMMAND_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_OUTPUT_BYTES = 256 * 1024;

function appendOutput(state, key, chunk) {
  state[key] += chunk.toString('utf8');
  if (state[key].length > MAX_OUTPUT_BYTES) {
    state[key] = state[key].slice(-MAX_OUTPUT_BYTES);
  }
}

function killProcessTree(child, signal) {
  if (!child || child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // already gone
    }
  }
}

/** Create a fresh base checkout directory under `<repoRoot>/tmp`. */
export function createBaseCheckoutDir(repoRoot) {
  const tmpRoot = path.join(path.resolve(repoRoot), 'tmp');
  mkdirSync(tmpRoot, { recursive: true });
  return mkdtempSync(path.join(tmpRoot, 'perf-pair-base-'));
}

function assertBaseCheckoutDir(repoRoot, destDir) {
  const tmpRoot = path.join(path.resolve(repoRoot), 'tmp');
  const resolved = path.resolve(destDir);
  if (!resolved.startsWith(`${tmpRoot}${path.sep}`) || !path.basename(resolved).startsWith('perf-pair-base-')) {
    throw new Error(`refusing to use base checkout directory outside tmp/perf-pair-base-*: ${destDir}`);
  }
}

/**
 * Extract the trusted base commit into destDir using git archive.
 * No candidate working-tree files or dependencies are copied.
 */
export function extractBaseCheckout({ repoRoot, baseCommit, destDir, deadlineAt = null, timeoutMs = 120_000 }) {
  if (typeof baseCommit !== 'string' || !COMMIT_PATTERN.test(baseCommit)) {
    return Promise.resolve({ ok: false, timedOut: false, failures: ['base commit must be a full SHA-1'] });
  }
  try {
    assertBaseCheckoutDir(repoRoot, destDir);
    mkdirSync(destDir, { recursive: true });
  } catch (error) {
    return Promise.resolve({ ok: false, timedOut: false, failures: [String(error?.message ?? error)] });
  }
  const remaining = deadlineAt ? Math.min(timeoutMs, deadlineAt - Date.now()) : timeoutMs;
  if (remaining <= 0) {
    return Promise.resolve({
      ok: false,
      timedOut: true,
      failures: ['pairing deadline exceeded before base extraction'],
    });
  }
  return new Promise((resolve) => {
    const git = spawn('git', ['archive', '--format=tar', baseCommit], {
      cwd: repoRoot,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const tar = spawn('tar', ['-x', '-C', destDir], {
      cwd: repoRoot,
      env: process.env,
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    const output = { gitStderr: '', tarStderr: '' };
    git.stderr.on('data', (chunk) => appendOutput(output, 'gitStderr', chunk));
    tar.stderr.on('data', (chunk) => appendOutput(output, 'tarStderr', chunk));
    git.stdout.pipe(tar.stdin);
    let settled = false;
    let timedOut = false;
    let gitExit = null;
    let tarExit = null;
    let gitError = null;
    let tarError = null;
    let hardKill = null;
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(git, 'SIGTERM');
      killProcessTree(tar, 'SIGTERM');
      hardKill = setTimeout(() => {
        killProcessTree(git, 'SIGKILL');
        killProcessTree(tar, 'SIGKILL');
      }, 3000);
    }, remaining);
    const finish = () => {
      if (settled || gitExit === null || tarExit === null) return;
      settled = true;
      clearTimeout(timer);
      if (hardKill) clearTimeout(hardKill);
      const failures = [];
      if (gitError) failures.push(`git archive failed to start: ${gitError.message}`);
      if (tarError) failures.push(`tar failed to start: ${tarError.message}`);
      if (gitExit !== 0 && gitExit !== null) {
        failures.push(`git archive ${baseCommit} exited ${gitExit}: ${output.gitStderr.trim()}`);
      }
      if (tarExit !== 0 && tarExit !== null) {
        failures.push(`tar extract exited ${tarExit}: ${output.tarStderr.trim()}`);
      }
      if (timedOut) failures.push(`base extraction timed out after ${Math.round(remaining / 1000)}s`);
      resolve({ ok: failures.length === 0, timedOut, failures });
    };
    git.on('error', (error) => {
      gitError = error;
      gitExit = gitExit ?? -1;
      finish();
    });
    tar.on('error', (error) => {
      tarError = error;
      tarExit = tarExit ?? -1;
      finish();
    });
    git.on('close', (code) => {
      gitExit = code ?? -1;
      if (git.stdout && !git.stdout.destroyed) git.stdout.end();
      if (tar.stdin && !tar.stdin.destroyed) tar.stdin.end();
      finish();
    });
    tar.on('close', (code) => {
      tarExit = code ?? -1;
      finish();
    });
  });
}

function runProcess(command, args, { cwd, env, deadlineAt = null, timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS }) {
  const remaining = deadlineAt ? Math.min(timeoutMs, deadlineAt - Date.now()) : timeoutMs;
  if (remaining <= 0) {
    return Promise.resolve({ ok: false, timedOut: true, code: null, signal: null, stdout: '', stderr: '' });
  }
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      env,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const output = { stdout: '', stderr: '' };
    child.stdout.on('data', (chunk) => appendOutput(output, 'stdout', chunk));
    child.stderr.on('data', (chunk) => appendOutput(output, 'stderr', chunk));
    let settled = false;
    let timedOut = false;
    let hardKill = null;
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child, 'SIGTERM');
      hardKill = setTimeout(() => killProcessTree(child, 'SIGKILL'), 3000);
    }, remaining);
    const finish = (code, signal, spawnError = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (hardKill) clearTimeout(hardKill);
      if (spawnError) output.stderr += `${output.stderr ? '\n' : ''}${spawnError.message}`;
      resolve({
        ok: !spawnError && !timedOut && code === 0,
        timedOut,
        code: code ?? null,
        signal: signal ?? null,
        stdout: output.stdout,
        stderr: output.stderr,
      });
    };
    child.on('error', (error) => finish(null, null, error));
    child.on('close', (code, signal) => finish(code, signal));
  });
}

/**
 * Install only the base server workspace's dependencies from the frozen
 * lockfile in offline mode. Workspace `@hermit/*` packages are linked to the
 * base checkout's own packages by pnpm.
 */
export async function installBaseDependencies({ baseDir, deadlineAt = null, timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS }) {
  const result = await runProcess(
    'pnpm',
    ['install', '--frozen-lockfile', '--offline', '--filter', '@hermit/server...'],
    { cwd: baseDir, env: process.env, deadlineAt, timeoutMs },
  );
  if (result.ok) return { ok: true, timedOut: false, failures: [], code: result.code, stderrTail: '' };
  const timedOut = result.timedOut;
  const detail = (result.stderr || result.stdout || '').trim().slice(-2000);
  const reason = timedOut
    ? 'base pnpm install timed out'
    : `base pnpm install failed (code ${result.code ?? 'unknown'})`;
  return {
    ok: false,
    timedOut,
    failures: [`${reason}${detail ? `: ${detail}` : ''}`],
    code: result.code,
    stderrTail: detail,
  };
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function isInside(directory, target) {
  return target === directory || target.startsWith(`${directory}${path.sep}`);
}

/**
 * Verify every `@hermit/*` workspace package visible to the base server
 * resolves into the base checkout's own `packages/*`, never into the
 * candidate workspace. Third-party dependencies stay outside this check.
 */
export function verifyBaseWorkspaceResolution({ baseDir, packages = ['@hermit/protocol', '@hermit/export'] }) {
  const failures = [];
  const resolved = {};
  let baseReal;
  let packagesDir;
  try {
    baseReal = realpathSync(baseDir);
    packagesDir = realpathSync(path.join(baseReal, 'packages'));
  } catch (error) {
    return {
      ok: false,
      failures: [`base checkout packages directory is unavailable: ${String(error?.message ?? error)}`],
      packages: {},
    };
  }

  const expectedByPackage = new Map();
  for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const packageDir = path.join(packagesDir, entry.name);
    try {
      const manifest = readJson(path.join(packageDir, 'package.json'));
      if (typeof manifest.name === 'string' && manifest.name.startsWith('@hermit/')) {
        expectedByPackage.set(manifest.name, realpathSync(packageDir));
      }
    } catch {
      // packages without a readable manifest are not workspace packages of interest
    }
  }

  const serverManifest = path.join(baseReal, 'server', 'package.json');
  if (!existsSync(serverManifest)) {
    failures.push('base server package.json is missing');
  } else {
    const serverRequire = createRequire(serverManifest);
    for (const packageName of packages) {
      const expectedDir = expectedByPackage.get(packageName);
      if (!expectedDir) {
        failures.push(`base checkout packages/* does not contain ${packageName}`);
        continue;
      }
      try {
        const entryPath = realpathSync(serverRequire.resolve(packageName));
        if (!isInside(expectedDir, entryPath)) {
          failures.push(`base server resolves ${packageName} to ${entryPath}, outside base package ${expectedDir}`);
        } else {
          resolved[packageName] = entryPath;
        }
      } catch (error) {
        failures.push(`base server cannot resolve ${packageName}: ${String(error?.message ?? error)}`);
      }
    }
  }

  const scanRoots = new Set([
    baseReal,
    path.join(baseReal, 'server'),
    path.join(baseReal, 'web'),
    path.join(baseReal, 'desktop'),
  ]);
  for (const packageDir of expectedByPackage.values()) scanRoots.add(packageDir);
  for (const scanRoot of scanRoots) {
    const scopeDir = path.join(scanRoot, 'node_modules', '@hermit');
    let entries;
    try {
      entries = readdirSync(scopeDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const linkPath = path.join(scopeDir, entry.name);
      let real;
      try {
        real = realpathSync(linkPath);
      } catch (error) {
        failures.push(`${linkPath} is a broken @hermit link: ${String(error?.message ?? error)}`);
        continue;
      }
      if (!isInside(packagesDir, real)) {
        failures.push(`@hermit link ${linkPath} resolves outside base checkout packages: ${real}`);
        continue;
      }
      const packageName = `@hermit/${entry.name}`;
      const expectedDir = expectedByPackage.get(packageName);
      if (expectedDir && real !== expectedDir) {
        failures.push(`@hermit link ${linkPath} resolves ${packageName} to ${real}, expected ${expectedDir}`);
      }
    }
  }

  return { ok: failures.length === 0, failures, packages: resolved };
}

/** Remove a base checkout created by createBaseCheckoutDir. */
export function cleanupBaseCheckout(destDir) {
  if (!destDir) return true;
  try {
    rmSync(destDir, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}
