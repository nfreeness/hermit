#!/usr/bin/env node
/**
 * Main-line acceptance for the detached server lifecycle (slice E).
 *
 *   pnpm desktop:verify-lifecycle --app desktop/dist/mac-arm64/Hermit.app \
 *     --out tmp/desktop-lifecycle-acceptance.json --artifacts artifacts/desktop-lifecycle
 *
 * Every case runs in its own temporary root with isolated
 * `HERMIT_DESKTOP_HOME` / `HERMIT_DESKTOP_PORT` / `HERMIT_DESKTOP_USER_DATA`,
 * isolated `CLAUDE_CONFIG_DIR` / `CODEX_HOME`, and a copied `Hermit.app`. The
 * fake Claude CLI (`tests/fixtures/fake-claude-cli.mjs`) supplies long-running
 * turns without spending model quota. Cleanup only signals processes whose
 * command and start time it recorded itself; it never touches the real
 * `~/.hermit-ai`, `/Applications/Hermit.app`, or their processes.
 *
 * Cases:
 *   A  restart shell with a live fake run: server pid stays, runtime copy,
 *      terminal grace, caffeinate, adopted shell read/write.
 *   B  install replacement with a live fake run and no STAGE_DIR: runtime
 *      copy survives bundle swap, new UI assets load, backup cleanup, bad
 *      bundle rollback, run completes afterwards.
 *   C  fast build/install chain, dry-run, isolation guards, fresh install,
 *      and the dev-shell update mock (no network, no real app replacement).
 *   D1 explicit stop: multi-shell, single-instance, auth refusals, busy 409,
 *      confirm/503 draining, stopped without auto-restart, reopen respawns.
 *   D2 stale server.json / instance.lock / stop marker with an unrelated live
 *      process left alone.
 *   D3 foreign port refusal without killing the occupant.
 *   D4 token mismatch refusal without overwriting the token or killing server.
 *   D5 synthetic legacy-field server probe process (no server_stop/bootId/activeTerminals; not a historical build)
 *      adopted by the new shell.
 *   D6 half-dead (SIGSTOP) server recovered after the startup grace.
 *   D7 install --force kills a stopped old shell; desktop_previous_exit is a
 *      warn only and the new shell attaches the same server.
 *   D8 server crash (no marker) is recovered by the supervising shell.
 *   E  deferred runtime upgrade: pending, idle auto switch, same-version
 *      rebuild (portable node launcher).
 *   F1 upgrade failure rolls back to K1, backs off and does not retry.
 *   F2 failed rollback pauses, returns to the K1 fallback after restore.
 *   F3 prepare failure keeps the old K1 server running.
 *   G  manual switch confirm/cancel, idle direct, legacy signal, downgrade.
 *   H1-H6 old shell/newer server, shared switch, stale lock, backoff/paused,
 *      explicit stop while pending, no automatic downgrade.
 *   I  portable runtime: first node runtime preparation, node launcher
 *      command line, app replacement keeps the old node server, legacy
 *      Electron fixture still starts and attaches.
 *   J  cross-type rollback (portable shell rolls back to the Electron
 *      fixture) and GC: active/pending/fallback/running/current/node links
 *      stay protected; the old Electron runtime is removed after grace.
 *   K  service manager collaboration with a fake launchd: running install
 *      defers handover with zero owner-file side effects, shell starts via
 *      the manager, switch restarts through the manager, explicit stop stays
 *      stopped, busy uninstall is refused by default, uninstall stops first
 *      then removes the plist; dialog policy cancels busy by default.
 *
 * Options:
 *   --scenarios A,B,C,D,E,F,G,H,I,J,K | ALL   (default: A,B,C,D; ALL runs A–K)
 *   --app <Hermit.app> --out <json> --artifacts <dir> --keep --verbose
 *
 * No network, no real model turns, and no writes to ~/.hermit-ai,
 * ~/Library/LaunchAgents or /Applications. K shadows `launchctl` with a
 * per-run fake on PATH and isolates HERMIT_SERVICE_LAUNCH_AGENTS_DIR.
 */
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const policy = await import(pathToFileURL(path.join(repoRoot, 'desktop', 'scripts', 'installPolicy.mjs')).href);

function argValue(name, fallback) {
  const prefix = `--${name}=`;
  const args = process.argv.slice(2);
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg.startsWith(prefix)) return arg.slice(prefix.length);
    if (arg === `--${name}` && args[index + 1] && !args[index + 1].startsWith('--')) return args[index + 1];
  }
  return fallback;
}

const APP_ARG = path.resolve(argValue('app', path.join(repoRoot, 'desktop', 'dist', 'mac-arm64', 'Hermit.app')));
const OUT_FILE = path.resolve(argValue('out', path.join(repoRoot, 'tmp', 'desktop-lifecycle-acceptance.json')));
const ARTIFACT_DIR = path.resolve(argValue('artifacts', path.join(repoRoot, 'artifacts', 'desktop-lifecycle')));
const FIXTURE = path.join(repoRoot, 'tests', 'fixtures', 'fake-claude-cli.mjs');
const INSTALL_SCRIPT = path.join(repoRoot, 'desktop', 'scripts', 'install.mjs');
const DESKTOP_DIR = path.join(repoRoot, 'desktop');
const SCENARIO_FILTER = argValue('scenarios', 'A,B,C,D')
  .split(',')
  .map((item) => item.trim().toUpperCase())
  .filter(Boolean);
const BASE_MANIFEST_PATH = path.join(APP_ARG, 'Contents', 'Resources', 'stage', '.hermit-stage.json');
const KEEP = process.argv.includes('--keep');
const VERBOSE = process.argv.includes('--verbose');

const SESSION_A = '11111111-1111-4111-8111-111111111111';
const SESSION_B = '22222222-2222-4222-8222-222222222222';
const SESSION_D1 = '33333333-3333-4333-8333-333333333333';
const SESSION_D7 = '77777777-7777-4777-8777-777777777777';
const SESSION_E = '44444444-4444-4444-8444-444444444444';
const SESSION_F = '55555555-5555-4555-8555-555555555555';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function log(message) {
  console.log(`[lifecycle] ${message}`);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

function psRows() {
  const out = execFileSync('ps', ['-A', '-o', 'pid=,command='], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  const rows = [];
  for (const line of out.split('\n')) {
    const match = line.trim().match(/^(\d+)\s+(.*)$/);
    if (match) rows.push({ pid: Number(match[1]), command: match[2] });
  }
  return rows;
}

const LSTART_PATTERN = String.raw`\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4}`;
const PS_IDENTITY_LINE = new RegExp(`^\\s*(${LSTART_PATTERN})\\s+(.*)$`);

function psIdentity(pid) {
  try {
    const out = execFileSync('ps', ['-p', String(pid), '-o', 'lstart=,command='], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
      timeout: 2000,
    });
    for (const line of out.split('\n')) {
      const match = PS_IDENTITY_LINE.exec(line);
      if (match?.[1] && match[2] !== undefined) {
        return { lstart: match[1].replace(/\s+/g, ' '), command: match[2].trim() };
      }
    }
  } catch {
    /* gone or ps unavailable */
  }
  return null;
}

function lstartOf(pid) {
  try {
    const out = execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
      timeout: 2000,
    });
    return out.replace(/\s+/g, ' ').trim();
  } catch {
    return null;
  }
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

async function waitUntil(check, timeoutMs, label, intervalMs = 150) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await sleep(intervalMs);
  }
  throw new Error(
    `timed out waiting for ${label}${last instanceof Error ? `: ${last.message}` : last !== undefined ? `: ${JSON.stringify(last)}` : ''}`,
  );
}

async function waitDead(pid, timeoutMs) {
  return await waitUntil(() => !alive(pid), timeoutMs, `pid ${pid} to exit`, 120).then(
    () => true,
    () => false,
  );
}

function readToken(home) {
  for (const name of ['token']) {
    try {
      const value = fs.readFileSync(path.join(home, name), 'utf8').trim();
      if (value) return value;
    } catch {
      /* not created yet */
    }
  }
  return '';
}

function readJsonl(file) {
  try {
    return fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

function desktopLogFile(ctx) {
  return path.join(ctx.home, 'logs', 'desktop.log');
}

function markLogs(ctx) {
  return readJsonl(desktopLogFile(ctx)).length;
}

async function waitLogAfter(ctx, mark, predicate, timeoutMs, label) {
  return await waitUntil(
    () => {
      const matches = readJsonl(desktopLogFile(ctx)).slice(mark).filter(predicate);
      return matches.length > 0 ? matches : undefined;
    },
    timeoutMs,
    label,
    120,
  );
}

async function fetchHealth(port, token, timeoutMs = 1500) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(timeoutMs),
    });
    let body = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    return { ok: response.ok && body?.app === 'hermit', status: response.status, body, headers: response.headers };
  } catch {
    return { ok: false, status: 0, body: null, headers: null };
  }
}

async function apiRequest(port, token, pathname, options = {}) {
  const { method = 'GET', body, headers = {}, timeoutMs = 3000 } = options;
  const init = {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    signal: AbortSignal.timeout(timeoutMs),
  };
  if (body !== undefined) init.body = typeof body === 'string' ? body : JSON.stringify(body);
  try {
    const response = await fetch(`http://127.0.0.1:${port}${pathname}`, init);
    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: response.status, ok: response.ok, body: json, text, headers: response.headers };
  } catch (error) {
    return { status: 0, ok: false, body: null, text: '', headers: null, error: error.message };
  }
}

function redact(text, tokens) {
  let result = String(text ?? '');
  for (const token of tokens) {
    if (token) result = result.split(token).join('[redacted]');
  }
  return result.replace(/Bearer\s+\S+/g, 'Bearer [redacted]');
}

function assertCheck(entry, name, condition, detail) {
  if (!condition) {
    entry.checks.push({ name, ok: false, ...(detail !== undefined ? { detail } : {}) });
    throw new Error(`assertion failed: ${name}${detail !== undefined ? ` (${JSON.stringify(detail)})` : ''}`);
  }
  entry.checks.push({ name, ok: true, ...(detail !== undefined ? { detail } : {}) });
  log(`  ok ${entry.id} ${name}`);
}

function pass(entry, name, detail) {
  entry.checks.push({ name, ok: true, ...(detail !== undefined ? { detail } : {}) });
}

function caffeinateFor(serverPid) {
  return psRows()
    .filter((row) => row.command.includes('caffeinate') && row.command.includes(`-w ${serverPid}`))
    .map((row) => row.pid);
}

function commandLineIncludes(pid, needle) {
  const identity = psIdentity(pid);
  return Boolean(identity && identity.command.includes(needle));
}

async function runCommand(command, args, { env, timeoutMs = 60_000, cwd = repoRoot } = {}) {
  return await new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`${command} ${args.join(' ')} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

function plistValue(plist, key) {
  return execFileSync('plutil', ['-extract', key, 'raw', plist], { encoding: 'utf8' }).trim();
}

function verifyCodesign(appPath) {
  execFileSync('codesign', ['--verify', '--deep', '--strict', appPath], { stdio: 'pipe' });
}

function findAsarCli() {
  const pnpmDir = path.join(repoRoot, 'node_modules', '.pnpm');
  for (const entry of fs.readdirSync(pnpmDir)) {
    if (!entry.startsWith('@electron+asar@')) continue;
    const candidate = path.join(pnpmDir, entry, 'node_modules', '@electron', 'asar', 'bin', 'asar.js');
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error('找不到 @electron/asar CLI');
}

function asarHeaderHash(file) {
  const buffer = fs.readFileSync(file);
  const size = buffer.readUInt32LE(12);
  return createHash('sha256')
    .update(buffer.subarray(16, 16 + size))
    .digest('hex');
}

async function makeModifiedApp(baseApp, destination, { version, marker, stageVariant }) {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  execFileSync('ditto', [baseApp, destination], { stdio: 'ignore' });
  const entitlements = `${destination}.entitlements.plist`;
  try {
    execFileSync('codesign', ['-d', '--entitlements', `:${entitlements}`, baseApp], { stdio: 'ignore' });
  } catch {
    /* codesign -d may exit non-zero while still writing entitlements */
  }
  const plist = path.join(destination, 'Contents', 'Info.plist');
  execFileSync('plutil', ['-replace', 'CFBundleShortVersionString', '-string', version, plist]);
  execFileSync('plutil', ['-replace', 'CFBundleVersion', '-string', version, plist]);
  const indexFile = path.join(destination, 'Contents', 'Resources', 'ui', 'index.html');
  const html = fs.readFileSync(indexFile, 'utf8');
  if (!html.includes('</head>')) throw new Error('ui/index.html 缺少 </head>');
  fs.writeFileSync(
    indexFile,
    html.replace('</head>', `    <meta name="hermit-acceptance-build" content="${marker}" />\n  </head>`),
  );
  const asarFile = path.join(destination, 'Contents', 'Resources', 'app.asar');
  const extractDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-accept-asar-'));
  const asarCli = findAsarCli();
  try {
    execFileSync(process.execPath, [asarCli, 'extract', asarFile, extractDir], { cwd: extractDir, stdio: 'ignore' });
    const pkgFile = path.join(extractDir, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
    pkg.version = version;
    fs.writeFileSync(pkgFile, `${JSON.stringify(pkg, null, 2)}\n`);
    execFileSync(process.execPath, [asarCli, 'pack', extractDir, asarFile], { cwd: extractDir, stdio: 'ignore' });
  } finally {
    fs.rmSync(extractDir, { recursive: true, force: true });
  }
  const hash = asarHeaderHash(asarFile);
  execFileSync('/usr/libexec/PlistBuddy', ['-c', `Set :ElectronAsarIntegrity:Resources/app.asar:hash ${hash}`, plist]);
  if (stageVariant) {
    const stageDir = path.join(destination, 'Contents', 'Resources', 'stage');
    const manifestFile = path.join(stageDir, '.hermit-stage.json');
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    if (!manifest || manifest.format !== 1 || typeof manifest.depsKey !== 'string') {
      throw new Error('stage manifest 缺少 format/depsKey');
    }
    const portableFields =
      manifest.launcher === 'node'
        ? { launcher: 'node', nodeKey: manifest.nodeKey, nodeVersion: manifest.nodeVersion }
        : {};
    if (stageVariant.legacyElectron) {
      fs.rmSync(path.join(stageDir, 'node'), { recursive: true, force: true });
    }
    const nextManifest = {
      format: 1,
      depsKey: manifest.depsKey,
      buildKey: stageVariant.buildKey,
      builtAt: stageVariant.builtAt,
      ...(manifest.version !== undefined ? { version } : {}),
      ...(stageVariant.legacyElectron ? {} : portableFields),
    };
    fs.writeFileSync(manifestFile, `${JSON.stringify(nextManifest)}\n`);
    fs.writeFileSync(path.join(stageDir, 'acceptance-variant.txt'), `${stageVariant.contentMarker}\n`);
  } else {
    // Keep the bundled stage version consistent with the modified App version so
    // the portable runtime derives the same build identity a real rebuild would.
    const stageDir = path.join(destination, 'Contents', 'Resources', 'stage');
    const manifestFile = path.join(stageDir, '.hermit-stage.json');
    if (fs.existsSync(manifestFile)) {
      const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
      if (manifest?.format === 1 && manifest.version !== undefined && manifest.version !== version) {
        fs.writeFileSync(manifestFile, `${JSON.stringify({ ...manifest, version })}\n`);
      }
    }
  }
  const signArgs = ['--force', '--deep', '--sign', '-', '--options', 'runtime'];
  if (fs.existsSync(entitlements)) signArgs.push('--entitlements', entitlements);
  signArgs.push(destination);
  execFileSync('codesign', signArgs, { stdio: 'pipe' });
  if (fs.existsSync(entitlements)) fs.rmSync(entitlements, { force: true });
  verifyCodesign(destination);
  return { version, marker, path: destination };
}

/* ------------------------- deferred-upgrade helpers ------------------------ */

function safeVariantName(value) {
  return value.replace(/[^A-Za-z0-9._@-]+/g, '_');
}

function baseAppInstallInfo() {
  if (!fs.existsSync(BASE_MANIFEST_PATH)) {
    throw new Error(`缺少 fast App stage manifest：${BASE_MANIFEST_PATH}（先运行 pnpm desktop:dist:arm64:fast）`);
  }
  const manifest = JSON.parse(fs.readFileSync(BASE_MANIFEST_PATH, 'utf8'));
  if (
    !manifest ||
    manifest.format !== 1 ||
    typeof manifest.depsKey !== 'string' ||
    typeof manifest.buildKey !== 'string'
  ) {
    throw new Error(`fast App stage manifest 非法：${BASE_MANIFEST_PATH}`);
  }
  const plist = path.join(APP_ARG, 'Contents', 'Info.plist');
  const version = plistValue(plist, 'CFBundleShortVersionString');
  return {
    version,
    depsKey: manifest.depsKey,
    buildKey: manifest.buildKey,
    builtAt:
      typeof manifest.builtAt === 'string' && !Number.isNaN(Date.parse(manifest.builtAt)) ? manifest.builtAt : null,
    launcher: manifest.launcher ?? 'electron',
    ...(typeof manifest.nodeKey === 'string' ? { nodeKey: manifest.nodeKey } : {}),
    ...(typeof manifest.nodeVersion === 'string' ? { nodeVersion: manifest.nodeVersion } : {}),
  };
}

let variantRootDir = null;
let variantSpecs = null;
const variantBuildPromises = new Map();

function acceptanceVariants() {
  if (variantSpecs) return variantSpecs;
  const base = baseAppInstallInfo();
  const match = /^(\d+)\.(\d+)\.(\d+)(.*)$/.exec(base.version);
  if (!match) throw new Error(`无法解析 App 版本：${base.version}`);
  const nextVersion = `${match[1]}.${match[2]}.${Number(match[3]) + 1}`;
  const prevVersion =
    Number(match[3]) > 0
      ? `${match[1]}.${match[2]}.${Number(match[3]) - 1}`
      : `${match[1]}.${Math.max(0, Number(match[2]) - 1)}.0`;
  const baseline = base.builtAt ? Date.parse(base.builtAt) : Date.parse('2026-01-01T00:00:00.000Z');
  const keyFor = (label) =>
    createHash('sha256').update(`hermit-lifecycle-variant:${label}:${base.buildKey}`).digest('hex').slice(0, 18);
  const make = ({ kind, label, version, buildKey, builtAt, uiMarker, legacyElectron = false }) => {
    const buildId = `desktop@${version}`;
    return {
      kind,
      label,
      version,
      buildId,
      buildKey,
      depsKey: base.depsKey,
      builtAt,
      uiMarker,
      legacyElectron,
      launcher: legacyElectron ? 'electron' : 'node',
      ...(legacyElectron ? {} : { nodeKey: base.nodeKey, nodeVersion: base.nodeVersion }),
      appPath: kind === 'K1' ? APP_ARG : null,
      runtimeDirName: `${safeVariantName(buildId)}-${process.platform}-${process.arch}-${buildKey}`,
      contentMarker: kind === 'K1' ? null : `${kind}:${buildKey}`,
    };
  };
  variantSpecs = {
    K1: make({
      kind: 'K1',
      label: 'k1',
      version: base.version,
      buildKey: base.buildKey,
      builtAt: base.builtAt,
      uiMarker: null,
    }),
    Kold: make({
      kind: 'Kold',
      label: 'kold',
      version: prevVersion,
      buildKey: keyFor('Kold'),
      builtAt: new Date(baseline - 3600_000).toISOString(),
      uiMarker: 'accept-old-electron',
      legacyElectron: true,
    }),
    K2: make({
      kind: 'K2',
      label: 'k2',
      version: nextVersion,
      buildKey: keyFor('K2'),
      builtAt: new Date(baseline + 3600_000).toISOString(),
      uiMarker: 'accept-k2',
    }),
    K3: make({
      kind: 'K3',
      label: 'k3',
      version: nextVersion,
      buildKey: keyFor('K3'),
      builtAt: new Date(baseline + 7200_000).toISOString(),
      uiMarker: 'accept-k3',
    }),
  };
  return variantSpecs;
}

async function ensureVariantApp(kind) {
  const spec = acceptanceVariants()[kind];
  if (!spec) throw new Error(`unknown variant: ${kind}`);
  if (spec.appPath) return spec;
  let promise = variantBuildPromises.get(kind);
  if (!promise) {
    if (!variantRootDir) variantRootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-lifecycle-variants-'));
    const destination = path.join(variantRootDir, kind, 'Hermit.app');
    promise = makeModifiedApp(APP_ARG, destination, {
      version: spec.version,
      marker: spec.uiMarker,
      stageVariant: {
        buildKey: spec.buildKey,
        builtAt: spec.builtAt,
        contentMarker: spec.contentMarker,
        legacyElectron: spec.legacyElectron,
      },
    }).then(() => {
      spec.appPath = destination;
      return spec;
    });
    variantBuildPromises.set(kind, promise);
  }
  return await promise;
}

function cleanupVariantApps() {
  if (variantRootDir) {
    fs.rmSync(variantRootDir, { recursive: true, force: true });
    variantRootDir = null;
  }
  variantBuildPromises.clear();
}

function variantAppInContext(ctx, variant) {
  const destination = path.join(ctx.appsDir, variant.label, 'Hermit.app');
  if (!fs.existsSync(destination)) {
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    execFileSync('ditto', [variant.appPath, destination], { stdio: 'ignore' });
  }
  ctx.appPaths.add(destination);
  return destination;
}

function variantEnv(ctx, name, extra = {}) {
  return isolatedEnv(ctx, name, extra, {
    HERMIT_DESKTOP_APP_NAME: `HermitLife${ctx.id}${name.replace(/[^A-Za-z0-9]/g, '')}`,
  });
}

function runtimeDirOf(ctx, variant) {
  return path.join(ctx.home, 'runtime', variant.runtimeDirName);
}

function runtimeMarkerOf(ctx, variant) {
  const file = path.join(runtimeDirOf(ctx, variant), '.hermit-runtime.json');
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function runtimeEntryOf(ctx, variant) {
  return path.join(runtimeDirOf(ctx, variant), 'server', 'src', 'index.ts');
}

function readUpgradeStateJson(ctx) {
  const file = path.join(ctx.home, 'runtime', 'upgrade.json');
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function snapshotUpgradeState(ctx, entry, label) {
  const dir = path.join(ARTIFACT_DIR, 'state');
  fs.mkdirSync(dir, { recursive: true });
  const tokens = [...ctx.tokens, ctx.token, readToken(ctx.home)].filter(Boolean);
  const snapshot = {};
  const files = {
    upgrade: path.join(ctx.home, 'runtime', 'upgrade.json'),
    lock: path.join(ctx.home, 'runtime', 'upgrade.lock'),
  };
  for (const [key, file] of Object.entries(files)) {
    if (!fs.existsSync(file)) continue;
    const raw = redact(fs.readFileSync(file, 'utf8'), tokens);
    const target = path.join(dir, `${ctx.id.toLowerCase()}-${label}-${key}.json`);
    fs.writeFileSync(target, raw);
    let data = null;
    try {
      data = JSON.parse(raw);
    } catch {
      data = null;
    }
    snapshot[key] = data;
    snapshot[`${key}File`] = target;
  }
  entry.evidence.upgradeStates = entry.evidence.upgradeStates || {};
  entry.evidence.upgradeStates[label] = snapshot;
  return snapshot;
}

async function waitVariantPending(ctx, variant, timeoutMs = 30_000) {
  return await waitUntil(
    () => {
      const marker = runtimeMarkerOf(ctx, variant);
      const state = readUpgradeStateJson(ctx);
      if (!marker || marker.buildKey !== variant.buildKey) return undefined;
      if (state?.pending?.target?.buildKey !== variant.buildKey) return undefined;
      if (!fs.existsSync(runtimeEntryOf(ctx, variant))) return undefined;
      return { marker, state };
    },
    timeoutMs,
    `pending ${variant.kind}`,
    200,
  );
}

async function waitVariantActive(ctx, variant, { timeoutMs = 45_000, notPid } = {}) {
  await waitUntil(
    () => {
      const state = readUpgradeStateJson(ctx);
      return state?.active?.buildKey === variant.buildKey && state?.pending === null ? true : undefined;
    },
    timeoutMs,
    `active ${variant.kind}`,
    200,
  );
  const health = await waitHealth(ctx, timeoutMs, {
    needle: ctx.home,
    ...(notPid !== undefined ? { notPid } : {}),
    label: `${variant.kind} health`,
  });
  return health;
}

function runtimeServerRows(ctx) {
  return psRows().filter((row) => row.command.includes(`${ctx.home}/runtime/`) && row.command.includes('src/index.ts'));
}

function recordUpgradeEvidence(ctx, entry, filter) {
  const events = readJsonl(desktopLogFile(ctx)).filter(filter);
  entry.evidence.updateEvents = events.slice(-120);
}

function upgradeEventFilter(line) {
  return (
    /^server_upgrade_/.test(line.msg ?? '') ||
    [
      'server_switch_detected',
      'server_build_mismatch',
      'server_stop_requested',
      'server_stop_result',
      'server_intentional_stop_detected',
      'server_stopped',
    ].includes(line.msg ?? '')
  );
}

async function stopShellProcess(ctx, pid) {
  if (!alive(pid)) return true;
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    /* gone */
  }
  if (await waitDead(pid, 8000)) return true;
  const live = psIdentity(pid);
  const record = ctx.shellRecords.get(pid);
  const identityOk = Boolean(
    live &&
      (record?.lstart ? record.lstart === live.lstart : true) &&
      [...ctx.appPaths].some((appPath) => live.command.includes(appPath)),
  );
  if (identityOk) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* gone */
    }
  }
  return await waitDead(pid, 3000);
}

async function makeBadApp(root) {
  const badApp = path.join(root, 'bad-source', 'Hermit.app');
  const cSource = path.join(root, 'bad-main.c');
  fs.mkdirSync(path.join(badApp, 'Contents', 'MacOS'), { recursive: true });
  fs.writeFileSync(
    path.join(badApp, 'Contents', 'Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>Hermit</string>
<key>CFBundleIdentifier</key><string>dev.hermitai.bad</string>
<key>CFBundleName</key><string>Hermit</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>9.9.9</string>
</dict></plist>
`,
  );
  fs.writeFileSync(cSource, '#include <unistd.h>\nint main(void) { usleep(200000); return 0; }\n');
  execFileSync('/usr/bin/clang', ['-arch', 'arm64', '-o', path.join(badApp, 'Contents', 'MacOS', 'Hermit'), cSource], {
    stdio: 'ignore',
  });
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', badApp], { stdio: 'ignore' });
  verifyCodesign(badApp);
  return badApp;
}

function writeFakeConfig(claudeDir, config) {
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.writeFileSync(path.join(claudeDir, 'fake-claude.json'), `${JSON.stringify(config)}\n`);
}

function fakeStateDir(ctx) {
  return path.join(ctx.claudeDir, 'fake-claude');
}

function fakeEvents(ctx) {
  return readJsonl(path.join(fakeStateDir(ctx), 'events.jsonl'));
}

function fakeRunningMarkers(ctx) {
  const dir = path.join(fakeStateDir(ctx), 'running');
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .map((name) => {
      try {
        return JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function fakeTranscriptPath(ctx, cwd, sessionId) {
  const encoded = fs.realpathSync(cwd).replace(/[^A-Za-z0-9]/g, '-');
  return path.join(ctx.claudeDir, 'projects', encoded, `${sessionId}.jsonl`);
}

function fakeResultMarker(ctx, sessionId) {
  const file = path.join(fakeStateDir(ctx), `result-${sessionId}.json`);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

async function createContext(id) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `hermit-lifecycle-${id.toLowerCase()}-`));
  const home = path.join(root, 'home');
  const claudeDir = path.join(root, 'claude');
  const codexDir = path.join(root, 'codex');
  const projectDir = path.join(root, 'project');
  const appsDir = path.join(root, 'apps');
  for (const dir of [home, path.join(home, 'logs'), claudeDir, codexDir, projectDir, appsDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const appPath = path.join(appsDir, 'Hermit.app');
  execFileSync('ditto', [APP_ARG, appPath], { stdio: 'ignore' });
  const port = await freePort();
  const ctx = {
    id,
    root,
    home,
    claudeDir,
    codexDir,
    projectDir,
    appsDir,
    appPath,
    port,
    token: '',
    wsList: [],
    shellPids: new Set(),
    shellRecords: new Map(),
    appPaths: new Set([appPath]),
    serverRecords: new Map(),
    ownedPids: new Map(),
    cleanups: [],
    tokens: new Set(),
    envCache: new Map(),
  };
  return ctx;
}

function userDataDir(ctx, name) {
  const dir = path.join(ctx.root, `userdata-${name}`);
  fs.mkdirSync(dir, { recursive: true });
  // Isolated profiles opt out of login-item registration before the shell runs.
  const marker = path.join(dir, 'login-item-setup');
  if (!fs.existsSync(marker)) fs.writeFileSync(marker, '1');
  return dir;
}

function isolatedEnv(ctx, userDataName, extra = {}, overrides = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      key.startsWith('HERMIT_') ||
      key === 'PORT' ||
      key === 'HOST' ||
      key.startsWith('CLAUDE_') ||
      key === 'CODEX_HOME' ||
      key === 'CODEX_BIN' ||
      key === 'ELECTRON_RUN_AS_NODE' ||
      key === 'NODE_TEST_CONTEXT'
    ) {
      delete env[key];
    }
  }
  Object.assign(env, {
    HERMIT_DESKTOP_HOME: ctx.home,
    HERMIT_DESKTOP_PORT: String(ctx.port),
    HERMIT_DESKTOP_USER_DATA: userDataDir(ctx, userDataName),
    HERMIT_DESKTOP_APP_NAME: `HermitLife${ctx.id}`,
    HERMIT_LOG_LEVEL: 'info',
    CLAUDE_CONFIG_DIR: ctx.claudeDir,
    CODEX_HOME: ctx.codexDir,
    CLAUDE_BIN: FIXTURE,
    ...extra,
    ...overrides,
  });
  return env;
}

function rememberShell(ctx, pid, appPath = ctx.appPath) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  ctx.shellPids.add(pid);
  if (appPath) ctx.appPaths.add(appPath);
  if (!ctx.shellRecords.has(pid)) {
    const identity = psIdentity(pid);
    ctx.shellRecords.set(pid, {
      pid,
      lstart: identity?.lstart ?? null,
      command: identity?.command ?? '',
      needle: appPath,
    });
  }
}

function spawnAppShell(ctx, { env, debugPort, args = [], appPath = ctx.appPath }) {
  const exe = path.join(appPath, 'Contents', 'MacOS', 'Hermit');
  const finalArgs = [...(debugPort ? [`--remote-debugging-port=${debugPort}`] : []), ...args];
  const child = spawn(exe, finalArgs, { env, detached: true, stdio: 'ignore' });
  child.unref();
  if (!child.pid) throw new Error('无法启动 Hermit 壳');
  rememberShell(ctx, child.pid, appPath);
  if (appPath !== ctx.appPath) recordOwned(ctx, child.pid, appPath);
  return { pid: child.pid, child };
}

function recordServer(ctx, pid, needle = ctx.home) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (!ctx.serverRecords.has(pid)) {
    const identity = psIdentity(pid);
    ctx.serverRecords.set(pid, {
      pid,
      needle,
      lstart: identity?.lstart ?? null,
      command: identity?.command ?? '',
    });
  }
}

function recordOwned(ctx, pid, needle) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  const identity = psIdentity(pid);
  ctx.ownedPids.set(pid, { pid, needle, lstart: identity?.lstart ?? null, command: identity?.command ?? '' });
}

function verifyRecord(ctx, record, live) {
  if (!record || !live) return false;
  if (record.lstart) return live.lstart === record.lstart && live.command.includes(record.needle);
  return live.command.includes(record.needle);
}

async function waitHealth(ctx, timeoutMs = 60_000, extra = {}) {
  let last = null;
  const health = await waitUntil(
    async () => {
      const token = readToken(ctx.home) || ctx.token;
      if (token) {
        ctx.token = token;
        ctx.tokens.add(token);
      }
      const result = await fetchHealth(ctx.port, token, 1000);
      last = result;
      if (!result.ok) return undefined;
      if (extra.expectedPid !== undefined && result.body?.pid !== extra.expectedPid) return undefined;
      if (extra.notPid !== undefined && result.body?.pid === extra.notPid) return undefined;
      ctx.token = token;
      ctx.tokens.add(token);
      recordServer(ctx, result.body.pid, extra.needle ?? ctx.home);
      return result;
    },
    timeoutMs,
    extra.label ?? 'health',
    250,
  );
  if (!health.ok) throw new Error(`health failed: ${JSON.stringify(last)}`);
  return health;
}

async function startFakeRun(ctx, { runId, sessionId, projectDir, text = 'start a long task', config = {} }) {
  const canonical = fs.realpathSync(projectDir);
  writeFakeConfig(ctx.claudeDir, {
    mode: 'long',
    label: runId,
    sessionId,
    ...config,
  });
  const registered = await apiRequest(ctx.port, ctx.token, '/api/projects', {
    method: 'POST',
    body: { path: canonical },
  });
  if (registered.status !== 200) {
    throw new Error(`register project failed: ${registered.status} ${registered.text}`);
  }
  await waitUntil(
    async () => {
      const listed = await apiRequest(ctx.port, ctx.token, '/api/projects');
      return listed.text.includes(canonical) ? true : undefined;
    },
    15_000,
    'project listed',
    200,
  );
  // The layout cache authorizing run cwd rebuilds asynchronously after the config write.
  await sleep(600);
  const ws = await openTicketWs(ctx, '/ws');
  ws.send(
    JSON.stringify({
      type: 'run',
      runId,
      sessionId: null,
      cwd: canonical,
      text,
      permissionMode: 'default',
      backend: 'claude-code',
    }),
  );
  await waitUntil(
    async () => {
      const health = await fetchHealth(ctx.port, ctx.token);
      return health.ok && health.body.activeRuns >= 1 ? health.body : undefined;
    },
    15_000,
    'activeRuns >= 1',
  );
  await waitUntil(
    () => (fakeEvents(ctx).some((event) => event.event === 'init') ? true : undefined),
    15_000,
    'fake init',
  );
  await waitUntil(() => (fakeRunningMarkers(ctx).length > 0 ? true : undefined), 15_000, 'fake running marker');
  return { runId, sessionId, ws };
}

async function openTicketWs(ctx, pathname) {
  const ticketResponse = await apiRequest(ctx.port, ctx.token, '/api/ws-ticket', { method: 'POST', body: {} });
  if (ticketResponse.status !== 200) {
    throw new Error(`ws ticket failed: ${ticketResponse.status} ${ticketResponse.text}`);
  }
  const ticket = ticketResponse.body.ticket;
  const separator = pathname.includes('?') ? '&' : '?';
  const ws = new WebSocket(`ws://127.0.0.1:${ctx.port}${pathname}${separator}ticket=${encodeURIComponent(ticket)}`);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`ws connect timeout: ${pathname}`)), 5000);
    ws.addEventListener(
      'open',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
    ws.addEventListener(
      'error',
      () => {
        clearTimeout(timer);
        reject(new Error(`ws connect error: ${pathname}`));
      },
      { once: true },
    );
  });
  ctx.wsList.push(ws);
  return ws;
}

async function openTerminal(ctx, { view, terminalId, cwd }) {
  const ticketResponse = await apiRequest(ctx.port, ctx.token, '/api/ws-ticket', { method: 'POST', body: {} });
  if (ticketResponse.status !== 200) throw new Error(`term ticket failed: ${ticketResponse.status}`);
  const ticket = ticketResponse.body.ticket;
  const ws = new WebSocket(
    `ws://127.0.0.1:${ctx.port}/ws/term?view=${encodeURIComponent(view)}&ticket=${encodeURIComponent(ticket)}`,
  );
  const messages = [];
  ws.addEventListener('message', (event) => {
    try {
      messages.push(JSON.parse(String(event.data)));
    } catch {
      /* ignore */
    }
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('term ws connect timeout')), 5000);
    ws.addEventListener(
      'open',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
    ws.addEventListener(
      'error',
      () => {
        clearTimeout(timer);
        reject(new Error('term ws connect error'));
      },
      { once: true },
    );
  });
  ctx.wsList.push(ws);
  ws.send(JSON.stringify({ type: 'terminal_create', terminalId, cwd: fs.realpathSync(cwd), cols: 80, rows: 24 }));
  await waitUntil(
    () => (messages.find((message) => message.type === 'terminal_attached') ? true : undefined),
    10_000,
    'terminal_attached',
  );
  return { ws, messages };
}

async function completeFakeRun(ctx, sessionId, { expectedReason = 'complete', timeoutMs = 15_000 } = {}) {
  fs.writeFileSync(path.join(fakeStateDir(ctx), `finish-${sessionId}`), 'finish\n');
  const marker = await waitUntil(
    () => {
      const value = fakeResultMarker(ctx, sessionId);
      return value ? value : undefined;
    },
    timeoutMs,
    `fake result ${sessionId}`,
  );
  if (marker.reason !== expectedReason) {
    throw new Error(`fake result reason ${marker.reason} != ${expectedReason}`);
  }
  await waitUntil(
    async () => {
      const health = await fetchHealth(ctx.port, ctx.token);
      return health.ok && health.body.activeRuns === 0 ? health.body : undefined;
    },
    timeoutMs,
    'activeRuns back to 0',
  );
  return marker;
}

async function stopServerCleanly(ctx, entry) {
  const token = ctx.token || readToken(ctx.home);
  const health = await fetchHealth(ctx.port, token, 1500);
  if (!health.ok) throw new Error('server not healthy before explicit stop');
  const serverPid = health.body.pid;
  const response = await apiRequest(ctx.port, token, '/api/server/stop', {
    method: 'POST',
    body: { confirm: true },
    timeoutMs: 3000,
  });
  assertCheck(entry, `stop API accepted (pid ${serverPid})`, response.status === 200 && response.body?.ok === true, {
    status: response.status,
    body: response.body,
  });
  assertCheck(entry, `server ${serverPid} exited after stop`, await waitDead(serverPid, 15_000));
  const markerFile = path.join(ctx.home, 'server.stop.json');
  const marker = fs.existsSync(markerFile) ? JSON.parse(fs.readFileSync(markerFile, 'utf8')) : null;
  assertCheck(
    entry,
    'stop marker records api intent for the stopped pid',
    marker?.reason === 'api' && marker?.pid === serverPid,
    {
      marker,
    },
  );
}

async function waitCdpTarget(debugPort, timeoutMs = 30_000) {
  return await waitUntil(
    async () => {
      try {
        const response = await fetch(`http://127.0.0.1:${debugPort}/json/list`, {
          signal: AbortSignal.timeout(1200),
        });
        if (!response.ok) return undefined;
        const list = await response.json();
        return list.find((target) => target.type === 'page' && /^http/.test(target.url)) ?? undefined;
      } catch {
        return undefined;
      }
    },
    timeoutMs,
    `CDP page target :${debugPort}`,
    250,
  );
}

async function cdpSession(debugPort, fn) {
  const target = await waitCdpTarget(debugPort);
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('CDP connect timeout')), 5000);
    ws.addEventListener(
      'open',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
    ws.addEventListener(
      'error',
      () => {
        clearTimeout(timer);
        reject(new Error('CDP connect error'));
      },
      { once: true },
    );
  });
  let id = 0;
  const pending = new Map();
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data));
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(JSON.stringify(message.error)));
      else resolve(message.result);
    }
  });
  const call = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const messageId = ++id;
      const timer = setTimeout(() => {
        pending.delete(messageId);
        reject(new Error(`CDP ${method} timed out`));
      }, 10_000);
      pending.set(messageId, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      ws.send(JSON.stringify({ id: messageId, method, params }));
    });
  try {
    return await fn(call);
  } finally {
    ws.close();
  }
}

async function cdpEvaluate(debugPort, expression) {
  const value = await cdpSession(debugPort, async (call) => {
    const result = await call('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      throw new Error(`CDP exception: ${result.exceptionDetails.text ?? JSON.stringify(result.exceptionDetails)}`);
    }
    return result.result?.value;
  });
  return typeof value === 'string' ? JSON.parse(value) : value;
}

async function cdpScreenshot(debugPort, file) {
  const data = await cdpSession(debugPort, async (call) => await call('Page.captureScreenshot', { format: 'png' }));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.from(data.data, 'base64'));
  return file;
}

async function readUiState(debugPort) {
  return await cdpEvaluate(
    debugPort,
    `(async () => {
      const desktop = window.hermitDesktop || {};
      const token = typeof desktop.getToken === 'function' ? desktop.getToken() : '';
      let prefsStatus = 0;
      let prefsError = null;
      if (token) {
        try {
          const response = await Promise.race([
            fetch('/api/preferences', { headers: { Authorization: 'Bearer ' + token } }),
            new Promise((_, reject) => setTimeout(() => reject(new Error('preferences fetch timeout')), 3000)),
          ]);
          prefsStatus = response.status;
        } catch (error) {
          prefsError = String(error && error.message ? error.message : error);
        }
      }
      return JSON.stringify({
        href: location.href,
        title: document.title,
        appVersion: desktop.appVersion ?? null,
        serverOrigin: desktop.serverOrigin ?? null,
        hasToken: Boolean(token),
        prefsStatus,
        prefsError,
        marker: document.querySelector('meta[name="hermit-acceptance-build"]')?.content ?? null,
        scripts: [...document.scripts].map((script) => script.src).filter(Boolean),
        assets: performance.getEntriesByType('resource').map((entry) => entry.name).filter((name) => name.includes('/assets/')).slice(0, 8),
      });
    })()`,
  );
}

async function writeProjectThroughPage(debugPort, projectDir) {
  const canonical = fs.realpathSync(projectDir);
  return await cdpEvaluate(
    debugPort,
    `(async () => {
      const desktop = window.hermitDesktop || {};
      const token = desktop.getToken ? desktop.getToken() : '';
      const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
      const withTimeout = (promise) =>
        Promise.race([
          promise,
          new Promise((_, reject) => setTimeout(() => reject(new Error('fetch timeout')), 3000)),
        ]);
      try {
        const post = await withTimeout(fetch('/api/projects', {
          method: 'POST',
          headers,
          body: JSON.stringify({ path: ${JSON.stringify(canonical)} }),
        }));
        const listed = await withTimeout(fetch('/api/projects', { headers: { Authorization: 'Bearer ' + token } }));
        const text = await listed.text();
        return JSON.stringify({ postStatus: post.status, listStatus: listed.status, listed: text.includes(${JSON.stringify(canonical)}) });
      } catch (error) {
        return JSON.stringify({ postStatus: 0, listStatus: 0, listed: false, error: String(error && error.message ? error.message : error) });
      }
    })()`,
  );
}

async function cleanupContext(ctx, entry) {
  for (const ws of ctx.wsList.splice(0)) {
    try {
      ws.close();
    } catch {
      /* already closed */
    }
  }
  for (const fn of ctx.cleanups.splice(0)) {
    try {
      await fn();
    } catch {
      /* best effort */
    }
  }
  const token = readToken(ctx.home) || ctx.token;
  if (token && ctx.port) {
    const health = await fetchHealth(ctx.port, token, 1200);
    if (health.ok) {
      await apiRequest(ctx.port, token, '/api/server/stop', {
        method: 'POST',
        body: { confirm: true },
        timeoutMs: 2500,
      });
    }
  }
  for (const row of psRows()) {
    if (row.command.includes(`${ctx.home}/runtime/`) && row.command.includes('src/index.ts')) {
      recordServer(ctx, row.pid, ctx.home);
    }
  }
  if (ctx.serverRecords.size > 0) {
    await waitUntil(
      () => {
        for (const record of ctx.serverRecords.values()) {
          if (alive(record.pid)) return undefined;
        }
        return true;
      },
      9000,
      'scenario servers exit',
    ).catch(() => {});
    for (const record of ctx.serverRecords.values()) {
      if (alive(record.pid) && verifyRecord(ctx, record, psIdentity(record.pid))) {
        try {
          process.kill(record.pid, 'SIGTERM');
        } catch {
          /* gone */
        }
      }
    }
    await sleep(800);
    for (const record of ctx.serverRecords.values()) {
      if (alive(record.pid) && verifyRecord(ctx, record, psIdentity(record.pid))) {
        try {
          process.kill(record.pid, 'SIGKILL');
        } catch {
          /* gone */
        }
      }
    }
  }
  const shellPids = new Set(ctx.shellPids);
  const rootPrefixes = [ctx.root, fs.realpathSync(ctx.root)].map((root) => `${root}/`);
  const underRoot = (command) => rootPrefixes.some((prefix) => command.includes(prefix));
  const appPaths = [...ctx.appPaths];
  for (const row of psRows()) {
    if (
      appPaths.some((appPath) => policy.shellPidsForPath([row], appPath).length > 0) ||
      (policy.isAppMainCommand(row.command) && underRoot(row.command))
    ) {
      shellPids.add(row.pid);
    }
  }
  const shellOkay = (pid) => {
    const live = psIdentity(pid);
    const record = ctx.shellRecords.get(pid);
    return Boolean(
      live &&
        (appPaths.some((appPath) => live.command.includes(appPath)) ||
          (policy.isAppMainCommand(live.command) && underRoot(live.command)) ||
          (record?.lstart && record.lstart === live.lstart && live.command.includes(DESKTOP_DIR))),
    );
  };
  for (const pid of shellPids) {
    if (alive(pid) && shellOkay(pid)) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        /* gone */
      }
    }
  }
  await sleep(900);
  for (const pid of shellPids) {
    if (alive(pid) && shellOkay(pid)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* gone */
      }
    }
  }
  for (const record of ctx.ownedPids.values()) {
    if (alive(record.pid) && verifyRecord(ctx, record, psIdentity(record.pid))) {
      try {
        process.kill(record.pid, 'SIGTERM');
      } catch {
        /* gone */
      }
    }
  }
  await sleep(400);
  for (const record of ctx.ownedPids.values()) {
    if (alive(record.pid) && verifyRecord(ctx, record, psIdentity(record.pid))) {
      try {
        process.kill(record.pid, 'SIGKILL');
      } catch {
        /* gone */
      }
    }
  }
  const runningDir = path.join(fakeStateDir(ctx), 'running');
  if (fs.existsSync(runningDir)) {
    for (const name of fs.readdirSync(runningDir)) {
      try {
        const value = JSON.parse(fs.readFileSync(path.join(runningDir, name), 'utf8'));
        if (Number.isInteger(value.pid) && alive(value.pid) && commandLineIncludes(value.pid, FIXTURE)) {
          process.kill(value.pid, 'SIGKILL');
        }
      } catch {
        /* gone */
      }
    }
  }
  if (!KEEP) {
    for (const file of [
      path.join(ctx.home, 'runtime', 'upgrade.json'),
      path.join(ctx.home, 'runtime', 'upgrade.lock'),
    ]) {
      fs.rmSync(file, { force: true });
    }
  }
  if (entry) {
    entry.evidence.root = KEEP ? ctx.root : null;
  }
}

function snapshotLogs(ctx, entry) {
  fs.mkdirSync(path.join(ARTIFACT_DIR, 'logs'), { recursive: true });
  const tokens = [...ctx.tokens, ctx.token, readToken(ctx.home)].filter(Boolean);
  const files = {
    desktopLog: desktopLogFile(ctx),
    serverLog: path.join(ctx.home, 'logs', 'server.jsonl'),
    auditLog: path.join(ctx.home, 'audit.log'),
    clientLog: path.join(ctx.home, 'logs', 'client.jsonl'),
  };
  const paths = {};
  const leaks = [];
  for (const [key, source] of Object.entries(files)) {
    let text = '';
    try {
      text = fs.readFileSync(source, 'utf8');
    } catch {
      continue;
    }
    for (const token of tokens) {
      if (text.includes(token)) leaks.push(key);
    }
    const target = path.join(ARTIFACT_DIR, 'logs', `${ctx.id.toLowerCase()}-${key}.log`);
    fs.writeFileSync(target, redact(text, tokens));
    paths[key] = target;
  }
  entry.evidence.logs = paths;
  entry.evidence.noTokenInLogs = leaks.length === 0;
  if (leaks.length > 0) {
    entry.checks.push({ name: 'logs contain no owner token', ok: false, detail: leaks });
    entry.pass = false;
  }
  const desktopEvents = readJsonl(files.desktopLog).map((line) => ({
    ts: line.ts,
    msg: line.msg,
    level: line.level,
    data: line.data,
  }));
  entry.evidence.desktopEvents = desktopEvents.slice(-80);
  const serverEvents = readJsonl(files.serverLog)
    .filter((line) =>
      [
        'server_started',
        'server_stop_requested',
        'server_stop_rejected',
        'server_stopped',
        'server_stop_marker_failed',
      ].includes(line.msg),
    )
    .map((line) => ({ ts: line.ts, msg: line.msg, data: line.data }));
  entry.evidence.serverEvents = serverEvents;
}

async function runCase(id, title, fn) {
  const ctx = await createContext(id);
  const entry = {
    id,
    title,
    pass: false,
    checks: [],
    evidence: {},
    error: null,
    startedAt: new Date().toISOString(),
  };
  report.scenarios.push(entry);
  log(`START ${id} ${title}`);
  try {
    await fn(ctx, entry);
    entry.pass = entry.checks.length > 0 && entry.checks.every((check) => check.ok);
  } catch (error) {
    entry.error = error instanceof Error ? error.message : String(error);
    entry.pass = false;
    log(`FAIL ${id}: ${entry.error}`);
    if (VERBOSE && error instanceof Error && error.stack) log(error.stack);
  } finally {
    try {
      await cleanupContext(ctx, entry);
    } catch (error) {
      entry.cleanupError = error instanceof Error ? error.message : String(error);
      entry.pass = false;
    }
    snapshotLogs(ctx, entry);
    if (!KEEP) {
      fs.rmSync(ctx.root, { recursive: true, force: true });
    }
    entry.finishedAt = new Date().toISOString();
  }
  log(`${entry.pass ? 'PASS' : 'FAIL'} ${id}`);
  return entry;
}

function selected(id) {
  return SCENARIO_FILTER.some((item) => item === id || (item.length === 1 && id.startsWith(item)) || item === 'ALL');
}

/* -------------------------------- scenario A ------------------------------- */

async function runA(ctx, entry) {
  const env = isolatedEnv(ctx, 'a', { HERMIT_TERMINAL_OWNER_GRACE_MS: '3000' });
  const debug1 = await freePort();
  const shell1 = spawnAppShell(ctx, { env, debugPort: debug1 });
  entry.evidence.shell1Pid = shell1.pid;
  const health1 = await waitHealth(ctx, 60_000, { label: 'initial health' });
  const serverPid = health1.body.pid;
  const attached = await waitLogAfter(ctx, 0, (line) => line.msg === 'server_attach', 20_000, 'initial server_attach');
  const attachData = attached[0]?.data ?? {};
  assertCheck(
    entry,
    'shell spawned the isolated server',
    attachData.mode === 'spawned' && attachData.serverPid === serverPid && attachData.serverPort === ctx.port,
    attachData,
  );
  const serverIdentity = psIdentity(serverPid);
  assertCheck(
    entry,
    'server runs from <home>/runtime copy (STAGE_DIR unset)',
    Boolean(serverIdentity?.command.includes(`${ctx.home}/runtime/`)),
    serverIdentity?.command,
  );
  const runtimeDirs = fs.readdirSync(path.join(ctx.home, 'runtime')).filter((name) => name !== 'deps');
  assertCheck(
    entry,
    'runtime build directory created under home',
    runtimeDirs.some((name) => name.includes('darwin-arm64')),
    runtimeDirs,
  );
  entry.evidence.runtimeDirs = runtimeDirs;
  await waitLogAfter(ctx, 0, (line) => line.msg === 'window_loaded', 20_000, 'initial window_loaded');
  const initialDesktop = readJsonl(desktopLogFile(ctx));
  assertCheck(
    entry,
    'no UI bundle errors on startup',
    !initialDesktop.some((line) => ['ui_bundle_missing', 'ui_bundle_invalid', 'ui_load_failed'].includes(line.msg)),
  );

  const caffeinate = await waitUntil(
    () => {
      const pids = caffeinateFor(serverPid);
      return pids.length > 0 ? pids : undefined;
    },
    5000,
    'caffeinate for server',
  );
  entry.evidence.caffeinatePids = caffeinate;

  const run = await startFakeRun(ctx, {
    runId: 'a-long-run',
    sessionId: SESSION_A,
    projectDir: ctx.projectDir,
    config: { label: 'a-lifecycle' },
  });
  const terminal = await openTerminal(ctx, { view: 'accept-view-a', terminalId: 'term-a', cwd: ctx.projectDir });
  await waitUntil(
    async () => {
      const health = await fetchHealth(ctx.port, ctx.token);
      return health.ok && health.body.activeRuns === 1 && health.body.activeTerminals === 1 ? health.body : undefined;
    },
    10_000,
    'activeRuns=1 activeTerminals=1',
  );
  const transcript = fakeTranscriptPath(ctx, ctx.projectDir, SESSION_A);
  await waitUntil(() => (fs.existsSync(transcript) ? true : undefined), 10_000, 'fake transcript');
  const sessionBefore = await apiRequest(ctx.port, ctx.token, `/api/sessions/${SESSION_A}`);
  assertCheck(entry, 'session readable while the run is open', sessionBefore.status === 200, {
    status: sessionBefore.status,
  });

  const markExit = markLogs(ctx);
  process.kill(shell1.pid, 'SIGTERM');
  assertCheck(entry, 'first shell exits on SIGTERM', await waitDead(shell1.pid, 8000));
  const stoppedLog = await waitLogAfter(
    ctx,
    markExit,
    (line) => line.msg === 'desktop_stopped',
    5000,
    'desktop_stopped',
  );
  assertCheck(
    entry,
    'desktop_stopped logged for a clean shell exit',
    stoppedLog[0]?.data?.reason === 'quit' || stoppedLog[0]?.data?.reason === 'SIGTERM',
    stoppedLog[0]?.data,
  );
  const serverAfterExit = psIdentity(serverPid);
  assertCheck(
    entry,
    'server pid and identity survive shell exit',
    Boolean(
      serverAfterExit &&
        serverAfterExit.lstart === serverIdentity?.lstart &&
        serverAfterExit.command.includes(`${ctx.home}/runtime/`),
    ),
    serverAfterExit,
  );
  const healthAfterExit = await fetchHealth(ctx.port, ctx.token);
  assertCheck(
    entry,
    'activeRuns and activeTerminals continue after shell exit',
    healthAfterExit.ok &&
      healthAfterExit.body.pid === serverPid &&
      healthAfterExit.body.activeRuns === 1 &&
      healthAfterExit.body.activeTerminals === 1,
    healthAfterExit.body,
  );
  assertCheck(entry, 'fake CLI process still alive', fakeRunningMarkers(ctx).length === 1);
  assertCheck(entry, 'caffeinate -w server pid still alive', caffeinateFor(serverPid).length > 0);
  entry.evidence.fakePid = fakeRunningMarkers(ctx)[0]?.pid ?? null;

  terminal.ws.close();
  await sleep(300);
  const graceHealth = await fetchHealth(ctx.port, ctx.token);
  assertCheck(
    entry,
    'terminal stays counted during owner grace',
    graceHealth.ok && graceHealth.body.activeTerminals === 1,
    graceHealth.body,
  );
  await waitUntil(
    async () => {
      const health = await fetchHealth(ctx.port, ctx.token);
      return health.ok && health.body.activeTerminals === 0 ? health.body : undefined;
    },
    10_000,
    'terminal reclaimed after grace',
  );
  const afterGrace = await fetchHealth(ctx.port, ctx.token);
  assertCheck(
    entry,
    'activeRuns continues after terminal grace reclamation',
    afterGrace.ok && afterGrace.body.activeRuns === 1,
    afterGrace.body,
  );
  assertCheck(entry, 'fake CLI still alive after terminal reclaimed', fakeRunningMarkers(ctx).length === 1);

  const markReopen = markLogs(ctx);
  const debug2 = await freePort();
  const shell2 = spawnAppShell(ctx, { env, debugPort: debug2 });
  entry.evidence.shell2Pid = shell2.pid;
  const health2 = await waitHealth(ctx, 40_000, { expectedPid: serverPid, label: 'reopened health' });
  assertCheck(entry, 'reopened shell attaches the same server pid', health2.body.pid === serverPid);
  const reopenAttach = await waitLogAfter(
    ctx,
    markReopen,
    (line) =>
      line.msg === 'server_attach' &&
      line.data?.mode === 'adopted' &&
      line.data?.serverPid === serverPid &&
      line.data?.serverPort === ctx.port,
    20_000,
    'adopted server_attach',
  );
  assertCheck(
    entry,
    'adopted attach logged with original pid/port',
    reopenAttach[0]?.data?.mode === 'adopted',
    reopenAttach[0]?.data,
  );
  await waitLogAfter(ctx, markReopen, (line) => line.msg === 'window_loaded', 20_000, 'reopened window_loaded');
  const serverProcesses = psRows().filter(
    (row) => row.command.includes(`${ctx.home}/runtime/`) && row.command.includes('src/index.ts'),
  );
  assertCheck(entry, 'only one server process for the isolated home', serverProcesses.length === 1, serverProcesses);

  const ui = await readUiState(debug2);
  entry.evidence.ui = ui;
  assertCheck(
    entry,
    'new shell window loaded bundled UI with token',
    ui.hasToken && ui.prefsStatus === 200 && ui.scripts.length > 0,
    ui,
  );
  const secondProject = path.join(ctx.root, 'project-written-by-shell');
  fs.mkdirSync(secondProject, { recursive: true });
  const writeResult = await writeProjectThroughPage(debug2, secondProject);
  assertCheck(
    entry,
    'reopened shell performs dynamic read/write through its origin',
    writeResult.postStatus === 200 && writeResult.listStatus === 200 && writeResult.listed === true,
    writeResult,
  );
  entry.evidence.screenshot = await cdpScreenshot(debug2, path.join(ARTIFACT_DIR, 'A-adopted.png'));

  const result = await completeFakeRun(ctx, SESSION_A);
  assertCheck(entry, 'fake run completes and lands result after reopen', result.reason === 'complete', result);
  await waitUntil(
    async () => {
      const health = await fetchHealth(ctx.port, ctx.token);
      return health.ok && health.body.activeRuns === 0 ? health.body : undefined;
    },
    10_000,
    'activeRuns 0 after completion',
  );
  const sessionAfter = await apiRequest(ctx.port, ctx.token, `/api/sessions/${SESSION_A}`);
  assertCheck(entry, 'session remains readable after completion', sessionAfter.status === 200);
  const transcriptText = fs.readFileSync(transcript, 'utf8');
  assertCheck(entry, 'transcript contains fake assistant reply', transcriptText.includes('a-lifecycle reply to:'), {
    bytes: transcriptText.length,
  });
  void run;

  await stopServerCleanly(ctx, entry);
  await waitUntil(
    () => (caffeinateFor(serverPid).length === 0 ? true : undefined),
    5000,
    'caffeinate exits with server',
  );
  entry.evidence.caffeinateExited = true;
}

/* -------------------------------- scenario B ------------------------------- */

async function runB(ctx, entry) {
  const newVersion = '0.2.3';
  const marker = 'accept-0.2.3';
  const newSource = path.join(ctx.root, 'new-source', 'Hermit.app');
  const modified = await makeModifiedApp(APP_ARG, newSource, { version: newVersion, marker });
  entry.evidence.newSource = { version: modified.version, marker: modified.marker };
  const oldVersion = plistValue(path.join(ctx.appPath, 'Contents', 'Info.plist'), 'CFBundleShortVersionString');
  entry.evidence.oldVersion = oldVersion;

  const env = isolatedEnv(ctx, 'b');
  const debug1 = await freePort();
  const shell1 = spawnAppShell(ctx, { env, debugPort: debug1 });
  entry.evidence.shell1Pid = shell1.pid;
  const health1 = await waitHealth(ctx, 60_000, { label: 'B initial health' });
  const serverPid = health1.body.pid;
  const initialIdentity = psIdentity(serverPid);
  assertCheck(
    entry,
    'server runs from home runtime copy before install',
    Boolean(initialIdentity?.command.includes(`${ctx.home}/runtime/`)),
    initialIdentity?.command,
  );
  const attach1 = await waitLogAfter(
    ctx,
    0,
    (line) =>
      line.msg === 'server_attach' &&
      line.data?.mode === 'spawned' &&
      line.data?.serverPid === serverPid &&
      line.data?.appVersion === oldVersion,
    20_000,
    'B initial attach',
  );
  assertCheck(entry, 'old shell spawned server with old version', attach1.length > 0, attach1[0]?.data);
  await waitLogAfter(ctx, 0, (line) => line.msg === 'window_loaded', 20_000, 'B initial window_loaded');

  await startFakeRun(ctx, {
    runId: 'b-long-run',
    sessionId: SESSION_B,
    projectDir: ctx.projectDir,
    config: { label: 'b-lifecycle' },
  });
  assertCheck(entry, 'fake run active before install', (await fetchHealth(ctx.port, ctx.token)).body?.activeRuns === 1);
  assertCheck(entry, 'fake CLI alive before install', fakeRunningMarkers(ctx).length === 1);

  const markInstall = markLogs(ctx);
  const install = await runCommand(
    process.execPath,
    [INSTALL_SCRIPT, '--app-path', ctx.appPath, '--source', newSource],
    { env, timeoutMs: 90_000 },
  );
  entry.evidence.install = {
    code: install.code,
    stdoutTail: redact(install.stdout, [ctx.token]).split('\n').slice(-12).join('\n'),
    stderrTail: redact(install.stderr, [ctx.token]).split('\n').slice(-6).join('\n'),
  };
  assertCheck(entry, 'install exits 0 without --force', install.code === 0, {
    code: install.code,
    stderr: entry.evidence.install.stderrTail,
  });
  assertCheck(
    entry,
    'install output has no owner token and reports no server stop',
    !install.stdout.includes(ctx.token) &&
      !install.stderr.includes(ctx.token) &&
      !install.stdout.includes('停止 server'),
  );
  const healthInstall = await fetchHealth(ctx.port, ctx.token);
  const identityInstall = psIdentity(serverPid);
  assertCheck(
    entry,
    'server pid unchanged across install',
    healthInstall.ok && healthInstall.body.pid === serverPid,
    healthInstall.body,
  );
  assertCheck(
    entry,
    'server identity unchanged across install',
    identityInstall?.lstart === initialIdentity?.lstart && identityInstall?.command === initialIdentity?.command,
  );
  assertCheck(entry, 'activeRuns still 1 after install', healthInstall.body?.activeRuns === 1);
  assertCheck(entry, 'fake CLI alive after install', fakeRunningMarkers(ctx).length === 1);
  const installAttach = await waitLogAfter(
    ctx,
    markInstall,
    (line) =>
      line.msg === 'server_attach' &&
      line.data?.mode === 'adopted' &&
      line.data?.serverPid === serverPid &&
      line.data?.serverPort === ctx.port &&
      line.data?.appVersion === newVersion,
    20_000,
    'install adopted attach',
  );
  assertCheck(
    entry,
    'new shell adopted original server with new appVersion',
    installAttach.length > 0,
    installAttach[0]?.data,
  );
  await waitLogAfter(ctx, markInstall, (line) => line.msg === 'window_loaded', 20_000, 'install window_loaded');
  const newShells = policy.shellPidsForPath(psRows(), ctx.appPath);
  assertCheck(entry, 'new shell process runs from target app', newShells.length > 0, newShells);
  for (const pid of newShells) rememberShell(ctx, pid);
  assertCheck(entry, 'old shell pid is gone after install', !alive(shell1.pid));

  let backups = fs.readdirSync(ctx.appsDir).filter((name) => name.startsWith('.Hermit.app.backup-'));
  const installLauncher = healthInstall.body?.runtimeLauncher;
  if (installLauncher === 'node') {
    // Portable runtime servers run from the shared runtime, so the replaced bundle is not in use.
    assertCheck(entry, 'install removes obsolete backup when server runs from shared runtime', backups.length === 0, {
      backups,
      launcher: installLauncher,
    });
  } else {
    assertCheck(entry, 'install retained exactly one backup while legacy Electron server runs', backups.length === 1, {
      backups,
      launcher: installLauncher,
    });
    entry.evidence.backup = backups[0];
    fs.rmSync(path.join(ctx.appsDir, backups[0]), { recursive: true, force: true });
    await sleep(300);
    const healthAfterBackup = await fetchHealth(ctx.port, ctx.token);
    assertCheck(
      entry,
      'removing the retained backup leaves server and run untouched',
      healthAfterBackup.ok && healthAfterBackup.body.pid === serverPid && healthAfterBackup.body.activeRuns === 1,
      healthAfterBackup.body,
    );
    assertCheck(entry, 'fake CLI alive after backup removal', fakeRunningMarkers(ctx).length === 1);
  }

  const installShells = policy.shellPidsForPath(psRows(), ctx.appPath);
  for (const pid of installShells) {
    process.kill(pid, 'SIGTERM');
    await waitDead(pid, 5000);
  }
  const markRelaunch = markLogs(ctx);
  const debugB = await freePort();
  spawnAppShell(ctx, { env, debugPort: debugB });
  const healthRelaunch = await waitHealth(ctx, 40_000, { expectedPid: serverPid, label: 'B relaunched health' });
  assertCheck(entry, 'relaunched new app adopts the same server', healthRelaunch.body.pid === serverPid);
  const relaunchAttach = await waitLogAfter(
    ctx,
    markRelaunch,
    (line) =>
      line.msg === 'server_attach' &&
      line.data?.mode === 'adopted' &&
      line.data?.serverPid === serverPid &&
      line.data?.appVersion === newVersion,
    20_000,
    'B relaunch attach',
  );
  assertCheck(entry, 'relaunched new app logs new appVersion', relaunchAttach.length > 0, relaunchAttach[0]?.data);
  await waitLogAfter(ctx, markRelaunch, (line) => line.msg === 'window_loaded', 20_000, 'B relaunch window_loaded');
  const mismatchLog = await waitLogAfter(
    ctx,
    markRelaunch,
    (line) => line.msg === 'server_build_mismatch' && line.data?.serverBuildId === `desktop@${oldVersion}`,
    5000,
    'B older service notice log',
  );
  assertCheck(
    entry,
    'older service mismatch is logged and shown without blocking',
    mismatchLog.length > 0,
    mismatchLog[0]?.data,
  );
  const ui = await readUiState(debugB);
  entry.evidence.ui = ui;
  assertCheck(
    entry,
    'new shell loads new web resources from the replaced bundle',
    ui.appVersion === newVersion && ui.marker === marker && ui.scripts.length > 0 && ui.assets.length > 0,
    ui,
  );
  assertCheck(entry, 'new shell UI can read preferences with its token', ui.hasToken && ui.prefsStatus === 200, ui);
  const projectAfterReplace = path.join(ctx.root, 'project-after-replace');
  fs.mkdirSync(projectAfterReplace, { recursive: true });
  const writeResult = await writeProjectThroughPage(debugB, projectAfterReplace);
  assertCheck(
    entry,
    'new shell performs dynamic read/write after replacement',
    writeResult.postStatus === 200 && writeResult.listStatus === 200 && writeResult.listed === true,
    writeResult,
  );
  entry.evidence.screenshot = await cdpScreenshot(debugB, path.join(ARTIFACT_DIR, 'B-replaced-ui.png'));
  assertCheck(
    entry,
    'activeRuns still 1 after UI verification',
    (await fetchHealth(ctx.port, ctx.token)).body?.activeRuns === 1,
  );

  const badSource = await makeBadApp(ctx.root);
  const markBad = markLogs(ctx);
  const badInstall = await runCommand(
    process.execPath,
    [INSTALL_SCRIPT, '--app-path', ctx.appPath, '--source', badSource],
    { env, timeoutMs: 90_000 },
  );
  entry.evidence.badInstall = {
    code: badInstall.code,
    stdoutTail: redact(badInstall.stdout, [ctx.token]).split('\n').slice(-10).join('\n'),
    stderrTail: redact(badInstall.stderr, [ctx.token]).split('\n').slice(-10).join('\n'),
  };
  assertCheck(entry, 'bad bundle install fails with rollback exit code 1', badInstall.code === 1, {
    code: badInstall.code,
  });
  assertCheck(
    entry,
    'bad install output leaks no token',
    !badInstall.stdout.includes(ctx.token) && !badInstall.stderr.includes(ctx.token),
  );
  const restoredVersion = plistValue(path.join(ctx.appPath, 'Contents', 'Info.plist'), 'CFBundleShortVersionString');
  assertCheck(entry, 'rollback restores previous app version', restoredVersion === newVersion, { restoredVersion });
  backups = fs.readdirSync(ctx.appsDir).filter((name) => name.startsWith('.Hermit.app.backup-'));
  assertCheck(entry, 'rollback consumes the backup', backups.length === 0, backups);
  const healthAfterBad = await fetchHealth(ctx.port, ctx.token);
  assertCheck(
    entry,
    'server pid survives bad install rollback with run active',
    healthAfterBad.ok && healthAfterBad.body.pid === serverPid && healthAfterBad.body.activeRuns === 1,
    healthAfterBad.body,
  );
  assertCheck(entry, 'fake CLI alive after rollback', fakeRunningMarkers(ctx).length === 1);
  const rollbackAttach = await waitLogAfter(
    ctx,
    markBad,
    (line) =>
      line.msg === 'server_attach' &&
      line.data?.mode === 'adopted' &&
      line.data?.serverPid === serverPid &&
      line.data?.appVersion === newVersion,
    30_000,
    'rollback attach',
  );
  assertCheck(entry, 'restored app attaches the original server', rollbackAttach.length > 0, rollbackAttach[0]?.data);

  const result = await completeFakeRun(ctx, SESSION_B);
  assertCheck(entry, 'fake run completes after replacements and rollback', result.reason === 'complete', result);
  const session = await apiRequest(ctx.port, ctx.token, `/api/sessions/${SESSION_B}`);
  assertCheck(entry, 'session readable after completion', session.status === 200);
  const transcript = fs.readFileSync(fakeTranscriptPath(ctx, ctx.projectDir, SESSION_B), 'utf8');
  assertCheck(entry, 'transcript contains fake reply after replacements', transcript.includes('b-lifecycle reply to:'));

  await stopServerCleanly(ctx, entry);
}

/* -------------------------------- scenario C ------------------------------- */

async function runC(ctx, entry) {
  const env = isolatedEnv(ctx, 'c');
  const desktopPkg = JSON.parse(fs.readFileSync(path.join(DESKTOP_DIR, 'package.json'), 'utf8'));
  const builtVersion = plistValue(path.join(APP_ARG, 'Contents', 'Info.plist'), 'CFBundleShortVersionString');
  assertCheck(entry, 'fast build version matches desktop package version', builtVersion === desktopPkg.version, {
    builtVersion,
    packageVersion: desktopPkg.version,
  });
  verifyCodesign(APP_ARG);
  pass(entry, 'fast build passes codesign --verify --deep --strict');
  for (const relative of [
    'Contents/MacOS/Hermit',
    'Contents/Resources/ui/index.html',
    'Contents/Resources/stage/.hermit-stage.json',
    'Contents/Resources/stage/server/src/index.ts',
    'Contents/Resources/stage/web/dist/index.html',
  ]) {
    assertCheck(entry, `fast build contains ${relative}`, fs.existsSync(path.join(APP_ARG, relative)));
  }
  const stageManifest = JSON.parse(
    fs.readFileSync(path.join(APP_ARG, 'Contents/Resources/stage/.hermit-stage.json'), 'utf8'),
  );
  pass(entry, 'stage manifest has build key', { depsKey: stageManifest.depsKey, buildKey: stageManifest.buildKey });
  const stageNodeMarkerFile = path.join(APP_ARG, 'Contents', 'Resources', 'stage', 'node', '.hermit-node.json');
  const stageNodeBinary = path.join(APP_ARG, 'Contents', 'Resources', 'stage', 'node', 'bin', 'node');
  const stageNodeMarker = fs.existsSync(stageNodeMarkerFile)
    ? JSON.parse(fs.readFileSync(stageNodeMarkerFile, 'utf8'))
    : null;
  const expectedNodeKey = `node-${stageNodeMarker?.nodeVersion ?? ''}-${process.platform}-${process.arch}`;
  assertCheck(
    entry,
    'fast build stage carries a portable node runtime matching the manifest',
    stageManifest.launcher === 'node' &&
      typeof stageManifest.nodeKey === 'string' &&
      typeof stageManifest.nodeVersion === 'string' &&
      fs.existsSync(stageNodeBinary) &&
      fs.existsSync(path.join(APP_ARG, 'Contents', 'Resources', 'stage', 'node', 'LICENSE')) &&
      stageNodeMarker?.format === 1 &&
      stageNodeMarker.nodeKey === stageManifest.nodeKey &&
      stageNodeMarker.nodeVersion === stageManifest.nodeVersion &&
      stageNodeMarker.platform === process.platform &&
      stageNodeMarker.arch === process.arch &&
      stageManifest.nodeKey === expectedNodeKey,
    { stageManifest, stageNodeMarker, stageNodeBinaryExists: fs.existsSync(stageNodeBinary) },
  );

  const dryTarget = path.join(ctx.root, 'dry-apps', 'Hermit.app');
  const dryRun = await runCommand(
    process.execPath,
    [INSTALL_SCRIPT, '--dry-run', '--app-path', dryTarget, '--source', APP_ARG],
    { env, timeoutMs: 30_000 },
  );
  assertCheck(entry, 'install --dry-run exits 0 in isolation', dryRun.code === 0, { code: dryRun.code });
  assertCheck(
    entry,
    'dry-run reports the isolated target and never plans to stop the server',
    dryRun.stdout.includes(dryTarget) && !dryRun.stdout.includes('停止 server') && !fs.existsSync(dryTarget),
  );

  const noTarget = await runCommand(process.execPath, [INSTALL_SCRIPT, '--source', APP_ARG], {
    env,
    timeoutMs: 30_000,
  });
  assertCheck(
    entry,
    'isolated install without --app-path is refused',
    noTarget.code === 1 && /隔离环境|app-path|目标 App/.test(`${noTarget.stdout}\n${noTarget.stderr}`),
    { code: noTarget.code, stderr: noTarget.stderr.trim().slice(0, 300) },
  );

  const missingSource = await runCommand(
    process.execPath,
    [
      INSTALL_SCRIPT,
      '--app-path',
      path.join(ctx.root, 'missing-src-apps', 'Hermit.app'),
      '--source',
      path.join(ctx.root, 'no-such.app'),
    ],
    { env, timeoutMs: 30_000 },
  );
  assertCheck(
    entry,
    'missing source bundle is rejected before touching targets',
    missingSource.code === 1 && missingSource.stderr.includes('找不到构建产物'),
    { code: missingSource.code, stderr: missingSource.stderr.trim().slice(0, 200) },
  );

  const freshRoot = path.join(ctx.root, 'fresh');
  const freshHome = path.join(freshRoot, 'home');
  const freshApps = path.join(freshRoot, 'apps');
  fs.mkdirSync(freshHome, { recursive: true });
  fs.mkdirSync(freshApps, { recursive: true });
  const freshPort = await freePort();
  const freshTarget = path.join(freshApps, 'Hermit.app');
  const freshEnv = {
    ...isolatedEnv(ctx, 'c-fresh'),
    HERMIT_DESKTOP_HOME: freshHome,
    HERMIT_DESKTOP_PORT: String(freshPort),
    HERMIT_DESKTOP_USER_DATA: userDataDir({ ...ctx, root: freshRoot }, 'ud'),
    HERMIT_DESKTOP_APP_NAME: 'HermitLifeC',
  };
  const fresh = await runCommand(process.execPath, [INSTALL_SCRIPT, '--app-path', freshTarget, '--source', APP_ARG], {
    env: freshEnv,
    timeoutMs: 90_000,
  });
  entry.evidence.freshInstall = {
    code: fresh.code,
    stdoutTail: redact(fresh.stdout, [ctx.token]).split('\n').slice(-8).join('\n'),
    stderrTail: redact(fresh.stderr, [ctx.token]).split('\n').slice(-4).join('\n'),
  };
  assertCheck(entry, 'fresh isolated install exits 0', fresh.code === 0, entry.evidence.freshInstall);
  let freshToken = '';
  const freshHealth = await waitUntil(
    async () => {
      freshToken = fs.existsSync(path.join(freshHome, 'token'))
        ? fs.readFileSync(path.join(freshHome, 'token'), 'utf8').trim()
        : '';
      if (!freshToken) return undefined;
      const health = await fetchHealth(freshPort, freshToken);
      return health.ok ? health : undefined;
    },
    20_000,
    'fresh install health',
  );
  const freshServerPid = freshHealth.body.pid;
  recordServer(ctx, freshServerPid, freshHome);
  ctx.tokens.add(freshToken);
  const freshLog = readJsonl(path.join(freshHome, 'logs', 'desktop.log'));
  const freshAttach = freshLog.find(
    (line) =>
      line.msg === 'server_attach' &&
      line.data?.mode === 'spawned' &&
      line.data?.serverPid === freshServerPid &&
      line.data?.appVersion === desktopPkg.version,
  );
  assertCheck(entry, 'fresh install launches a shell that spawns its own server', Boolean(freshAttach), {
    attach: freshAttach?.data,
  });
  assertCheck(
    entry,
    'fresh install keeps no backup when there was no old app',
    fs.readdirSync(freshApps).filter((name) => name.startsWith('.Hermit.app.backup-')).length === 0,
  );
  const stopFresh = await apiRequest(freshPort, freshToken, '/api/server/stop', {
    method: 'POST',
    body: { confirm: true },
  });
  assertCheck(entry, 'fresh install server stops through owner API', stopFresh.status === 200);
  assertCheck(entry, 'fresh install server exits after stop', await waitDead(freshServerPid, 15_000));

  // Auto-update mock: dev shell only, no network, no real replacement.
  const devRoot = path.join(ctx.root, 'dev-mock');
  const devHome = path.join(devRoot, 'home');
  const devClaude = path.join(devRoot, 'claude');
  const devCodex = path.join(devRoot, 'codex');
  for (const dir of [devHome, path.join(devHome, 'logs'), devClaude, devCodex]) fs.mkdirSync(dir, { recursive: true });
  const devPort = await freePort();
  const devDebug = await freePort();
  const devEnv = {
    ...isolatedEnv(ctx, 'c-dev'),
    HERMIT_DESKTOP_HOME: devHome,
    HERMIT_DESKTOP_PORT: String(devPort),
    HERMIT_DESKTOP_USER_DATA: userDataDir({ ...ctx, root: devRoot }, 'ud'),
    HERMIT_DESKTOP_APP_NAME: 'HermitLifeCDev',
    HERMIT_DESKTOP_STAGE_DIR: path.join(DESKTOP_DIR, 'stage', 'server'),
    HERMIT_UPDATE_MOCK: 'ready',
    CLAUDE_CONFIG_DIR: devClaude,
    CODEX_HOME: devCodex,
  };
  const electronRel = fs.readFileSync(path.join(DESKTOP_DIR, 'node_modules', 'electron', 'path.txt'), 'utf8').trim();
  const electronBin = path.join(DESKTOP_DIR, 'node_modules', 'electron', 'dist', electronRel);
  assertCheck(entry, 'unpacked Electron binary available for mock update', fs.existsSync(electronBin), electronBin);
  const devShell = spawn(electronBin, [`--remote-debugging-port=${devDebug}`, DESKTOP_DIR], {
    cwd: DESKTOP_DIR,
    env: devEnv,
    detached: true,
    stdio: 'ignore',
  });
  devShell.unref();
  const devShellPid = devShell.pid;
  rememberShell(ctx, devShellPid);
  ctx.shellRecords.set(devShellPid, {
    pid: devShellPid,
    lstart: psIdentity(devShellPid)?.lstart ?? null,
    command: psIdentity(devShellPid)?.command ?? '',
    needle: DESKTOP_DIR,
  });
  let devToken = '';
  try {
    const devHealth = await waitUntil(
      async () => {
        devToken = fs.existsSync(path.join(devHome, 'token'))
          ? fs.readFileSync(path.join(devHome, 'token'), 'utf8').trim()
          : '';
        if (!devToken) return undefined;
        const health = await fetchHealth(devPort, devToken);
        return health.ok ? health : undefined;
      },
      60_000,
      'dev shell health',
    );
    const devServerPid = devHealth.body.pid;
    recordServer(ctx, devServerPid, path.join(DESKTOP_DIR, 'stage', 'server'));
    ctx.tokens.add(devToken);
    await waitUntil(
      () =>
        readJsonl(path.join(devHome, 'logs', 'desktop.log')).some(
          (line) => line.msg === 'server_attach' && line.data?.serverPid === devServerPid,
        )
          ? true
          : undefined,
      20_000,
      'dev shell attach log',
    );
    await waitUntil(
      () =>
        readJsonl(path.join(devHome, 'logs', 'desktop.log')).some((line) => line.msg === 'window_loaded')
          ? true
          : undefined,
      20_000,
      'dev shell window loaded',
    );
    const updateState = await cdpEvaluate(
      devDebug,
      `(async () => {
        const update = window.hermitDesktop.update;
        const initial = await update.getState();
        const checked = await update.check();
        const downloaded = await update.download();
        return JSON.stringify({
          appVersion: window.hermitDesktop.appVersion,
          initialPhase: initial?.phase ?? null,
          checkedPhase: checked?.phase ?? null,
          checkedVersion: checked?.version ?? null,
          downloadedPhase: downloaded?.phase ?? null,
          downloadedVersion: downloaded?.version ?? null,
        });
      })()`,
    );
    entry.evidence.updateMock = updateState;
    assertCheck(
      entry,
      'update mock check/download reaches ready without real network or replacement',
      updateState.checkedPhase === 'available' &&
        updateState.checkedVersion === '9.9.9' &&
        updateState.downloadedPhase === 'ready' &&
        updateState.downloadedVersion === '9.9.9',
      updateState,
    );
    const healthAfterMock = await fetchHealth(devPort, devToken);
    assertCheck(
      entry,
      'dev server pid stays alive after mock update flow',
      healthAfterMock.ok && healthAfterMock.body.pid === devServerPid,
      healthAfterMock.body,
    );
    const stopDev = await apiRequest(devPort, devToken, '/api/server/stop', {
      method: 'POST',
      body: { confirm: true },
    });
    assertCheck(entry, 'dev mock shell server stops through owner API', stopDev.status === 200);
    assertCheck(entry, 'dev mock server exits after stop', await waitDead(devServerPid, 15_000));
  } finally {
    if (devShellPid && alive(devShellPid)) {
      try {
        process.kill(devShellPid, 'SIGTERM');
      } catch {
        /* gone */
      }
      await sleep(1500);
      if (alive(devShellPid)) {
        try {
          process.kill(devShellPid, 'SIGKILL');
        } catch {
          /* gone */
        }
      }
    }
  }
}

/* -------------------------------- scenario D1 ------------------------------ */

async function runD1(ctx, entry) {
  const envA = isolatedEnv(ctx, 'd1-a');
  const envB = isolatedEnv(ctx, 'd1-b');
  const debugA = await freePort();
  const shellA = spawnAppShell(ctx, { env: envA, debugPort: debugA });
  entry.evidence.shellAPid = shellA.pid;
  const health = await waitHealth(ctx, 60_000, { label: 'D1 initial health' });
  const serverPid = health.body.pid;
  await waitLogAfter(
    ctx,
    0,
    (line) => line.msg === 'server_attach' && line.data?.mode === 'spawned' && line.data?.serverPid === serverPid,
    20_000,
    'D1 initial attach',
  );
  await waitLogAfter(ctx, 0, (line) => line.msg === 'window_loaded', 20_000, 'D1 window_loaded');

  const noAuth = await apiRequest(ctx.port, '', '/api/server/stop', { method: 'POST', body: {} });
  assertCheck(entry, 'stop without token is refused', noAuth.status === 401, {
    status: noAuth.status,
    body: noAuth.body,
  });
  const queryStop = await apiRequest(ctx.port, '', `/api/server/stop?token=${encodeURIComponent(ctx.token)}`, {
    method: 'POST',
    body: {},
  });
  assertCheck(
    entry,
    'stop with query token is refused as non-local-owner header',
    queryStop.status === 403 && queryStop.body?.code === 'local_owner_required',
    { status: queryStop.status, body: queryStop.body },
  );
  assertCheck(entry, 'auth refusals leave server healthy', (await fetchHealth(ctx.port, ctx.token)).ok);

  const sameUserData = await runCommand(path.join(ctx.appPath, 'Contents', 'MacOS', 'Hermit'), [], {
    env: envA,
    timeoutMs: 15_000,
  }).catch((error) => ({ code: null, error: error.message }));
  assertCheck(entry, 'single-instance second process exits with code 2', sameUserData.code === 2, {
    code: sameUserData.code,
    error: sameUserData.error,
  });
  const attachCountAfterSecond = readJsonl(desktopLogFile(ctx)).filter((line) => line.msg === 'server_attach').length;
  assertCheck(entry, 'single-instance second launch does not spawn or attach a server', attachCountAfterSecond === 1, {
    attachCountAfterSecond,
  });

  const markB = markLogs(ctx);
  const debugB = await freePort();
  const shellB = spawnAppShell(ctx, { env: envB, debugPort: debugB });
  entry.evidence.shellBPid = shellB.pid;
  const attachB = await waitLogAfter(
    ctx,
    markB,
    (line) =>
      line.msg === 'server_attach' &&
      line.data?.mode === 'adopted' &&
      line.data?.serverPid === serverPid &&
      line.data?.serverPort === ctx.port,
    20_000,
    'D1 second shell adopted attach',
  );
  assertCheck(entry, 'second shell attaches adopted to the same server', attachB.length > 0, attachB[0]?.data);
  await waitLogAfter(ctx, markB, (line) => line.msg === 'window_loaded', 20_000, 'D1 second window_loaded');

  await startFakeRun(ctx, {
    runId: 'd1-long-run',
    sessionId: SESSION_D1,
    projectDir: ctx.projectDir,
    config: { label: 'd1-lifecycle', interruptDelayMs: 4000 },
  });
  await waitUntil(
    async () => {
      const value = await fetchHealth(ctx.port, ctx.token);
      return value.ok && value.body.activeRuns === 1 ? value.body : undefined;
    },
    10_000,
    'D1 activeRuns 1',
  );
  const busy = await apiRequest(ctx.port, ctx.token, '/api/server/stop', { method: 'POST', body: {} });
  assertCheck(
    entry,
    'busy stop without confirm returns 409 server_busy with counts',
    busy.status === 409 && busy.body?.code === 'server_busy' && busy.body?.activeRuns === 1,
    { status: busy.status, body: busy.body },
  );
  assertCheck(
    entry,
    'busy stop refusal leaves run alive',
    (await fetchHealth(ctx.port, ctx.token)).body?.activeRuns === 1,
  );

  const markStop = markLogs(ctx);
  const accepted = await apiRequest(ctx.port, ctx.token, '/api/server/stop', {
    method: 'POST',
    body: { confirm: true },
  });
  assertCheck(
    entry,
    'confirmed stop accepted for busy server',
    accepted.status === 200 &&
      accepted.body?.ok === true &&
      accepted.body?.stopping === true &&
      accepted.body?.pid === serverPid,
    { status: accepted.status, body: accepted.body },
  );
  let sawDraining = null;
  let sawShutdownHeader = false;
  const drainDeadline = Date.now() + 5000;
  while (Date.now() < drainDeadline) {
    const meta = await apiRequest(ctx.port, ctx.token, '/api/meta', { timeoutMs: 800 });
    if (meta.status === 503 && meta.body?.code === 'server_draining') {
      sawDraining = { status: meta.status, code: meta.body.code };
    }
    const h = await fetchHealth(ctx.port, ctx.token, 800);
    if (h.status === 200 && h.headers?.get('x-hermit-shutting-down') === '1') sawShutdownHeader = true;
    if (sawDraining && sawShutdownHeader) break;
    await sleep(100);
  }
  assertCheck(entry, 'draining server answers 503 server_draining to /api/meta', sawDraining !== null, sawDraining);
  assertCheck(entry, 'draining health carries X-Hermit-Shutting-Down: 1', sawShutdownHeader);
  assertCheck(entry, 'server exits gracefully after confirmed stop', await waitDead(serverPid, 15_000));
  const markerFile = path.join(ctx.home, 'server.stop.json');
  const marker = fs.existsSync(markerFile) ? JSON.parse(fs.readFileSync(markerFile, 'utf8')) : null;
  assertCheck(
    entry,
    'stop marker written with api reason and server pid',
    marker?.reason === 'api' && marker?.pid === serverPid,
    {
      marker,
    },
  );
  await waitUntil(() => (fakeRunningMarkers(ctx).length === 0 ? true : undefined), 5000, 'fake CLI reaped on stop');
  assertCheck(entry, 'fake CLI reaped after stop', true);
  await waitUntil(() => (caffeinateFor(serverPid).length === 0 ? true : undefined), 5000, 'caffeinate exits');
  assertCheck(entry, 'caffeinate exits after server stops', true);

  const serverLines = readJsonl(path.join(ctx.home, 'logs', 'server.jsonl'));
  const stopRequested = serverLines.find((line) => line.msg === 'server_stop_requested' && line.data?.reason === 'api');
  assertCheck(
    entry,
    'structured server log records confirmed api stop',
    stopRequested?.data?.confirmed === true && stopRequested?.data?.activeRuns === 1,
    stopRequested?.data,
  );
  const stoppedLine = serverLines.find((line) => line.msg === 'server_stopped');
  assertCheck(entry, 'structured server log records server_stopped', Boolean(stoppedLine), stoppedLine?.data);
  const audit = fs.existsSync(path.join(ctx.home, 'audit.log'))
    ? fs.readFileSync(path.join(ctx.home, 'audit.log'), 'utf8')
    : '';
  assertCheck(
    entry,
    'audit log records local owner stop request and contains no token',
    audit.includes('server.stop_requested') && !audit.includes(ctx.token),
  );

  const stopLogs = await waitLogAfter(
    ctx,
    markStop,
    (line) => line.msg === 'server_intentional_stop_detected' && line.data?.serverPid === serverPid,
    18_000,
    'both shells detect intentional stop',
  );
  assertCheck(entry, 'shells detect intentional stop and enter stopped state', stopLogs.length >= 1, {
    lines: stopLogs.length,
  });
  await sleep(1200);
  const afterStopLines = readJsonl(desktopLogFile(ctx)).slice(markStop);
  assertCheck(
    entry,
    'no shell auto-restarts or re-attaches after intentional stop',
    afterStopLines.every((line) => line.msg !== 'server_attach') &&
      !psRows().some((row) => row.command.includes(`${ctx.home}/runtime/`) && row.command.includes('src/index.ts')),
    afterStopLines.filter((line) => line.msg === 'server_attach').map((line) => line.data),
  );
  assertCheck(entry, 'both shells are still alive in stopped state', alive(shellA.pid) && alive(shellB.pid));

  for (const pid of [shellA.pid, shellB.pid]) {
    if (alive(pid)) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        /* gone */
      }
    }
  }
  await sleep(1500);
  for (const pid of [shellA.pid, shellB.pid]) {
    if (alive(pid)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* gone */
      }
    }
  }
  await sleep(300);

  const markReopen = markLogs(ctx);
  const debugC = await freePort();
  const shellC = spawnAppShell(ctx, { env: envA, debugPort: debugC });
  entry.evidence.shellCPid = shellC.pid;
  const healthC = await waitHealth(ctx, 60_000, { notPid: serverPid, label: 'reopened health' });
  const newPid = healthC.body.pid;
  assertCheck(entry, 'reopening app after stop starts a new server pid', newPid !== serverPid, {
    oldPid: serverPid,
    newPid,
  });
  const reopenAttach = await waitLogAfter(
    ctx,
    markReopen,
    (line) => line.msg === 'server_attach' && line.data?.mode === 'spawned' && line.data?.serverPid === newPid,
    25_000,
    'reopened attach spawned',
  );
  assertCheck(
    entry,
    'reopened shell logs spawned attach for new server',
    reopenAttach.length > 0,
    reopenAttach[0]?.data,
  );
  await waitLogAfter(ctx, markReopen, (line) => line.msg === 'window_loaded', 20_000, 'reopened window_loaded');
  assertCheck(entry, 'stale stop marker removed on next clean boot', !fs.existsSync(markerFile));
  await stopServerCleanly(ctx, entry);
}

/* -------------------------------- scenario D2 ------------------------------ */

async function runD2(ctx, entry) {
  const env = isolatedEnv(ctx, 'd2');
  const sleeper = spawn('/bin/sleep', ['60'], { stdio: 'ignore' });
  const sleepPid = sleeper.pid;
  if (!sleepPid) throw new Error('failed to spawn sleep');
  recordOwned(ctx, sleepPid, 'sleep 60');
  const sleepLstart = lstartOf(sleepPid);
  const token = 'stale-probe-token-0123456789abcdef';
  ctx.tokens.add(token);
  fs.writeFileSync(path.join(ctx.home, 'token'), `${token}\n`);
  fs.writeFileSync(
    path.join(ctx.home, 'server.json'),
    JSON.stringify({
      app: 'hermit',
      pid: sleepPid,
      port: ctx.port,
      host: '127.0.0.1',
      version: '0.0.1-stale',
      buildId: 'legacy@stale',
      startedAt: '2020-01-01T00:00:00.000Z',
      processStart: sleepLstart,
      owner: 'desktop',
      logFile: '',
    }),
  );
  fs.writeFileSync(
    path.join(ctx.home, 'instance.lock'),
    JSON.stringify({
      pid: 2147483646,
      bootId: 'stale-boot',
      startedAt: '2020-01-01T00:00:00.000Z',
    }),
  );
  fs.writeFileSync(
    path.join(ctx.home, 'server.stop.json'),
    JSON.stringify({
      version: 1,
      pid: sleepPid,
      processStart: 'Wed Dec 31 16:00:00 1969',
      requestedAt: new Date().toISOString(),
      reason: 'api',
    }),
  );
  const debug = await freePort();
  spawnAppShell(ctx, { env, debugPort: debug });
  const health = await waitHealth(ctx, 60_000, { notPid: sleepPid, label: 'D2 health' });
  const serverPid = health.body.pid;
  assertCheck(entry, 'stale claims do not prevent a fresh server spawn', serverPid !== sleepPid, {
    sleepPid,
    serverPid,
  });
  assertCheck(
    entry,
    'unrelated live process is not killed',
    alive(sleepPid) && commandLineIncludes(sleepPid, 'sleep 60'),
  );
  const logs = readJsonl(desktopLogFile(ctx));
  const staleClaims = logs.filter((line) => line.msg === 'server_stale_claim' && line.data?.result === 'cleared');
  assertCheck(
    entry,
    'stale server.json and instance.lock are cleared with logs',
    staleClaims.some((line) => line.data?.kind === 'server_json' && line.data?.pid === sleepPid) &&
      staleClaims.some((line) => line.data?.kind === 'lock'),
    staleClaims.map((line) => line.data),
  );
  assertCheck(entry, 'stale stop marker is removed', !fs.existsSync(path.join(ctx.home, 'server.stop.json')));
  const serverJson = JSON.parse(fs.readFileSync(path.join(ctx.home, 'server.json'), 'utf8'));
  assertCheck(entry, 'new server owns server.json after cleanup', serverJson.pid === serverPid, serverJson);
  await waitLogAfter(
    ctx,
    0,
    (line) => line.msg === 'server_attach' && line.data?.mode === 'spawned' && line.data?.serverPid === serverPid,
    20_000,
    'D2 attach',
  );
  await waitLogAfter(ctx, 0, (line) => line.msg === 'window_loaded', 20_000, 'D2 window_loaded');
  await stopServerCleanly(ctx, entry);
}

/* -------------------------------- scenario D3 ------------------------------ */

async function runD3(ctx, entry) {
  const env = isolatedEnv(ctx, 'd3');
  const foreign = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ hello: 'foreign' }));
  });
  await new Promise((resolve, reject) => {
    foreign.once('error', reject);
    foreign.listen(ctx.port, '127.0.0.1', resolve);
  });
  ctx.cleanups.push(
    () =>
      new Promise((resolve) => {
        foreign.closeAllConnections?.();
        foreign.close(() => resolve());
      }),
  );
  const debug = await freePort();
  spawnAppShell(ctx, { env, debugPort: debug });
  const failed = await waitLogAfter(
    ctx,
    0,
    (line) =>
      line.msg === 'server_attach_failed' && line.data?.reason === 'port_foreign' && line.data?.serverPort === ctx.port,
    25_000,
    'D3 port_foreign attach failure',
  );
  assertCheck(entry, 'foreign port is reported as port_foreign', failed.length > 0, failed[0]?.data);
  assertCheck(entry, 'foreign listener stays alive', foreign.listening);
  const probe = await fetch(`http://127.0.0.1:${ctx.port}/api/health`, { signal: AbortSignal.timeout(1500) });
  const probeBody = await probe.json();
  assertCheck(
    entry,
    'foreign listener still answers after shell refusal',
    probe.status === 200 && probeBody.hello === 'foreign',
  );
  assertCheck(
    entry,
    'no server spawned on the foreign port',
    !fs.existsSync(path.join(ctx.home, 'server.json')) &&
      !psRows().some((row) => row.command.includes(`${ctx.home}/runtime/`) && row.command.includes('src/index.ts')),
  );
}

/* -------------------------------- scenario D4 ------------------------------ */

async function runD4(ctx, entry) {
  const envA = isolatedEnv(ctx, 'd4-a');
  const envB = isolatedEnv(ctx, 'd4-b');
  const debugA = await freePort();
  spawnAppShell(ctx, { env: envA, debugPort: debugA });
  const health = await waitHealth(ctx, 60_000, { label: 'D4 health' });
  const serverPid = health.body.pid;
  const identity = psIdentity(serverPid);
  const goodToken = ctx.token;
  await waitLogAfter(
    ctx,
    0,
    (line) => line.msg === 'server_attach' && line.data?.mode === 'spawned' && line.data?.serverPid === serverPid,
    20_000,
    'D4 attach',
  );
  ctx.tokens.add(goodToken);
  const wrongToken = 'wrong-token-0123456789abcdef0123';
  ctx.tokens.add(wrongToken);
  fs.writeFileSync(path.join(ctx.home, 'token'), `${wrongToken}\n`);
  const mark = markLogs(ctx);
  const debugB = await freePort();
  spawnAppShell(ctx, { env: envB, debugPort: debugB });
  const failed = await waitLogAfter(
    ctx,
    mark,
    (line) =>
      line.msg === 'server_attach_failed' &&
      line.data?.reason === 'token_mismatch' &&
      line.data?.serverPort === ctx.port,
    25_000,
    'D4 token_mismatch',
  );
  assertCheck(entry, 'token mismatch is reported without adopting or killing', failed.length > 0, failed[0]?.data);
  const liveIdentity = psIdentity(serverPid);
  assertCheck(
    entry,
    'original server stays alive with identical identity',
    liveIdentity?.lstart === identity?.lstart && liveIdentity?.command === identity?.command,
  );
  const healthWithGood = await fetchHealth(ctx.port, goodToken);
  assertCheck(
    entry,
    'owner token still works against the original server',
    healthWithGood.ok && healthWithGood.body.pid === serverPid,
  );
  assertCheck(
    entry,
    'shell does not overwrite the token file on mismatch',
    fs.readFileSync(path.join(ctx.home, 'token'), 'utf8').trim() === wrongToken,
  );
  fs.writeFileSync(path.join(ctx.home, 'token'), `${goodToken}\n`);
  ctx.token = goodToken;
  await stopServerCleanly(ctx, entry);
}

/* -------------------------------- scenario D5 ------------------------------ */

async function runD5(ctx, entry) {
  const env = isolatedEnv(ctx, 'd5');
  const oldToken = 'old-server-token-0123456789abcd';
  ctx.tokens.add(oldToken);
  fs.writeFileSync(path.join(ctx.home, 'token'), `${oldToken}\n`);
  const oldEntry = path.join(ctx.root, 'old-server', 'src', 'index.ts');
  fs.mkdirSync(path.dirname(oldEntry), { recursive: true });
  fs.writeFileSync(
    oldEntry,
    `import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
const port = Number(process.env.PORT);
const stateDir = process.env.OLD_STATE_DIR;
const token = process.env.OLD_TOKEN;
const startedAt = new Date().toISOString();
const lstart = execFileSync('ps', ['-p', String(process.pid), '-o', 'lstart='], {
  encoding: 'utf8',
  env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
}).replace(/\\s+/g, ' ').trim();
writeFileSync(stateDir + '/server.json', JSON.stringify({
  app: 'hermit', pid: process.pid, port, host: '127.0.0.1', version: '0.1.0-old', buildId: 'legacy@0.1.0',
  startedAt, processStart: lstart, owner: 'desktop', logFile: '',
}));
const server = createServer((req, res) => {
  const authorized = req.headers.authorization === 'Bearer ' + token;
  const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  if (!authorized) return send(401, { error: 'unauthorized' });
  if (req.url === '/api/health') {
    return send(200, { ok: true, app: 'hermit', version: '0.1.0-old', buildId: 'legacy@0.1.0', pid: process.pid, port, host: '127.0.0.1', startedAt, activeRuns: 0, activeTasks: 0 });
  }
  if (req.url === '/api/meta') {
    return send(200, { app: 'hermit', version: '0.1.0-old', buildId: 'legacy@0.1.0', capabilities: ['sessions', 'terminal'] });
  }
  if (req.method === 'POST' && req.url === '/api/server/stop') return send(404, { error: 'not found', code: 'not_found' });
  send(404, { error: 'not found', code: 'not_found' });
});
server.listen(port, '127.0.0.1');
process.on('SIGTERM', () => { server.close(); process.exit(0); });
process.on('SIGINT', () => { server.close(); process.exit(0); });
`,
  );
  const oldProc = spawn(process.execPath, ['--import', 'tsx', oldEntry], {
    cwd: path.join(repoRoot, 'server'),
    env: {
      ...process.env,
      PORT: String(ctx.port),
      OLD_STATE_DIR: ctx.home,
      OLD_TOKEN: oldToken,
    },
    stdio: 'ignore',
  });
  const oldPid = oldProc.pid;
  if (!oldPid) throw new Error('failed to spawn old server probe');
  recordOwned(ctx, oldPid, oldEntry);
  await waitUntil(
    async () => {
      const health = await fetchHealth(ctx.port, oldToken, 1000);
      return health.ok && health.body?.pid === oldPid ? health : undefined;
    },
    15_000,
    'old probe health',
  );
  const oldHealth = await fetchHealth(ctx.port, oldToken);
  assertCheck(
    entry,
    'old probe lacks bootId and activeTerminals and serves no server_stop capability',
    oldHealth.ok &&
      oldHealth.body.bootId === undefined &&
      oldHealth.body.activeTerminals === undefined &&
      !(await apiRequest(ctx.port, oldToken, '/api/meta')).text.includes('server_stop'),
    { health: oldHealth.body },
  );
  assertCheck(
    entry,
    'old probe is a real process with a Hermit server command line',
    commandLineIncludes(oldPid, 'src/index.ts') && commandLineIncludes(oldPid, 'tsx'),
    psIdentity(oldPid)?.command,
  );
  const debug = await freePort();
  spawnAppShell(ctx, { env, debugPort: debug });
  const attach = await waitLogAfter(
    ctx,
    0,
    (line) =>
      line.msg === 'server_attach' &&
      line.data?.mode === 'adopted' &&
      line.data?.serverPid === oldPid &&
      line.data?.serverPort === ctx.port,
    25_000,
    'D5 old server adopted attach',
  );
  assertCheck(entry, 'new shell adopts the old server process', attach.length > 0, attach[0]?.data);
  await waitLogAfter(ctx, 0, (line) => line.msg === 'window_loaded', 20_000, 'D5 window_loaded');
  assertCheck(entry, 'old server stays alive after adoption', commandLineIncludes(oldPid, oldEntry));
  const stopUnsupported = await apiRequest(ctx.port, oldToken, '/api/server/stop', { method: 'POST', body: {} });
  assertCheck(
    entry,
    'old server has no explicit stop API (signal fallback path is the compatibility route)',
    stopUnsupported.status === 404,
    { status: stopUnsupported.status, body: stopUnsupported.body },
  );
  entry.evidence.oldServerPid = oldPid;
  // Direct cleanup: stop the probe ourselves, then let the shell be killed by cleanupContext.
  process.kill(oldPid, 'SIGTERM');
  assertCheck(entry, 'old probe exits on SIGTERM', await waitDead(oldPid, 8000));
}

/* -------------------------------- scenario D6 ------------------------------ */

async function runD6(ctx, entry) {
  const env = isolatedEnv(ctx, 'd6');
  const debugA = await freePort();
  const shellA = spawnAppShell(ctx, { env, debugPort: debugA });
  const health = await waitHealth(ctx, 60_000, { label: 'D6 initial health' });
  const oldPid = health.body.pid;
  await waitLogAfter(
    ctx,
    0,
    (line) => line.msg === 'server_attach' && line.data?.mode === 'spawned' && line.data?.serverPid === oldPid,
    20_000,
    'D6 initial attach',
  );
  process.kill(shellA.pid, 'SIGTERM');
  assertCheck(entry, 'detached shell exits leaving server alive', (await waitDead(shellA.pid, 8000)) && alive(oldPid));
  const oldIdentity = psIdentity(oldPid);
  assertCheck(
    entry,
    'server identity verified before SIGSTOP',
    Boolean(oldIdentity?.command.includes(`${ctx.home}/runtime/`)),
  );
  process.kill(oldPid, 'SIGSTOP');
  entry.evidence.oldServerPid = oldPid;

  const mark = markLogs(ctx);
  const debugB = await freePort();
  spawnAppShell(ctx, { env, debugPort: debugB });
  const waiting = await waitLogAfter(
    ctx,
    mark,
    (line) => line.msg === 'server_attach_waiting' && line.data?.reason === 'boot' && line.data?.serverPid === oldPid,
    15_000,
    'D6 boot wait log',
  );
  assertCheck(
    entry,
    'shell waits during startup grace instead of killing immediately',
    waiting.length > 0,
    waiting[0]?.data,
  );
  const termLog = await waitLogAfter(
    ctx,
    mark,
    (line) => line.msg === 'server_recovery_stop' && line.data?.phase === 'term' && line.data?.serverPid === oldPid,
    50_000,
    'D6 recovery term',
  );
  assertCheck(entry, 'past grace the shell attempts identity-checked SIGTERM', termLog.length > 0, termLog[0]?.data);
  const recovered = await waitLogAfter(
    ctx,
    mark,
    (line) =>
      line.msg === 'server_unresponsive_recovered' &&
      line.data?.serverPid === oldPid &&
      line.data?.signal === 'SIGKILL' &&
      line.data?.result === 'stopped',
    20_000,
    'D6 recovery kill',
  );
  assertCheck(
    entry,
    'unresponsive server is killed with SIGKILL after SIGTERM wait',
    recovered.length > 0,
    recovered[0]?.data,
  );
  const newAttach = await waitLogAfter(
    ctx,
    mark,
    (line) =>
      line.msg === 'server_attach' &&
      line.data?.mode === 'spawned' &&
      line.data?.serverPid !== oldPid &&
      line.data?.serverPort === ctx.port,
    30_000,
    'D6 new server attach',
  );
  assertCheck(entry, 'shell spawns a replacement server after recovery', newAttach.length > 0, newAttach[0]?.data);
  const newPid = newAttach[0].data.serverPid;
  entry.evidence.newServerPid = newPid;
  const newHealth = await waitUntil(
    async () => {
      const value = await fetchHealth(ctx.port, ctx.token, 1500);
      return value.ok && value.body.pid === newPid ? value : undefined;
    },
    20_000,
    'D6 replacement health',
  );
  recordServer(ctx, newPid, ctx.home);
  assertCheck(entry, 'replacement server is healthy on a new pid', newHealth.body.pid === newPid && !alive(oldPid), {
    oldPid,
    newPid,
  });
  await waitLogAfter(ctx, mark, (line) => line.msg === 'window_loaded', 20_000, 'D6 window_loaded');
  await stopServerCleanly(ctx, entry);
}

/* -------------------------------- scenario D7 ------------------------------ */

async function runD7(ctx, entry) {
  const newVersion = '0.2.3';
  const marker = 'accept-force-0.2.3';
  const newSource = path.join(ctx.root, 'new-source', 'Hermit.app');
  await makeModifiedApp(APP_ARG, newSource, { version: newVersion, marker });
  const env = isolatedEnv(ctx, 'd7');
  const debug = await freePort();
  const shell = spawnAppShell(ctx, { env, debugPort: debug });
  const health = await waitHealth(ctx, 60_000, { label: 'D7 health' });
  const serverPid = health.body.pid;
  const identity = psIdentity(serverPid);
  await waitLogAfter(
    ctx,
    0,
    (line) => line.msg === 'server_attach' && line.data?.mode === 'spawned' && line.data?.serverPid === serverPid,
    20_000,
    'D7 initial attach',
  );
  await startFakeRun(ctx, {
    runId: 'd7-long-run',
    sessionId: SESSION_D7,
    projectDir: ctx.projectDir,
    config: { label: 'd7-lifecycle' },
  });
  process.kill(shell.pid, 'SIGSTOP');
  await sleep(300);
  const mark = markLogs(ctx);
  const install = await runCommand(
    process.execPath,
    [INSTALL_SCRIPT, '--app-path', ctx.appPath, '--source', newSource, '--force'],
    { env, timeoutMs: 90_000 },
  );
  entry.evidence.forceInstall = {
    code: install.code,
    stdoutTail: redact(install.stdout, [ctx.token]).split('\n').slice(-10).join('\n'),
    stderrTail: redact(install.stderr, [ctx.token]).split('\n').slice(-5).join('\n'),
  };
  assertCheck(
    entry,
    'install --force exits 0 against a SIGSTOPped old shell',
    install.code === 0,
    entry.evidence.forceInstall,
  );
  assertCheck(
    entry,
    'force install output leaks no token',
    !install.stdout.includes(ctx.token) && !install.stderr.includes(ctx.token),
  );
  assertCheck(
    entry,
    'force install reports skipped graceful wait',
    install.stdout.includes('--force') || install.stderr.includes('--force'),
  );
  assertCheck(entry, 'old stopped shell is killed and gone', await waitDead(shell.pid, 2000));
  const healthAfter = await fetchHealth(ctx.port, ctx.token);
  const identityAfter = psIdentity(serverPid);
  assertCheck(
    entry,
    'server pid unchanged after force install',
    healthAfter.ok && healthAfter.body.pid === serverPid,
    healthAfter.body,
  );
  assertCheck(
    entry,
    'server command identity unchanged after force install',
    identityAfter?.lstart === identity?.lstart && identityAfter?.command === identity?.command,
  );
  assertCheck(entry, 'fake run still active after force install', healthAfter.body?.activeRuns === 1);
  assertCheck(entry, 'fake CLI still alive after force install', fakeRunningMarkers(ctx).length === 1);
  const attach = await waitLogAfter(
    ctx,
    mark,
    (line) =>
      line.msg === 'server_attach' &&
      line.data?.mode === 'adopted' &&
      line.data?.serverPid === serverPid &&
      line.data?.appVersion === newVersion,
    20_000,
    'D7 force install attach',
  );
  assertCheck(entry, 'new shell attaches original server after force install', attach.length > 0, attach[0]?.data);
  const previousExit = await waitLogAfter(
    ctx,
    mark,
    (line) => line.msg === 'desktop_previous_exit',
    10_000,
    'D7 desktop_previous_exit',
  );
  assertCheck(
    entry,
    'forced old shell leaves desktop_previous_exit as a warn, not a startup block',
    previousExit[0]?.level === 'warn' && previousExit[0]?.data?.previous?.pid === shell.pid,
    previousExit[0],
  );
  await waitLogAfter(ctx, mark, (line) => line.msg === 'window_loaded', 20_000, 'D7 window_loaded');
  const newShells = policy.shellPidsForPath(psRows(), ctx.appPath);
  assertCheck(
    entry,
    'new shell is running from the replaced app',
    newShells.some((pid) => alive(pid)),
    newShells,
  );
  for (const pid of newShells) rememberShell(ctx, pid);
  const result = await completeFakeRun(ctx, SESSION_D7);
  assertCheck(entry, 'fake run completes after force install', result.reason === 'complete', result);
  await stopServerCleanly(ctx, entry);
}

/* -------------------------------- scenario D8 ------------------------------ */

async function runD8(ctx, entry) {
  const env = isolatedEnv(ctx, 'd8');
  const debug = await freePort();
  spawnAppShell(ctx, { env, debugPort: debug });
  const health = await waitHealth(ctx, 60_000, { label: 'D8 health' });
  const oldPid = health.body.pid;
  await waitLogAfter(
    ctx,
    0,
    (line) => line.msg === 'server_attach' && line.data?.mode === 'spawned' && line.data?.serverPid === oldPid,
    20_000,
    'D8 initial attach',
  );
  assertCheck(
    entry,
    'server identity verified before crash',
    Boolean(psIdentity(oldPid)?.command.includes(`${ctx.home}/runtime/`)),
  );
  const mark = markLogs(ctx);
  process.kill(oldPid, 'SIGKILL');
  const lost = await waitLogAfter(
    ctx,
    mark,
    (line) => line.msg === 'server_lost' && line.data?.serverPid === oldPid,
    15_000,
    'D8 server_lost',
  );
  assertCheck(entry, 'shell logs unexpected server loss', lost.length > 0, lost[0]?.data);
  assertCheck(entry, 'crash leaves no stop marker', !fs.existsSync(path.join(ctx.home, 'server.stop.json')));
  const attach = await waitLogAfter(
    ctx,
    mark,
    (line) =>
      line.msg === 'server_attach' &&
      line.data?.mode === 'spawned' &&
      line.data?.serverPid !== oldPid &&
      line.data?.serverPort === ctx.port,
    30_000,
    'D8 restart attach',
  );
  assertCheck(entry, 'supervising shell restarts a new server after crash', attach.length > 0, attach[0]?.data);
  const newPid = attach[0].data.serverPid;
  const newHealth = await waitUntil(
    async () => {
      const value = await fetchHealth(ctx.port, ctx.token, 1500);
      return value.ok && value.body.pid === newPid ? value : undefined;
    },
    20_000,
    'D8 replacement health',
  );
  recordServer(ctx, newPid, ctx.home);
  assertCheck(entry, 'replacement server healthy with new pid', newHealth.body.pid === newPid && !alive(oldPid), {
    oldPid,
    newPid,
  });
  await stopServerCleanly(ctx, entry);
}

/* -------------------------------- scenario E ------------------------------- */

async function runE(ctx, entry) {
  const k1 = acceptanceVariants().K1;
  const k2 = await ensureVariantApp('K2');
  const k3 = await ensureVariantApp('K3');
  const k2Path = variantAppInContext(ctx, k2);
  const k3Path = variantAppInContext(ctx, k3);
  const debug1 = await freePort();
  const shell1 = spawnAppShell(ctx, { env: variantEnv(ctx, 'e-k1'), debugPort: debug1 });
  entry.evidence.shell1Pid = shell1.pid;
  const health1 = await waitHealth(ctx, 60_000, { label: 'E initial health' });
  const oldPid = health1.body.pid;
  const oldIdentity = psIdentity(oldPid);
  assertCheck(
    entry,
    'K1 shell spawns server from its own runtime copy',
    health1.body.runtimeBuildKey === k1.buildKey &&
      health1.body.buildId === k1.buildId &&
      Boolean(oldIdentity?.command.includes(`${runtimeDirOf(ctx, k1)}/server/src/index.ts`)),
    { health: health1.body, command: oldIdentity?.command },
  );
  const oldBootId = health1.body.bootId;
  await waitLogAfter(
    ctx,
    0,
    (line) =>
      line.msg === 'server_attach' &&
      line.data?.mode === 'spawned' &&
      line.data?.serverPid === oldPid &&
      line.data?.appVersion === k1.version,
    25_000,
    'E K1 attach',
  );
  await waitLogAfter(ctx, 0, (line) => line.msg === 'window_loaded', 20_000, 'E K1 window_loaded');

  await startFakeRun(ctx, {
    runId: 'e-k1-long-run',
    sessionId: SESSION_E,
    projectDir: ctx.projectDir,
    config: { label: 'e-lifecycle' },
  });
  const transcript = fakeTranscriptPath(ctx, ctx.projectDir, SESSION_E);
  await waitUntil(() => (fs.existsSync(transcript) ? true : undefined), 10_000, 'E fake transcript');
  const beforeRun = await fetchHealth(ctx.port, ctx.token);
  assertCheck(
    entry,
    'fake run active on the K1 server before the new app starts',
    beforeRun.ok && beforeRun.body?.activeRuns === 1 && fakeRunningMarkers(ctx).length === 1,
    { health: beforeRun.body, markers: fakeRunningMarkers(ctx) },
  );

  assertCheck(
    entry,
    'K1 shell exits cleanly leaving the server and run alive',
    await stopShellProcess(ctx, shell1.pid),
  );
  const afterShellExit = await fetchHealth(ctx.port, ctx.token);
  assertCheck(
    entry,
    'server pid, bootId and live run survive the old shell exit',
    afterShellExit.ok &&
      afterShellExit.body.pid === oldPid &&
      afterShellExit.body.bootId === oldBootId &&
      afterShellExit.body.activeRuns === 1,
    afterShellExit.body,
  );

  const markK2 = markLogs(ctx);
  const debug2 = await freePort();
  const shell2 = spawnAppShell(ctx, {
    env: variantEnv(ctx, 'e-k2'),
    debugPort: debug2,
    appPath: k2Path,
  });
  entry.evidence.shell2Pid = shell2.pid;
  const pending = await waitVariantPending(ctx, k2, 45_000);
  entry.evidence.k2RuntimeMarker = pending.marker;
  assertCheck(
    entry,
    'K2 runtime copy has its own marker and content',
    pending.marker.buildKey === k2.buildKey &&
      pending.marker.buildId === k2.buildId &&
      pending.marker.depsKey === k2.depsKey &&
      pending.marker.builtAt === k2.builtAt &&
      fs.readFileSync(path.join(runtimeDirOf(ctx, k2), 'acceptance-variant.txt'), 'utf8').trim() === k2.contentMarker,
    pending.marker,
  );
  const pendingState = pending.state;
  assertCheck(
    entry,
    'K2 shell registers pending without touching the K1 runtime',
    pendingState.active?.buildKey === k1.buildKey &&
      pendingState.pending?.target?.buildKey === k2.buildKey &&
      pendingState.pending?.target?.buildId === k2.buildId &&
      pendingState.pending?.target?.appVersion === k2.version &&
      pendingState.pending?.target?.builtAt === k2.builtAt &&
      pendingState.pending?.target?.runtimeDir === `runtime/${k2.runtimeDirName}` &&
      pendingState.pending?.status === 'pending' &&
      pendingState.pending?.attempts === 0,
    pendingState,
  );
  snapshotUpgradeState(ctx, entry, 'E-pending');
  const healthPending = await fetchHealth(ctx.port, ctx.token);
  const identityPending = psIdentity(oldPid);
  assertCheck(
    entry,
    'pending registration keeps the old K1 pid/bootId/command and activeRuns=1',
    healthPending.ok &&
      healthPending.body.pid === oldPid &&
      healthPending.body.bootId === oldBootId &&
      healthPending.body.runtimeBuildKey === k1.buildKey &&
      healthPending.body.activeRuns === 1 &&
      identityPending?.lstart === oldIdentity?.lstart &&
      identityPending?.command === oldIdentity?.command,
    { health: healthPending.body, identity: identityPending },
  );
  assertCheck(
    entry,
    'no switch logs while the live run is on the old server',
    !readJsonl(desktopLogFile(ctx)).some((line) =>
      ['server_upgrade_started', 'server_upgrade_completed', 'server_upgrade_failed'].includes(line.msg),
    ),
  );
  const k2Attach = await waitLogAfter(
    ctx,
    markK2,
    (line) => line.msg === 'server_attach' && line.data?.mode === 'adopted' && line.data?.appVersion === k2.version,
    25_000,
    'E K2 attach',
  );
  assertCheck(
    entry,
    'K2 shell adopts the existing K1 server',
    k2Attach[0]?.data?.serverPid === oldPid,
    k2Attach[0]?.data,
  );
  await waitLogAfter(ctx, markK2, (line) => line.msg === 'window_loaded', 20_000, 'E K2 window_loaded');
  const uiPending = await readUiState(debug2);
  assertCheck(
    entry,
    'K2 shell window uses the rebuilt UI assets and is usable while pending',
    uiPending.hasToken && uiPending.prefsStatus === 200 && uiPending.marker === k2.uiMarker,
    uiPending,
  );
  await sleep(13_000);
  const healthAfterPoll = await fetchHealth(ctx.port, ctx.token);
  assertCheck(
    entry,
    'one idle poll cycle leaves the busy K1 server and run untouched',
    healthAfterPoll.ok &&
      healthAfterPoll.body.pid === oldPid &&
      healthAfterPoll.body.activeRuns === 1 &&
      fakeRunningMarkers(ctx).length === 1 &&
      !readJsonl(desktopLogFile(ctx)).some((line) =>
        ['server_upgrade_started', 'server_upgrade_completed'].includes(line.msg),
      ),
    { health: healthAfterPoll.body, runPids: fakeRunningMarkers(ctx) },
  );

  const markSwitch = markLogs(ctx);
  const runResult = await completeFakeRun(ctx, SESSION_E);
  assertCheck(entry, 'fake run completes before the idle switch', runResult.reason === 'complete', runResult);
  const switched = await waitVariantActive(ctx, k2, { timeoutMs: 45_000, notPid: oldPid });
  const newPid = switched.body.pid;
  assertCheck(entry, 'old K1 server pid exits after the switch', await waitDead(oldPid, 5000), { oldPid });
  const newIdentity = psIdentity(newPid);
  assertCheck(
    entry,
    'new server runs from the K2 runtime with the K2 build identity',
    switched.body.pid === newPid &&
      switched.body.runtimeBuildKey === k2.buildKey &&
      switched.body.buildId === k2.buildId &&
      switched.body.runtimeBuiltAt === k2.builtAt &&
      switched.body.activeRuns === 0 &&
      Boolean(newIdentity?.command.includes(`${runtimeDirOf(ctx, k2)}/server/src/index.ts`)),
    { health: switched.body, command: newIdentity?.command },
  );
  const instanceAfter = JSON.parse(fs.readFileSync(path.join(ctx.home, 'server.json'), 'utf8'));
  assertCheck(
    entry,
    'server.json matches the new K2 runtime',
    instanceAfter.pid === newPid &&
      instanceAfter.runtimeBuildKey === k2.buildKey &&
      instanceAfter.buildId === k2.buildId,
    instanceAfter,
  );
  const activeState = readUpgradeStateJson(ctx);
  assertCheck(
    entry,
    'upgrade.json moved pending to active K2 and cleared pending',
    activeState.active?.buildKey === k2.buildKey &&
      activeState.active?.pid === newPid &&
      activeState.active?.runtimeDir === `runtime/${k2.runtimeDirName}` &&
      activeState.pending === null,
    activeState,
  );
  snapshotUpgradeState(ctx, entry, 'E-active');
  const switchEvents = readJsonl(desktopLogFile(ctx)).slice(markSwitch);
  const startedEvent = switchEvents.find((line) => line.msg === 'server_upgrade_started');
  const completedEvent = switchEvents.find((line) => line.msg === 'server_upgrade_completed');
  assertCheck(
    entry,
    'auto switch logs server_upgrade_started and server_upgrade_completed',
    startedEvent?.data?.manual === false &&
      startedEvent?.data?.targetBuildKey === k2.buildKey &&
      completedEvent?.data?.manual === false &&
      completedEvent?.data?.oldPid === oldPid &&
      completedEvent?.data?.newPid === newPid &&
      completedEvent?.data?.targetBuildKey === k2.buildKey,
    { started: startedEvent?.data, completed: completedEvent?.data },
  );
  const serverRows = runtimeServerRows(ctx);
  assertCheck(
    entry,
    'only the new K2 server remains for this isolated home',
    serverRows.length === 1 && serverRows[0].pid === newPid,
    serverRows,
  );
  assertCheck(
    entry,
    'fake run result and transcript survive the idle switch',
    fakeResultMarker(ctx, SESSION_E)?.reason === 'complete' &&
      fs.readFileSync(transcript, 'utf8').includes('e-lifecycle reply to:'),
  );
  // A fresh server may answer from its origin record before the read-model index lists the
  // transcript after a switch; poll briefly until the completed session body is readable.
  let sessionAfter = await apiRequest(ctx.port, ctx.token, `/api/sessions/${SESSION_E}`);
  let sessionAttempts = 1;
  const sessionDeadline = Date.now() + 15_000;
  while (
    Date.now() < sessionDeadline &&
    !(sessionAfter.status === 200 && sessionAfter.text.includes('e-lifecycle reply to:'))
  ) {
    await sleep(300);
    sessionAfter = await apiRequest(ctx.port, ctx.token, `/api/sessions/${SESSION_E}`);
    sessionAttempts += 1;
  }
  const sessionAfterBody = sessionAfter.body ?? {};
  assertCheck(
    entry,
    'session and result remain readable from the new K2 server',
    sessionAfter.status === 200 && sessionAfter.text.includes('e-lifecycle reply to:'),
    {
      status: sessionAfter.status,
      bytes: sessionAfter.text.length,
      attempts: sessionAttempts,
      keys: Object.keys(sessionAfterBody),
      itemCount: Array.isArray(sessionAfterBody.items) ? sessionAfterBody.items.length : null,
    },
  );
  const uiAfter = await readUiState(debug2);
  assertCheck(
    entry,
    'K2 shell window and origin remain usable after the switch',
    uiAfter.hasToken && uiAfter.prefsStatus === 200 && uiAfter.marker === k2.uiMarker,
    uiAfter,
  );
  const afterProject = path.join(ctx.root, 'project-after-e-switch');
  fs.mkdirSync(afterProject, { recursive: true });
  const afterWrite = await writeProjectThroughPage(debug2, afterProject);
  assertCheck(
    entry,
    'K2 window can read and write through its origin after reconnect',
    afterWrite.postStatus === 200 && afterWrite.listStatus === 200 && afterWrite.listed === true,
    afterWrite,
  );
  const connectionBannerCount = await cdpEvaluate(
    debug2,
    `JSON.stringify({ banners: document.querySelectorAll('.connection-status').length })`,
  );
  assertCheck(
    entry,
    'connection recovery banner is cleared after the switch',
    connectionBannerCount.banners === 0,
    connectionBannerCount,
  );
  const clientLogFile = path.join(ctx.home, 'logs', 'client.jsonl');
  const wsRecovered = (line) =>
    line.msg === 'ws_status' &&
    line.bindings?.bootId === switched.body.bootId &&
    line.data?.previous === 'recovering' &&
    line.data?.status === 'online' &&
    line.data?.reason === 'hello';
  await waitUntil(
    () => (readJsonl(clientLogFile).some(wsRecovered) ? true : undefined),
    15_000,
    'E client ws recovery after switch',
  );
  const clientEvents = readJsonl(clientLogFile).filter((line) =>
    ['ws_open', 'ws_closed', 'ws_status', 'ws_ticket_failed'].includes(line.msg),
  );
  entry.evidence.clientWsEvents = clientEvents.slice(-20);
  assertCheck(
    entry,
    'page WebSocket recovered from downtime and reconnected to the K2 server',
    clientEvents.some(wsRecovered),
    clientEvents.slice(-8),
  );
  entry.evidence.screenshot = await cdpScreenshot(debug2, path.join(ARTIFACT_DIR, 'E-after-switch.png'));
  recordUpgradeEvidence(ctx, entry, upgradeEventFilter);

  assertCheck(entry, 'K2 shell exits cleanly before the same-version rebuild', await stopShellProcess(ctx, shell2.pid));
  assertCheck(
    entry,
    'K2 server stays alive after the K2 shell exits',
    (await fetchHealth(ctx.port, ctx.token)).body?.pid === newPid,
  );

  const markK3 = markLogs(ctx);
  const debug3 = await freePort();
  const shell3 = spawnAppShell(ctx, {
    env: variantEnv(ctx, 'e-k3'),
    debugPort: debug3,
    appPath: k3Path,
  });
  entry.evidence.shell3Pid = shell3.pid;
  const pendingK3 = await waitVariantPending(ctx, k3, 45_000);
  assertCheck(
    entry,
    'same-version newer-builtAt K3 rebuild registers pending once',
    pendingK3.marker.buildKey === k3.buildKey &&
      pendingK3.marker.buildId === k3.buildId &&
      pendingK3.marker.builtAt === k3.builtAt &&
      pendingK3.state.pending?.target?.buildKey === k3.buildKey &&
      pendingK3.state.pending?.target?.appVersion === k3.version &&
      pendingK3.state.pending?.target?.builtAt === k3.builtAt &&
      pendingK3.state.active?.buildKey === k2.buildKey &&
      k3.version === k2.version &&
      Date.parse(k3.builtAt) > Date.parse(k2.builtAt),
    { marker: pendingK3.marker, pending: pendingK3.state.pending },
  );
  snapshotUpgradeState(ctx, entry, 'E-k3-pending');
  await waitLogAfter(ctx, markK3, (line) => line.msg === 'window_loaded', 20_000, 'E K3 window_loaded');
  const uiK3 = await readUiState(debug3);
  assertCheck(
    entry,
    'K3 shell loads its own rebuilt UI assets',
    uiK3.marker === k3.uiMarker && uiK3.prefsStatus === 200,
    uiK3,
  );
  const switchedK3 = await waitVariantActive(ctx, k3, { timeoutMs: 45_000, notPid: newPid });
  const k3Pid = switchedK3.body.pid;
  assertCheck(entry, 'K2 server pid exits after the same-version rebuild switch', await waitDead(newPid, 5000), {
    oldPid: newPid,
  });
  const k3Identity = psIdentity(k3Pid);
  assertCheck(
    entry,
    'same-version rebuild switches to K3 once and clears pending',
    switchedK3.body.runtimeBuildKey === k3.buildKey &&
      switchedK3.body.buildId === k3.buildId &&
      switchedK3.body.runtimeBuiltAt === k3.builtAt &&
      Boolean(k3Identity?.command.includes(`${runtimeDirOf(ctx, k3)}/server/src/index.ts`)),
    { health: switchedK3.body, command: k3Identity?.command },
  );
  const stateK3 = readUpgradeStateJson(ctx);
  assertCheck(
    entry,
    'upgrade.json records active K3 with no pending after the rebuild switch',
    stateK3.active?.buildKey === k3.buildKey && stateK3.active?.pid === k3Pid && stateK3.pending === null,
    stateK3,
  );
  const completions = readJsonl(desktopLogFile(ctx)).filter((line) => line.msg === 'server_upgrade_completed');
  assertCheck(
    entry,
    'rebuild switch logs one K2→K3 completion with the K3 target',
    completions.filter(
      (line) =>
        line.data?.targetBuildKey === k3.buildKey && line.data?.oldPid === newPid && line.data?.newPid === k3Pid,
    ).length === 1,
    completions,
  );
  snapshotUpgradeState(ctx, entry, 'E-k3-active');
  recordUpgradeEvidence(ctx, entry, upgradeEventFilter);
  await stopServerCleanly(ctx, entry);
}

/* ------------------------------- scenario F1 ------------------------------- */

async function runF1(ctx, entry) {
  const k1 = acceptanceVariants().K1;
  const k2 = await ensureVariantApp('K2');
  const k2Path = variantAppInContext(ctx, k2);
  const debug1 = await freePort();
  const shell1 = spawnAppShell(ctx, { env: variantEnv(ctx, 'f1-k1'), debugPort: debug1 });
  const health1 = await waitHealth(ctx, 60_000, { label: 'F1 initial health' });
  const oldPid = health1.body.pid;
  const oldBootId = health1.body.bootId;
  await waitLogAfter(ctx, 0, (line) => line.msg === 'window_loaded', 20_000, 'F1 K1 window_loaded');
  await startFakeRun(ctx, {
    runId: 'f1-long-run',
    sessionId: SESSION_F,
    projectDir: ctx.projectDir,
    config: { label: 'f1-lifecycle' },
  });
  const transcript = fakeTranscriptPath(ctx, ctx.projectDir, SESSION_F);
  await waitUntil(() => (fs.existsSync(transcript) ? true : undefined), 10_000, 'F1 fake transcript');
  assertCheck(entry, 'K1 shell exits leaving K1 server and run alive', await stopShellProcess(ctx, shell1.pid));

  const mark2 = markLogs(ctx);
  const debug2 = await freePort();
  const shell2 = spawnAppShell(ctx, {
    env: variantEnv(ctx, 'f1-k2'),
    debugPort: debug2,
    appPath: k2Path,
  });
  entry.evidence.shell2Pid = shell2.pid;
  await waitLogAfter(ctx, mark2, (line) => line.msg === 'window_loaded', 25_000, 'F1 K2 window_loaded');
  await waitVariantPending(ctx, k2, 45_000);
  snapshotUpgradeState(ctx, entry, 'F1-pending');

  const entryFile = runtimeEntryOf(ctx, k2);
  fs.writeFileSync(entryFile, 'process.exit(1);\n');
  const result = await completeFakeRun(ctx, SESSION_F);
  assertCheck(entry, 'fake run completes before the failing attempt', result.reason === 'complete', result);

  const rolledState = await waitUntil(
    () => {
      const state = readUpgradeStateJson(ctx);
      if (
        state?.pending?.status === 'backoff' &&
        state.pending.attempts === 1 &&
        state.pending.lastAttempt?.result === 'rolled_back' &&
        state.pending.lastAttempt?.rolledBack === true
      ) {
        return state;
      }
      return undefined;
    },
    45_000,
    'F1 rollback state',
  );
  const rolledHealth = await waitHealth(ctx, 20_000, { needle: ctx.home, notPid: oldPid, label: 'F1 rollback health' });
  const newPid = rolledHealth.body.pid;
  const newIdentity = psIdentity(newPid);
  entry.evidence.rollback = { state: rolledState, health: rolledHealth.body, newPid };
  snapshotUpgradeState(ctx, entry, 'F1-rolled-back');
  assertCheck(entry, 'old K1 server pid exited during the failed switch', await waitDead(oldPid, 5000), { oldPid });
  assertCheck(
    entry,
    'rollback restarts a fresh K1 server from the K1 runtime',
    newPid !== oldPid &&
      rolledHealth.body.runtimeBuildKey === k1.buildKey &&
      rolledHealth.body.buildId === k1.buildId &&
      Boolean(newIdentity?.command.includes(`${runtimeDirOf(ctx, k1)}/server/src/index.ts`)),
    { health: rolledHealth.body, command: newIdentity?.command },
  );
  assertCheck(
    entry,
    'failed attempt records backoff, attempts, nextEligibleAt and rolledBack',
    rolledState.pending.target?.buildKey === k2.buildKey &&
      rolledState.pending.status === 'backoff' &&
      rolledState.pending.attempts === 1 &&
      Date.parse(rolledState.pending.nextEligibleAt) > Date.now() - 1000 &&
      rolledState.pending.lastAttempt?.reason === 'exited' &&
      rolledState.pending.lastAttempt?.rolledBack === true &&
      rolledState.active?.buildKey === k1.buildKey &&
      rolledState.active?.pid === newPid,
    rolledState.pending,
  );
  const failedEvents = readJsonl(desktopLogFile(ctx)).filter((line) => line.msg === 'server_upgrade_failed');
  const rolledLog = readJsonl(desktopLogFile(ctx)).find((line) => line.msg === 'server_upgrade_rolled_back');
  assertCheck(
    entry,
    'logs record the failed start and the rollback back to K1',
    failedEvents.some(
      (line) =>
        line.data?.phase === 'start' &&
        line.data?.reason === 'exited' &&
        line.data?.targetBuildKey === k2.buildKey &&
        line.data?.manual === false,
    ) &&
      rolledLog?.data?.reason === 'exited' &&
      rolledLog?.data?.oldRuntimeBuildKey === k1.buildKey &&
      rolledLog?.data?.oldPid === oldPid &&
      rolledLog?.data?.newPid === newPid,
    { failed: failedEvents.map((line) => line.data), rolledBack: rolledLog?.data },
  );
  const desktopEvents = readJsonl(desktopLogFile(ctx));
  assertCheck(
    entry,
    'failed K2 process is reaped and only the K1 server remains',
    runtimeServerRows(ctx).length === 1 &&
      runtimeServerRows(ctx)[0].pid === newPid &&
      !desktopEvents.some((line) => line.msg === 'server_upgrade_completed') &&
      !desktopEvents.some((line) => line.msg === 'server_upgrade_rollback_failed'),
    runtimeServerRows(ctx),
  );
  assertCheck(
    entry,
    'session and transcript remain readable on the rolled-back K1 server',
    fs.readFileSync(transcript, 'utf8').includes('f1-lifecycle reply to:') &&
      (await apiRequest(ctx.port, ctx.token, `/api/sessions/${SESSION_F}`)).status === 200,
  );
  const uiRolled = await readUiState(debug2);
  assertCheck(
    entry,
    'K2 shell window stays usable after automatic rollback',
    uiRolled.hasToken && uiRolled.prefsStatus === 200 && uiRolled.marker === k2.uiMarker,
    uiRolled,
  );
  entry.evidence.screenshot = await cdpScreenshot(debug2, path.join(ARTIFACT_DIR, 'F1-rolled-back.png'));
  recordUpgradeEvidence(ctx, entry, upgradeEventFilter);

  const startedCount = readJsonl(desktopLogFile(ctx)).filter((line) => line.msg === 'server_upgrade_started').length;
  const nextEligibleAt = rolledState.pending.nextEligibleAt;
  await sleep(26_000);
  const afterWait = readUpgradeStateJson(ctx);
  const afterHealth = await fetchHealth(ctx.port, ctx.token);
  const startedAfter = readJsonl(desktopLogFile(ctx)).filter((line) => line.msg === 'server_upgrade_started').length;
  snapshotUpgradeState(ctx, entry, 'F1-after-two-polls');
  assertCheck(
    entry,
    'two poll cycles in backoff do not retry or disturb the rolled-back server',
    afterHealth.ok &&
      afterHealth.body.pid === newPid &&
      afterHealth.body.runtimeBuildKey === k1.buildKey &&
      afterStateMatches(afterWait, rolledState) &&
      startedAfter === startedCount,
    {
      before: { attempts: rolledState.pending.attempts, nextEligibleAt, startedCount },
      after: {
        pid: afterHealth.body?.pid,
        runtimeBuildKey: afterHealth.body?.runtimeBuildKey,
        pending: afterWait?.pending,
        startedAfter,
      },
    },
  );
  assertCheck(
    entry,
    'K1 bootId and identity remain after rollback',
    afterHealth.body.bootId !== oldBootId &&
      Boolean(psIdentity(newPid)?.command.includes(`${runtimeDirOf(ctx, k1)}/server/src/index.ts`)),
  );
  await stopServerCleanly(ctx, entry);
}

function afterStateMatches(after, before) {
  return Boolean(
    after?.pending?.status === before.pending.status &&
      after.pending.attempts === before.pending.attempts &&
      after.pending.nextEligibleAt === before.pending.nextEligibleAt &&
      after.pending.lastAttempt?.result === before.pending.lastAttempt?.result &&
      after.pending.lastAttempt?.rolledBack === before.pending.lastAttempt?.rolledBack,
  );
}

/* ------------------------------- scenario F2 ------------------------------- */

async function runF2(ctx, entry) {
  const k1 = acceptanceVariants().K1;
  const k2 = await ensureVariantApp('K2');
  const k2Path = variantAppInContext(ctx, k2);
  const debug1 = await freePort();
  const shell1 = spawnAppShell(ctx, { env: variantEnv(ctx, 'f2-k1'), debugPort: debug1 });
  const health1 = await waitHealth(ctx, 60_000, { label: 'F2 initial health' });
  const oldPid = health1.body.pid;
  await waitLogAfter(ctx, 0, (line) => line.msg === 'window_loaded', 20_000, 'F2 K1 window_loaded');
  assertCheck(entry, 'K1 shell exits leaving the K1 server idle', await stopShellProcess(ctx, shell1.pid));

  const mark2 = markLogs(ctx);
  const debug2 = await freePort();
  const shell2 = spawnAppShell(ctx, {
    env: variantEnv(ctx, 'f2-k2'),
    debugPort: debug2,
    appPath: k2Path,
  });
  entry.evidence.shell2Pid = shell2.pid;
  await waitLogAfter(ctx, mark2, (line) => line.msg === 'window_loaded', 25_000, 'F2 K2 window_loaded');
  await waitVariantPending(ctx, k2, 45_000);
  snapshotUpgradeState(ctx, entry, 'F2-pending');
  const preRollbackPage = await cdpEvaluate(debug2, '1+1');
  entry.evidence.preRollbackPage = preRollbackPage;

  const k2Entry = runtimeEntryOf(ctx, k2);
  const k1Entry = runtimeEntryOf(ctx, k1);
  const originalK1Entry = fs.readFileSync(k1Entry, 'utf8');
  fs.writeFileSync(k2Entry, 'process.exit(1);\n');
  fs.writeFileSync(k1Entry, 'process.exit(1);\n');

  const pausedState = await waitUntil(
    () => {
      const state = readUpgradeStateJson(ctx);
      if (state?.pending?.status === 'paused' && state.pending.lastAttempt?.result === 'failed') return state;
      return undefined;
    },
    45_000,
    'F2 rollback failure state',
  );
  await waitDead(oldPid, 5000);
  await waitUntil(() => (runtimeServerRows(ctx).length === 0 ? true : undefined), 5000, 'F2 no stray servers');
  const noServer = await fetchHealth(ctx.port, ctx.token, 800);
  const rollbackFailed = readJsonl(desktopLogFile(ctx)).find((line) => line.msg === 'server_upgrade_rollback_failed');
  entry.evidence.rollbackFailure = {
    state: pausedState,
    rollbackFailed,
    serverRunning: noServer.ok,
    shellAlive: alive(shell2.pid),
  };
  snapshotUpgradeState(ctx, entry, 'F2-rollback-failed');
  assertCheck(
    entry,
    'failed rollback pauses with the K1 fallback and no server running',
    pausedState.pending.status === 'paused' &&
      pausedState.pending.attempts === 1 &&
      pausedState.pending.lastAttempt?.result === 'failed' &&
      pausedState.pending.lastAttempt?.reason === 'rollback_exited' &&
      pausedState.pending.lastAttempt?.rolledBack === false &&
      pausedState.pending.fallback?.buildKey === k1.buildKey &&
      pausedState.pending.fallback?.runtimeDir === `runtime/${k1.runtimeDirName}` &&
      !noServer.ok &&
      runtimeServerRows(ctx).length === 0,
    { pending: pausedState.pending, health: noServer.body, rows: runtimeServerRows(ctx) },
  );
  assertCheck(
    entry,
    'rollback failure logs an error with the rollback reason',
    rollbackFailed?.level === 'error' &&
      rollbackFailed?.data?.reason === 'rollback_exited' &&
      rollbackFailed?.data?.oldRuntimeBuildKey === k1.buildKey &&
      rollbackFailed?.data?.targetBuildKey === k2.buildKey,
    rollbackFailed,
  );
  const cdpProbe = await fetch(`http://127.0.0.1:${debug2}/json/list`, { signal: AbortSignal.timeout(1500) })
    .then(async (response) => ({
      ok: response.ok,
      status: response.status,
      body: await response.text().catch(() => ''),
    }))
    .catch((error) => ({ ok: false, error: String(error?.message ?? error) }));
  entry.evidence.cdpAfterRollbackFailure = cdpProbe;
  let pageValue = null;
  let pageError = null;
  if (cdpProbe.ok) {
    try {
      pageValue = await cdpEvaluate(debug2, '1+1');
    } catch (error) {
      pageError = String(error?.message ?? error);
    }
  }
  assertCheck(
    entry,
    'shell stays alive and the window/renderer remains responsive after the error dialog path',
    alive(shell2.pid) && pageValue === 2,
    { shellPid: shell2.pid, pageValue, pageError, cdpProbe },
  );
  if (cdpProbe.ok) {
    entry.evidence.screenshot = await cdpScreenshot(debug2, path.join(ARTIFACT_DIR, 'F2-rollback-failed.png'));
  }
  recordUpgradeEvidence(ctx, entry, upgradeEventFilter);

  assertCheck(entry, 'failed-rollback shell exits before recovery launch', await stopShellProcess(ctx, shell2.pid));
  fs.writeFileSync(k1Entry, originalK1Entry);
  const markRecover = markLogs(ctx);
  const debugRecover = await freePort();
  const shellRecover = spawnAppShell(ctx, {
    env: variantEnv(ctx, 'f2-recover'),
    debugPort: debugRecover,
    appPath: k2Path,
  });
  entry.evidence.shellRecoverPid = shellRecover.pid;
  const recoveredHealth = await waitHealth(ctx, 45_000, {
    needle: ctx.home,
    notPid: oldPid,
    label: 'F2 recovered health',
  });
  const recoveredPid = recoveredHealth.body.pid;
  const recoveredState = await waitUntil(
    () => {
      const state = readUpgradeStateJson(ctx);
      return state?.active?.pid === recoveredPid ? state : undefined;
    },
    15_000,
    'F2 recovered active state',
    200,
  );
  snapshotUpgradeState(ctx, entry, 'F2-recovered');
  assertCheck(
    entry,
    'restoring K1 lets the next start run the K1 fallback layout',
    recoveredPid !== oldPid &&
      recoveredHealth.body.runtimeBuildKey === k1.buildKey &&
      recoveredHealth.body.buildId === k1.buildId &&
      Boolean(psIdentity(recoveredPid)?.command.includes(`${runtimeDirOf(ctx, k1)}/server/src/index.ts`)),
    { health: recoveredHealth.body, command: psIdentity(recoveredPid)?.command },
  );
  assertCheck(
    entry,
    'paused pending target and attempts remain recorded after fallback recovery',
    recoveredState.pending?.status === 'paused' &&
      recoveredState.pending?.attempts === 1 &&
      recoveredState.pending?.target?.buildKey === k2.buildKey &&
      recoveredState.pending?.fallback?.buildKey === k1.buildKey &&
      recoveredState.active?.buildKey === k1.buildKey &&
      recoveredState.active?.pid === recoveredPid,
    recoveredState,
  );
  const recoveredAttach = await waitLogAfter(
    ctx,
    markRecover,
    (line) => line.msg === 'server_attach' && line.data?.mode === 'spawned' && line.data?.appVersion === k2.version,
    25_000,
    'F2 recovery attach',
  );
  assertCheck(
    entry,
    'recovery shell spawns the fallback K1 runtime',
    recoveredAttach[0]?.data?.serverBuildId === k1.buildId,
    recoveredAttach[0]?.data,
  );
  await waitLogAfter(ctx, markRecover, (line) => line.msg === 'window_loaded', 20_000, 'F2 recovery window_loaded');
  const uiRecover = await readUiState(debugRecover);
  assertCheck(
    entry,
    'recovery shell window loads after K1 is restored',
    uiRecover.hasToken && uiRecover.prefsStatus === 200 && uiRecover.marker === k2.uiMarker,
    uiRecover,
  );
  entry.evidence.recoveryScreenshot = await cdpScreenshot(debugRecover, path.join(ARTIFACT_DIR, 'F2-recovered.png'));
  recordUpgradeEvidence(ctx, entry, upgradeEventFilter);
  await stopServerCleanly(ctx, entry);
}

/* ------------------------------- scenario F3 ------------------------------- */

async function runF3(ctx, entry) {
  const k1 = acceptanceVariants().K1;
  const k2 = await ensureVariantApp('K2');
  const k2Path = variantAppInContext(ctx, k2);
  const debug1 = await freePort();
  spawnAppShell(ctx, { env: variantEnv(ctx, 'f3-k1'), debugPort: debug1 });
  const health1 = await waitHealth(ctx, 60_000, { label: 'F3 initial health' });
  const oldPid = health1.body.pid;
  const oldIdentity = psIdentity(oldPid);
  const oldBootId = health1.body.bootId;
  await waitLogAfter(ctx, 0, (line) => line.msg === 'window_loaded', 20_000, 'F3 K1 window_loaded');

  const mark2 = markLogs(ctx);
  const debug2 = await freePort();
  const shell2 = spawnAppShell(ctx, {
    env: variantEnv(ctx, 'f3-k2'),
    debugPort: debug2,
    appPath: k2Path,
  });
  entry.evidence.shell2Pid = shell2.pid;
  await waitLogAfter(ctx, mark2, (line) => line.msg === 'window_loaded', 25_000, 'F3 K2 window_loaded');
  await waitVariantPending(ctx, k2, 45_000);
  snapshotUpgradeState(ctx, entry, 'F3-pending');
  const mark = markLogs(ctx);
  fs.rmSync(runtimeEntryOf(ctx, k2), { force: true });

  const failedState = await waitUntil(
    () => {
      const state = readUpgradeStateJson(ctx);
      if (
        state?.pending?.status === 'backoff' &&
        state.pending.attempts === 1 &&
        state.pending.lastAttempt?.reason === 'runtime_incomplete' &&
        state.pending.lastAttempt?.result === 'failed'
      ) {
        return state;
      }
      return undefined;
    },
    35_000,
    'F3 prepare failure state',
  );
  const afterHealth = await fetchHealth(ctx.port, ctx.token);
  const afterIdentity = psIdentity(oldPid);
  const desktopEvents = readJsonl(desktopLogFile(ctx)).slice(mark);
  const failedLog = desktopEvents.find((line) => line.msg === 'server_upgrade_failed');
  snapshotUpgradeState(ctx, entry, 'F3-prepare-failed');
  assertCheck(
    entry,
    'prepare failure does not stop or replace the old K1 server',
    afterHealth.ok &&
      afterHealth.body.pid === oldPid &&
      afterHealth.body.bootId === oldBootId &&
      afterHealth.body.runtimeBuildKey === k1.buildKey &&
      afterIdentity?.lstart === oldIdentity?.lstart &&
      afterIdentity?.command === oldIdentity?.command &&
      runtimeServerRows(ctx).length === 1,
    { health: afterHealth.body, identity: afterIdentity, rows: runtimeServerRows(ctx) },
  );
  assertCheck(
    entry,
    'prepare failure logs phase prepare/runtime_incomplete and writes no switch logs',
    failedLog?.data?.phase === 'prepare' &&
      failedLog?.data?.reason === 'runtime_incomplete' &&
      failedLog?.data?.targetBuildKey === k2.buildKey &&
      !desktopEvents.some((line) => line.msg === 'server_upgrade_started') &&
      !desktopEvents.some((line) => line.msg === 'server_upgrade_completed') &&
      !desktopEvents.some((line) => line.msg === 'server_stop_requested') &&
      !desktopEvents.some((line) => line.msg === 'server_stop_result') &&
      !fs.existsSync(path.join(ctx.home, 'server.stop.json')),
    { failed: failedLog?.data, events: desktopEvents.map((line) => line.msg) },
  );
  assertCheck(
    entry,
    'prepare failure records failed backoff without touching pending target',
    failedState.pending.status === 'backoff' &&
      failedState.pending.attempts === 1 &&
      failedState.pending.lastAttempt?.rolledBack === false &&
      failedState.pending.target?.buildKey === k2.buildKey &&
      Date.parse(failedState.pending.nextEligibleAt) > Date.now() &&
      failedState.active?.buildKey === k1.buildKey,
    failedState.pending,
  );
  const ui = await readUiState(debug2);
  assertCheck(
    entry,
    'K2 shell window is still usable after prepare failure',
    ui.prefsStatus === 200 && ui.marker === k2.uiMarker,
    ui,
  );
  recordUpgradeEvidence(ctx, entry, upgradeEventFilter);
  await stopServerCleanly(ctx, entry);
}

/* ------------------------- shared CLI/runtime helpers ---------------------- */

const SERVER_ROOT = path.join(repoRoot, 'server');
const CLI_ENTRY = path.join(SERVER_ROOT, 'src', 'cli', 'index.ts');

function parseJsonOutput(text) {
  const lines = String(text ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const value = JSON.parse(lines[index]);
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch {
      /* ignore non-json output */
    }
  }
  return null;
}

async function runCliFor(ctx, env, args, { timeoutMs = 120_000 } = {}) {
  const result = await runCommand(
    process.execPath,
    ['--import', 'tsx', CLI_ENTRY, '--home', ctx.home, '--port', String(ctx.port), ...args],
    { env, cwd: SERVER_ROOT, timeoutMs },
  );
  return { ...result, json: parseJsonOutput(result.stdout) };
}

function sha256OfFile(file) {
  if (!fs.existsSync(file)) return null;
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function snapshotHomeFiles(home, relatives) {
  const snapshot = {};
  for (const relative of relatives) snapshot[relative] = sha256OfFile(path.join(home, relative));
  return snapshot;
}

const OWNER_FILE_SNAPSHOT = ['server.json', 'token', 'instance.lock', 'server.stop.json', 'logs/last-run.json'];

function snapshotAppendOnlyLogs(home) {
  const snapshot = {};
  for (const relative of ['logs/server.log', 'logs/server.jsonl']) {
    const file = path.join(home, relative);
    snapshot[relative] = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  }
  return snapshot;
}

function gcEntry(summary, kind, name) {
  return summary?.entries?.find((entry) => entry.kind === kind && entry.name === name) ?? null;
}

const FAKE_LAUNCHCTL_SOURCE = String.raw`import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const STATE_DIR = __STATE_DIR__;
const WATCHER = __WATCHER__;
const jobsDir = path.join(STATE_DIR, 'jobs');
const logFile = path.join(STATE_DIR, 'launchctl.log');
mkdirSync(jobsDir, { recursive: true });
const args = process.argv.slice(2);
const cmd = args[0] || '';
function log(extra) {
  try {
    appendFileSync(logFile, JSON.stringify(Object.assign({ ts: new Date().toISOString(), cmd: cmd, args: args }, extra || {})) + '\n');
  } catch (error) {}
}
function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return Boolean(error && error.code === 'EPERM'); }
}
function jobPath(label) { return path.join(jobsDir, label + '.json'); }
function readJob(label) {
  try { return JSON.parse(readFileSync(jobPath(label), 'utf8')); } catch (error) { return null; }
}
function writeJob(label, value) {
  const file = jobPath(label);
  const tmp = file + '.' + process.pid + '.' + Date.now() + '.' + Math.random().toString(36).slice(2, 7) + '.tmp';
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n');
  renameSync(tmp, file);
}
function labelOf(target) {
  return String(target || '').split('/').filter(Boolean).pop() || '';
}
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
if (cmd === 'version') {
  log({});
  console.log('launchctl fake');
  process.exit(0);
}
if (cmd === 'print') {
  const label = labelOf(args[1]);
  log({ label: label });
  const job = readJob(label);
  if (!job || job.loaded === false) {
    console.error('Could not find service "' + label + '" in domain');
    process.exit(1);
  }
  const running = alive(job.pid);
  const lastExit = Number.isInteger(job.lastExit) ? job.lastExit : 0;
  const domain = args[1] || ('gui/0/' + label);
  if (running) {
    console.log(domain + ' = {\n\tstate = running\n\tpid = ' + job.pid + '\n\tlast exit code = ' + lastExit + '\n}');
  } else {
    console.log(domain + ' = {\n\tstate = not running\n\tlast exit code = ' + lastExit + '\n}');
  }
  process.exit(0);
}
if (cmd === 'bootstrap') {
  const plistPath = args[2];
  const label = path.basename(plistPath || '', '.plist');
  log({ label: label, plist: plistPath });
  writeJob(label, { loaded: true, plistPath: plistPath, running: false, lastExit: 0 });
  process.exit(0);
}
if (cmd === 'enable') {
  const label = labelOf(args[1]);
  log({ label: label });
  process.exit(0);
}
if (cmd === 'kickstart') {
  const label = labelOf(args[1]);
  const job = readJob(label);
  if (!job) {
    console.error('Could not find service "' + label + '" in domain');
    process.exit(1);
  }
  if (alive(job.pid)) {
    log({ label: label, alreadyRunning: true, pid: job.pid });
    process.exit(0);
  }
  const child = spawn(process.execPath, [WATCHER, STATE_DIR, label, job.plistPath], {
    detached: true,
    stdio: 'ignore',
    env: process.env,
  });
  child.unref();
  writeJob(label, {
    loaded: true,
    plistPath: job.plistPath,
    watcherPid: child.pid,
    running: false,
    pid: null,
    lastExit: Number.isInteger(job.lastExit) ? job.lastExit : 0,
  });
  log({ label: label, watcherPid: child.pid });
  process.exit(0);
}
if (cmd === 'kill') {
  const signal = args[1] || 'SIGTERM';
  const label = labelOf(args[2]);
  const job = readJob(label);
  log({ label: label, signal: signal });
  if (job && alive(job.pid)) {
    try { process.kill(job.pid, signal); } catch (error) {}
  }
  process.exit(0);
}
if (cmd === 'bootout') {
  const label = labelOf(args[1]);
  const job = readJob(label);
  log({ label: label });
  const targets = [job && job.watcherPid, job && job.pid].filter(alive);
  for (const pid of targets) {
    try { process.kill(pid, 'SIGTERM'); } catch (error) {}
  }
  const deadline = Date.now() + 1200;
  while (Date.now() < deadline && targets.some(alive)) sleepSync(50);
  for (const pid of targets) {
    if (alive(pid)) {
      try { process.kill(pid, 'SIGKILL'); } catch (error) {}
    }
  }
  try { rmSync(jobPath(label), { force: true }); } catch (error) {}
  process.exit(0);
}
log({ unsupported: true });
process.exit(0);
`;

const FAKE_LAUNCHD_WATCHER_SOURCE = String.raw`import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const stateDir = process.argv[2];
const label = process.argv[3];
const plistPath = process.argv[4];
const jobsDir = path.join(stateDir, 'jobs');
const jobFile = path.join(jobsDir, label + '.json');
const logFile = path.join(stateDir, 'launchctl.log');
mkdirSync(jobsDir, { recursive: true });
function logEvent(event, extra) {
  try {
    appendFileSync(logFile, JSON.stringify(Object.assign({ ts: new Date().toISOString(), cmd: 'watcher', event: event, label: label }, extra || {})) + '\n');
  } catch (error) {}
}
function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return Boolean(error && error.code === 'EPERM'); }
}
function writeJob(patch) {
  let current = {};
  try { current = JSON.parse(readFileSync(jobFile, 'utf8')); } catch (error) {}
  if (!existsSync(jobFile)) return;
  const next = Object.assign({}, current, patch);
  const tmp = jobFile + '.' + process.pid + '.' + Date.now() + '.' + Math.random().toString(36).slice(2, 7) + '.tmp';
  try {
    writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n');
    if (!existsSync(jobFile)) {
      rmSync(tmp, { force: true });
      return;
    }
    renameSync(tmp, jobFile);
  } catch (error) {
    try { rmSync(tmp, { force: true }); } catch (ignored) {}
  }
}
let cfg;
try {
  cfg = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plistPath], { encoding: 'utf8' }));
} catch (error) {
  logEvent('plist_error', { message: String(error && error.message) });
  process.exit(1);
}
const programArgs = Array.isArray(cfg.ProgramArguments) ? cfg.ProgramArguments : [];
if (programArgs.length === 0) {
  logEvent('plist_empty');
  process.exit(1);
}
const rawEnv = cfg.EnvironmentVariables && typeof cfg.EnvironmentVariables === 'object' ? cfg.EnvironmentVariables : {};
const env = Object.assign({}, rawEnv, {
  HOME: process.env.HOME || '',
  USER: process.env.USER || '',
  LOGNAME: process.env.LOGNAME || '',
  TMPDIR: process.env.TMPDIR || '',
});
let stopping = false;
let child = null;
let lastExit = 0;
function openLog(file) {
  if (!file) return 'ignore';
  try { return openSync(file, 'a', 0o600); } catch (error) { return 'ignore'; }
}
function startChild() {
  if (stopping || !existsSync(jobFile)) {
    logEvent('watcher_exit', { reason: 'stopped_or_removed' });
    process.exit(0);
  }
  let outFd = 'ignore';
  let errFd = 'ignore';
  outFd = openLog(cfg.StandardOutPath);
  errFd = openLog(cfg.StandardErrorPath);
  let proc;
  try {
    proc = spawn(programArgs[0], programArgs.slice(1), {
      cwd: cfg.WorkingDirectory || path.dirname(plistPath),
      env: env,
      stdio: ['ignore', outFd, errFd],
    });
  } catch (error) {
    logEvent('spawn_error', { message: String(error && error.message) });
    writeJob({ loaded: true, plistPath: plistPath, running: false, pid: null, watcherPid: process.pid, lastExit: 1 });
    lastExit = 1;
    setTimeout(startChild, 500);
    return;
  } finally {
    if (typeof outFd === 'number') {
      try { closeSync(outFd); } catch (error) {}
    }
    if (typeof errFd === 'number') {
      try { closeSync(errFd); } catch (error) {}
    }
  }
  child = proc;
  writeJob({
    loaded: true,
    plistPath: plistPath,
    running: true,
    pid: proc.pid,
    watcherPid: process.pid,
    lastExit: lastExit,
  });
  logEvent('spawned', { pid: proc.pid });
  proc.once('exit', function (code, signal) {
    if (child !== proc) return;
    child = null;
    const exitCode = typeof code === 'number' ? code : 1;
    lastExit = exitCode;
    logEvent('exited', { pid: proc.pid, code: code, signal: signal });
    if (stopping) process.exit(0);
    if (!existsSync(jobFile)) process.exit(0);
    writeJob({ loaded: true, plistPath: plistPath, running: false, pid: null, watcherPid: process.pid, lastExit: exitCode });
    if (exitCode !== 0) {
      setTimeout(startChild, 400);
    } else {
      process.exit(0);
    }
  });
}
function stopFromSignal(signal) {
  if (stopping) return;
  stopping = true;
  logEvent('watcher_signal', { signal: signal });
  if (child && alive(child.pid)) {
    try { child.kill('SIGTERM'); } catch (error) {}
  }
  setTimeout(function () {
    if (child && alive(child.pid)) {
      try { child.kill('SIGKILL'); } catch (error) {}
    }
    process.exit(0);
  }, 500);
}
process.on('SIGTERM', function () { stopFromSignal('SIGTERM'); });
process.on('SIGINT', function () { stopFromSignal('SIGINT'); });
const initial = (function () {
  try { return JSON.parse(readFileSync(jobFile, 'utf8')); } catch (error) { return null; }
})();
if (!initial) process.exit(0);
writeJob({
  loaded: true,
  plistPath: plistPath,
  watcherPid: process.pid,
  running: false,
  lastExit: Number.isInteger(initial.lastExit) ? initial.lastExit : 0,
});
startChild();
`;

function setupFakeLaunchd(ctx, tag) {
  const root = path.join(ctx.root, `fake-launchd-${tag}`);
  const binDir = path.join(root, 'bin');
  const stateDir = path.join(root, 'state');
  const jobsDir = path.join(stateDir, 'jobs');
  const launchAgentsDir = path.join(root, 'LaunchAgents');
  for (const dir of [binDir, stateDir, jobsDir, launchAgentsDir]) fs.mkdirSync(dir, { recursive: true });
  const watcherPath = path.join(stateDir, 'watcher.mjs');
  fs.writeFileSync(watcherPath, FAKE_LAUNCHD_WATCHER_SOURCE, { mode: 0o755 });
  const launchctlPath = path.join(binDir, 'launchctl');
  const launchctlSource = FAKE_LAUNCHCTL_SOURCE.replace('__STATE_DIR__', JSON.stringify(stateDir)).replace(
    '__WATCHER__',
    JSON.stringify(watcherPath),
  );
  fs.writeFileSync(launchctlPath, `#!${process.execPath}\n${launchctlSource}`, { mode: 0o755 });
  const logFile = path.join(stateDir, 'launchctl.log');
  const fake = {
    root,
    binDir,
    stateDir,
    jobsDir,
    launchAgentsDir,
    watcherPath,
    launchctlPath,
    logFile,
    env: {
      PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
      HERMIT_SERVICE_LAUNCH_AGENTS_DIR: launchAgentsDir,
    },
    jobs() {
      if (!fs.existsSync(jobsDir)) return [];
      const jobs = [];
      for (const name of fs.readdirSync(jobsDir)) {
        if (!name.endsWith('.json')) continue;
        try {
          const value = JSON.parse(fs.readFileSync(path.join(jobsDir, name), 'utf8'));
          jobs.push({ label: name.slice(0, -5), ...value });
        } catch {
          /* partial write */
        }
      }
      return jobs;
    },
    job(label) {
      return fake.jobs().find((job) => job.label === label) ?? null;
    },
    events() {
      if (!fs.existsSync(logFile)) return [];
      const events = [];
      for (const line of fs.readFileSync(logFile, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          events.push(JSON.parse(line));
        } catch {
          /* ignore malformed line */
        }
      }
      return events;
    },
  };
  ctx.cleanups.push(async () => {
    const pids = new Set();
    for (const job of fake.jobs()) {
      if (Number.isInteger(job.watcherPid)) pids.add(job.watcherPid);
      if (Number.isInteger(job.pid)) pids.add(job.pid);
    }
    for (const pid of pids) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        /* gone */
      }
    }
    await sleep(350);
    for (const pid of pids) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* gone */
      }
    }
    for (const name of await fs.promises.readdir(jobsDir).catch(() => [])) {
      fs.rmSync(path.join(jobsDir, name), { force: true });
    }
  });
  return fake;
}

async function runI(ctx, entry) {
  const base = baseAppInstallInfo();
  const k1 = acceptanceVariants().K1;
  const kold = await ensureVariantApp('Kold');
  const koldPath = variantAppInContext(ctx, kold);

  // 1) Legacy Electron fixture still starts and attaches (no node directory).
  const markOld = markLogs(ctx);
  const debugOld = await freePort();
  const shellOld = spawnAppShell(ctx, { env: variantEnv(ctx, 'i-kold'), debugPort: debugOld, appPath: koldPath });
  entry.evidence.shellOldPid = shellOld.pid;
  const healthOld = await waitHealth(ctx, 60_000, { label: 'I old electron health' });
  const oldPid = healthOld.body.pid;
  const oldIdentity = psIdentity(oldPid);
  const oldMarker = runtimeMarkerOf(ctx, kold);
  assertCheck(
    entry,
    'old Electron fixture starts a server from its legacy Electron runtime',
    healthOld.body.runtimeLauncher === 'electron' &&
      healthOld.body.runtimeBuildKey === kold.buildKey &&
      healthOld.body.buildId === kold.buildId &&
      oldMarker?.launcher === 'electron' &&
      !oldMarker?.nodeKey &&
      Boolean(oldIdentity?.command.includes(`${runtimeDirOf(ctx, kold)}/server/src/index.ts`)) &&
      Boolean(oldIdentity?.command.includes('Contents/MacOS/Hermit')) &&
      !oldIdentity?.command.includes('/runtime/node/'),
    { health: healthOld.body, marker: oldMarker, command: oldIdentity?.command },
  );
  const oldAttach = await waitLogAfter(
    ctx,
    markOld,
    (line) =>
      line.msg === 'server_attach' &&
      line.data?.mode === 'spawned' &&
      line.data?.serverPid === oldPid &&
      line.data?.runtimeLauncher === 'electron',
    25_000,
    'I old electron spawn attach',
  );
  assertCheck(
    entry,
    'old Electron shell attaches with runtimeLauncher electron',
    oldAttach[0]?.data?.runtimeLauncher === 'electron',
    oldAttach[0]?.data,
  );
  await waitLogAfter(ctx, markOld, (line) => line.msg === 'window_loaded', 20_000, 'I old electron window_loaded');
  const uiOld = await readUiState(debugOld);
  assertCheck(
    entry,
    'old Electron window loads its legacy UI',
    uiOld.hasToken && uiOld.prefsStatus === 200 && uiOld.marker === kold.uiMarker,
    uiOld,
  );

  const markOldAttach = markLogs(ctx);
  const debugOld2 = await freePort();
  const shellOld2 = spawnAppShell(ctx, { env: variantEnv(ctx, 'i-kold2'), debugPort: debugOld2, appPath: koldPath });
  entry.evidence.shellOld2Pid = shellOld2.pid;
  const healthOld2 = await waitHealth(ctx, 40_000, { expectedPid: oldPid, label: 'I old electron adopted health' });
  const oldAdopt = await waitLogAfter(
    ctx,
    markOldAttach,
    (line) =>
      line.msg === 'server_attach' &&
      line.data?.mode === 'adopted' &&
      line.data?.serverPid === oldPid &&
      line.data?.runtimeLauncher === 'electron',
    20_000,
    'I old electron adopted attach',
  );
  assertCheck(
    entry,
    'old Electron fixture attaches an existing legacy server',
    healthOld2.body.pid === oldPid &&
      healthOld2.body.runtimeLauncher === 'electron' &&
      oldAdopt[0]?.data?.runtimeLauncher === 'electron',
    { health: healthOld2.body, attach: oldAdopt[0]?.data },
  );
  await stopShellProcess(ctx, shellOld2.pid);
  await stopShellProcess(ctx, shellOld.pid);
  await stopServerCleanly(ctx, entry);
  await waitDead(oldPid, 10_000);

  // Fresh isolated runtime state for the portable first-launch checks.
  for (const relative of ['runtime', 'server.json', 'instance.lock', 'server.stop.json', 'logs/last-run.json']) {
    fs.rmSync(path.join(ctx.home, relative), { recursive: true, force: true });
  }

  // 2) Portable shell prepares the node runtime once and launches node directly.
  const markPrep = markLogs(ctx);
  const debugBase = await freePort();
  const shellBase = spawnAppShell(ctx, { env: isolatedEnv(ctx, 'i-base'), debugPort: debugBase });
  entry.evidence.shellBasePid = shellBase.pid;
  const healthBase = await waitHealth(ctx, 90_000, { label: 'I portable health' });
  const basePid = healthBase.body.pid;
  const preparedEvents = await waitLogAfter(
    ctx,
    markPrep,
    (line) => line.msg === 'server_runtime_prepared' && line.data?.buildKey === base.buildKey,
    60_000,
    'I server_runtime_prepared',
  );
  const prepared = preparedEvents.at(-1)?.data ?? {};
  assertCheck(
    entry,
    'new App first prepares the portable node runtime',
    prepared.launcher === 'node' &&
      prepared.nodeVersion === base.nodeVersion &&
      prepared.nodeKey === base.nodeKey &&
      prepared.buildId === `desktop@${base.version}` &&
      prepared.appVersion === base.version &&
      prepared.platform === process.platform &&
      prepared.arch === process.arch &&
      typeof prepared.durationMs === 'number' &&
      prepared.durationMs >= 0 &&
      prepared.reused === false,
    prepared,
  );
  const baseAttach = await waitLogAfter(
    ctx,
    markPrep,
    (line) =>
      line.msg === 'server_attach' &&
      line.data?.mode === 'spawned' &&
      line.data?.serverPid === basePid &&
      line.data?.appVersion === base.version,
    25_000,
    'I base attach',
  );
  const baseAttachData = baseAttach.at(-1)?.data ?? {};
  assertCheck(
    entry,
    'portable shell attach records runtimeLauncher node and nodeVersion',
    baseAttachData.runtimeLauncher === 'node' &&
      baseAttachData.nodeVersion === base.nodeVersion &&
      baseAttachData.managedBy === 'shell',
    baseAttachData,
  );
  await waitLogAfter(ctx, markPrep, (line) => line.msg === 'window_loaded', 20_000, 'I base window_loaded');
  const baseIdentity = psIdentity(basePid);
  const baseRuntimeDir = runtimeDirOf(ctx, k1);
  const baseMarker = runtimeMarkerOf(ctx, k1);
  assertCheck(
    entry,
    'portable server runs from runtime/node/<nodeKey>/bin/node, not the App Electron binary',
    healthBase.body.runtimeLauncher === 'node' &&
      healthBase.body.runtimeBuildKey === base.buildKey &&
      healthBase.body.buildId === `desktop@${base.version}` &&
      Boolean(
        baseIdentity?.command.includes(`${ctx.home}/runtime/node/${base.nodeKey}/bin/node`) &&
          baseIdentity?.command.includes(`--import tsx`) &&
          baseIdentity?.command.includes(`${baseRuntimeDir}/server/src/index.ts`) &&
          !baseIdentity?.command.includes(`${ctx.appPath}/Contents/MacOS/Hermit`),
      ) &&
      baseMarker?.launcher === 'node' &&
      baseMarker?.nodeKey === base.nodeKey &&
      baseMarker?.nodeVersion === base.nodeVersion &&
      fs.realpathSync(path.join(ctx.home, 'runtime', 'current')) === fs.realpathSync(baseRuntimeDir) &&
      fs.realpathSync(path.join(ctx.home, 'runtime', 'node', 'current')) ===
        fs.realpathSync(path.join(ctx.home, 'runtime', 'node', base.nodeKey)) &&
      fs.existsSync(path.join(ctx.home, 'runtime', 'node', base.nodeKey, 'bin', 'node')),
    { health: healthBase.body, marker: baseMarker, command: baseIdentity?.command },
  );
  const prepEvents = readJsonl(desktopLogFile(ctx))
    .slice(markPrep)
    .filter((line) => line.msg === 'server_runtime_prepared' || line.msg === 'server_attach');
  assertCheck(
    entry,
    'runtime prepared/attach events carry no home path or owner token',
    prepEvents.length > 0 &&
      prepEvents.every((line) => {
        const serialized = JSON.stringify(line);
        return !serialized.includes(ctx.home) && !serialized.includes(ctx.token);
      }),
    prepEvents.slice(-4),
  );

  // 3) Replace the App while the node server runs: the old node server continues.
  const replacementVersion = '0.2.3';
  const replacementMarker = 'accept-i-replacement';
  const newSource = path.join(ctx.root, 'new-source', 'Hermit.app');
  await makeModifiedApp(APP_ARG, newSource, { version: replacementVersion, marker: replacementMarker });
  const markReplace = markLogs(ctx);
  const install = await runCommand(
    process.execPath,
    [INSTALL_SCRIPT, '--app-path', ctx.appPath, '--source', newSource],
    { env: isolatedEnv(ctx, 'i-install'), timeoutMs: 90_000 },
  );
  assertCheck(entry, 'isolated App replacement exits 0 while the node server runs', install.code === 0, {
    code: install.code,
    stdoutTail: redact(install.stdout, [ctx.token]).split('\n').slice(-8).join('\n'),
    stderrTail: redact(install.stderr, [ctx.token]).split('\n').slice(-6).join('\n'),
  });
  const healthAfterReplace = await fetchHealth(ctx.port, ctx.token);
  const identityAfterReplace = psIdentity(basePid);
  assertCheck(
    entry,
    'old node server pid/identity/launcher survive App replacement',
    healthAfterReplace.ok &&
      healthAfterReplace.body.pid === basePid &&
      healthAfterReplace.body.runtimeLauncher === 'node' &&
      identityAfterReplace?.lstart === baseIdentity?.lstart &&
      identityAfterReplace?.command === baseIdentity?.command,
    { health: healthAfterReplace.body, identity: identityAfterReplace },
  );
  const replaceAttach = await waitLogAfter(
    ctx,
    markReplace,
    (line) =>
      line.msg === 'server_attach' &&
      line.data?.mode === 'adopted' &&
      line.data?.serverPid === basePid &&
      line.data?.appVersion === replacementVersion,
    30_000,
    'I replaced App attach',
  );
  assertCheck(
    entry,
    'replaced App attaches the old node server with runtimeLauncher node',
    replaceAttach.at(-1)?.data?.runtimeLauncher === 'node' &&
      replaceAttach.at(-1)?.data?.nodeVersion === base.nodeVersion,
    replaceAttach.at(-1)?.data,
  );
  await waitLogAfter(ctx, markReplace, (line) => line.msg === 'window_loaded', 20_000, 'I replaced window_loaded');
  for (const pid of policy.shellPidsForPath(psRows(), ctx.appPath)) {
    rememberShell(ctx, pid);
    await stopShellProcess(ctx, pid);
  }
  const healthAfterReplaceShells = await fetchHealth(ctx.port, ctx.token);
  assertCheck(
    entry,
    'old node server stays alive after the replacement shell exits',
    healthAfterReplaceShells.ok &&
      healthAfterReplaceShells.body.pid === basePid &&
      psIdentity(basePid)?.command === baseIdentity?.command,
    healthAfterReplaceShells.body,
  );
  await stopServerCleanly(ctx, entry);
  await waitDead(basePid, 10_000);
}

function serviceLabelFor(home) {
  return `dev.hermitai.server.${createHash('sha256').update(path.resolve(home)).digest('hex').slice(0, 8)}`;
}

function formalLaunchAgentsSnapshot() {
  const dir = path.join(os.homedir(), 'Library', 'LaunchAgents');
  try {
    const entries = fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
    const formal = path.join(dir, 'dev.hermitai.server.plist');
    return {
      dirExists: fs.existsSync(dir),
      entries,
      formalExists: fs.existsSync(formal),
      formalHash: sha256OfFile(formal),
    };
  } catch {
    return { dirExists: false, entries: [], formalExists: false, formalHash: null };
  }
}

async function busyDisableDialogPolicy(ctx) {
  const script = path.join(ctx.root, 'policy-check.mts');
  const policyFile = path.join(repoRoot, 'desktop', 'electron', 'shellPolicy.ts');
  fs.writeFileSync(
    script,
    `import { serviceDisableDialogSpec } from ${JSON.stringify(policyFile)};\n` +
      `const spec = serviceDisableDialogSpec({ serviceManaged: true, serverRunning: true, counts: { activeRuns: 2, activeTasks: 1, activeTerminals: 0 } });\n` +
      `process.stdout.write(JSON.stringify({ message: spec.message, detail: spec.detail, buttons: spec.buttons, defaultId: spec.defaultId, cancelId: spec.cancelId, confirmIndex: spec.confirmIndex }));\n`,
  );
  const result = await runCommand(
    process.execPath,
    [path.join(SERVER_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), script],
    { env: isolatedEnv(ctx, 'k-policy'), cwd: SERVER_ROOT, timeoutMs: 30_000 },
  );
  if (result.code !== 0) throw new Error(`policy-check failed: ${result.stderr || result.stdout}`);
  return JSON.parse(result.stdout);
}

async function runJ(ctx, entry) {
  const k2 = await ensureVariantApp('K2');
  const kold = await ensureVariantApp('Kold');
  const k2Path = variantAppInContext(ctx, k2);
  const koldPath = variantAppInContext(ctx, kold);
  const cliEnv = isolatedEnv(ctx, 'j-cleanup', { HERMIT_RUNTIME_GC_GRACE_MS: '0' });
  const koldDir = runtimeDirOf(ctx, kold);
  const k2Dir = runtimeDirOf(ctx, k2);
  const koldLeaf = path.basename(koldDir);
  const k2Leaf = path.basename(k2Dir);
  const upgradeFile = path.join(ctx.home, 'runtime', 'upgrade.json');

  // 0) Legacy Electron fixture starts as the active runtime.
  const markOld = markLogs(ctx);
  const debugOld = await freePort();
  const shellOld = spawnAppShell(ctx, { env: variantEnv(ctx, 'j-old'), debugPort: debugOld, appPath: koldPath });
  entry.evidence.shellOldPid = shellOld.pid;
  const healthOld = await waitHealth(ctx, 60_000, { label: 'J old electron health' });
  const oldPid = healthOld.body.pid;
  const oldIdentity = psIdentity(oldPid);
  const oldAttach = await waitLogAfter(
    ctx,
    markOld,
    (line) =>
      line.msg === 'server_attach' &&
      line.data?.mode === 'spawned' &&
      line.data?.serverPid === oldPid &&
      line.data?.runtimeLauncher === 'electron',
    25_000,
    'J old electron attach',
  );
  await waitLogAfter(ctx, markOld, (line) => line.msg === 'window_loaded', 20_000, 'J old electron window_loaded');
  const stateOld = await waitUntil(
    () => {
      const state = readUpgradeStateJson(ctx);
      return state?.active?.buildKey === kold.buildKey ? state : undefined;
    },
    25_000,
    'J old electron active state',
    200,
  );
  assertCheck(
    entry,
    'J old Electron fixture starts as active Electron runtime',
    healthOld.body.runtimeLauncher === 'electron' &&
      healthOld.body.runtimeBuildKey === kold.buildKey &&
      healthOld.body.buildId === kold.buildId &&
      oldAttach[0]?.data?.runtimeLauncher === 'electron' &&
      Boolean(oldIdentity?.command.includes(`${koldDir}/server/src/index.ts`)) &&
      !oldIdentity?.command.includes('/runtime/node/') &&
      stateOld.active?.runtimeDir === `runtime/${kold.runtimeDirName}`,
    { health: healthOld.body, command: oldIdentity?.command, active: stateOld.active },
  );

  // 1) GC dry-run while the old Electron runtime is active and running.
  const gcActiveDry = await runCliFor(ctx, cliEnv, ['cleanup', '--dry-run', '--json']);
  const activeDryEntry = gcEntry(gcActiveDry.json, 'build', koldLeaf);
  assertCheck(
    entry,
    'J GC dry-run protects active/running/current legacy Electron runtime',
    gcActiveDry.code === 0 &&
      gcActiveDry.json?.ok === true &&
      gcActiveDry.json?.dryRun === true &&
      gcActiveDry.json?.skipped === null &&
      Array.isArray(gcActiveDry.json?.plan?.builds) &&
      gcActiveDry.json.plan.builds.length === 0 &&
      activeDryEntry?.action === 'protected' &&
      ['upgrade_active', 'current_link', 'process_reference'].every((reason) =>
        activeDryEntry.reasons.includes(reason),
      ) &&
      fs.existsSync(koldDir),
    {
      exitCode: gcActiveDry.code,
      plan: gcActiveDry.json?.plan,
      entry: activeDryEntry,
      stderr: gcActiveDry.stderr.slice(-500),
    },
  );
  assertCheck(entry, 'J old Electron shell exits leaving its server alive', await stopShellProcess(ctx, shellOld.pid));
  const healthDetachedOld = await fetchHealth(ctx.port, ctx.token);
  assertCheck(
    entry,
    'J old Electron server keeps serving after its shell exits',
    healthDetachedOld.ok && healthDetachedOld.body.pid === oldPid,
  );

  // 2) K2 (portable shell) registers pending; broken K2 entry forces rollback to legacy Electron.
  const markK2 = markLogs(ctx);
  const debugK2 = await freePort();
  const shellK2 = spawnAppShell(ctx, { env: variantEnv(ctx, 'j-k2a'), debugPort: debugK2, appPath: k2Path });
  entry.evidence.shellK2Pid = shellK2.pid;
  const attachK2 = await waitLogAfter(
    ctx,
    markK2,
    (line) =>
      line.msg === 'server_attach' &&
      line.data?.mode === 'adopted' &&
      line.data?.serverPid === oldPid &&
      line.data?.runtimeLauncher === 'electron',
    30_000,
    'J K2 shell adopts old electron server',
  );
  assertCheck(entry, 'J K2 shell adopts the old Electron server', attachK2.length > 0, attachK2[0]?.data);
  await waitLogAfter(ctx, markK2, (line) => line.msg === 'window_loaded', 25_000, 'J K2 window_loaded');
  const pending = await waitVariantPending(ctx, k2, 45_000);
  assertCheck(
    entry,
    'J K2 registers pending against the legacy Electron active state',
    pending.state.active?.buildKey === kold.buildKey && pending.state.pending?.target?.buildKey === k2.buildKey,
    pending.state.pending,
  );
  const originalK2Entry = fs.readFileSync(runtimeEntryOf(ctx, k2), 'utf8');
  fs.writeFileSync(runtimeEntryOf(ctx, k2), 'process.exit(1);\n');
  const rolledState = await waitUntil(
    () => {
      const state = readUpgradeStateJson(ctx);
      if (
        state?.pending?.status === 'backoff' &&
        state.pending.attempts === 1 &&
        state.pending.lastAttempt?.result === 'rolled_back' &&
        state.pending.lastAttempt?.rolledBack === true &&
        state.pending.lastAttempt?.reason === 'exited'
      ) {
        return state;
      }
      return undefined;
    },
    60_000,
    'J rollback state',
    250,
  );
  const rolledHealth = await waitHealth(ctx, 30_000, { notPid: oldPid, label: 'J rollback health' });
  const rbPid = rolledHealth.body.pid;
  const rbIdentity = psIdentity(rbPid);
  entry.evidence.rollback = {
    oldPid,
    rbPid,
    state: rolledState,
    health: rolledHealth.body,
    command: rbIdentity?.command,
  };
  assertCheck(entry, 'J old Electron pid exits during failed switch', await waitDead(oldPid, 8000), { oldPid });
  assertCheck(
    entry,
    'J failed portable target rolls back by launching the old Electron layout with the K2 shell binary',
    rolledHealth.body.runtimeLauncher === 'electron' &&
      rolledHealth.body.runtimeBuildKey === kold.buildKey &&
      rolledHealth.body.buildId === kold.buildId &&
      Boolean(
        rbIdentity?.command.includes(`${koldDir}/server/src/index.ts`) &&
          rbIdentity?.command.includes(`${k2Path}/`) &&
          rbIdentity?.command.includes('Contents/MacOS/Hermit') &&
          !rbIdentity?.command.includes('/runtime/node/'),
      ) &&
      rolledState.active?.buildKey === kold.buildKey &&
      rolledState.active?.pid === rbPid &&
      rolledState.pending?.target?.buildKey === k2.buildKey,
    { health: rolledHealth.body, command: rbIdentity?.command, state: rolledState },
  );
  const failedEventsJ = readJsonl(desktopLogFile(ctx)).slice(markK2);
  const failedStartJ = failedEventsJ.find((line) => line.msg === 'server_upgrade_failed');
  const rolledLogJ = failedEventsJ.find((line) => line.msg === 'server_upgrade_rolled_back');
  assertCheck(
    entry,
    'J logs record cross-type start failure and rollback to the old Electron runtime',
    failedStartJ?.data?.phase === 'start' &&
      failedStartJ?.data?.reason === 'exited' &&
      failedStartJ?.data?.targetBuildKey === k2.buildKey &&
      failedStartJ?.data?.manual === false &&
      rolledLogJ?.data?.oldRuntimeBuildKey === kold.buildKey &&
      rolledLogJ?.data?.oldPid === oldPid &&
      rolledLogJ?.data?.newPid === rbPid,
    { failed: failedStartJ?.data, rolledBack: rolledLogJ?.data },
  );
  const uiRolled = await waitUntil(
    async () => {
      try {
        const ui = await readUiState(debugK2);
        return ui.hasToken && ui.prefsStatus === 200 && ui.marker === k2.uiMarker ? ui : undefined;
      } catch {
        return undefined;
      }
    },
    15_000,
    'J K2 shell UI usable after rollback',
    300,
  );
  assertCheck(entry, 'J K2 shell window stays usable after cross-type rollback', uiRolled.prefsStatus === 200, {
    marker: uiRolled.marker,
    appVersion: uiRolled.appVersion,
  });

  // 3) GC real cleanup with active Electron + pending K2 backoff: nothing removed.
  const gcProtected = await runCliFor(ctx, cliEnv, ['cleanup', '--json']);
  const gcKoldEntry = gcEntry(gcProtected.json, 'build', koldLeaf);
  const gcK2Entry = gcEntry(gcProtected.json, 'build', k2Leaf);
  assertCheck(
    entry,
    'J GC keeps active Electron runtime and backoff pending portable target',
    gcProtected.code === 0 &&
      gcProtected.json?.ok === true &&
      gcProtected.json?.dryRun === false &&
      gcProtected.json?.skipped === null &&
      gcProtected.json?.removed?.builds?.length === 0 &&
      gcProtected.json?.counts?.removedBuilds === 0 &&
      gcKoldEntry?.action === 'protected' &&
      ['upgrade_active', 'current_link', 'process_reference'].every((reason) => gcKoldEntry.reasons.includes(reason)) &&
      gcK2Entry?.action === 'protected' &&
      gcK2Entry.reasons.includes('upgrade_pending_backoff') &&
      fs.existsSync(koldDir) &&
      fs.existsSync(k2Dir),
    {
      exitCode: gcProtected.code,
      kold: gcKoldEntry,
      k2: gcK2Entry,
      removed: gcProtected.json?.removed,
      stderr: gcProtected.stderr.slice(-500),
    },
  );
  const healthAfterProtected = await fetchHealth(ctx.port, ctx.token);
  assertCheck(
    entry,
    'J GC leaves the rolled-back Electron server untouched',
    healthAfterProtected.ok && healthAfterProtected.body.pid === rbPid,
  );

  // 4) Synthesised paused/fallback state protects both fallback and pending paused target.
  assertCheck(
    entry,
    'J rollback shell exits leaving the rolled-back server alive',
    await stopShellProcess(ctx, shellK2.pid),
  );
  const savedStateRaw = fs.readFileSync(upgradeFile, 'utf8');
  try {
    const state = JSON.parse(savedStateRaw);
    const activeDescriptor = { ...state.active };
    delete activeDescriptor.pid;
    delete activeDescriptor.bootId;
    delete activeDescriptor.observedAt;
    const fallbackState = {
      ...state,
      pending: { ...state.pending, status: 'paused', fallback: activeDescriptor },
    };
    fs.writeFileSync(upgradeFile, `${JSON.stringify(fallbackState, null, 2)}\n`, { mode: 0o600 });
    const gcFallback = await runCliFor(ctx, cliEnv, ['cleanup', '--dry-run', '--json']);
    const fallbackOld = gcEntry(gcFallback.json, 'build', koldLeaf);
    const fallbackK2 = gcEntry(gcFallback.json, 'build', k2Leaf);
    assertCheck(
      entry,
      'J GC dry-run protects fallback runtime and paused pending target',
      gcFallback.code === 0 &&
        gcFallback.json?.ok === true &&
        gcFallback.json?.skipped === null &&
        fallbackOld?.action === 'protected' &&
        fallbackOld.reasons.includes('upgrade_fallback') &&
        fallbackOld.reasons.includes('upgrade_active') &&
        fallbackK2?.action === 'protected' &&
        fallbackK2.reasons.includes('upgrade_pending_paused') &&
        Array.isArray(gcFallback.json?.plan?.builds) &&
        gcFallback.json.plan.builds.length === 0,
      {
        state: fallbackState.pending,
        old: fallbackOld,
        k2: fallbackK2,
        exitCode: gcFallback.code,
        stderr: gcFallback.stderr.slice(-300),
      },
    );
    entry.evidence.fallbackProtection = {
      oldReasons: fallbackOld?.reasons ?? [],
      k2Reasons: fallbackK2?.reasons ?? [],
      plan: gcFallback.json?.plan,
    };
  } finally {
    fs.writeFileSync(upgradeFile, savedStateRaw, { mode: 0o600 });
  }

  // 5) Successful old Electron -> portable switch after repairing K2 and resetting pending.
  fs.writeFileSync(runtimeEntryOf(ctx, k2), originalK2Entry);
  const currentState = JSON.parse(fs.readFileSync(upgradeFile, 'utf8'));
  const resetPending = {
    ...currentState.pending,
    status: 'pending',
    attempts: 0,
    nextEligibleAt: new Date(Date.now() - 1000).toISOString(),
  };
  delete resetPending.lastAttempt;
  delete resetPending.fallback;
  fs.writeFileSync(
    upgradeFile,
    `${JSON.stringify({ ...currentState, active: currentState.active, pending: resetPending }, null, 2)}\n`,
    { mode: 0o600 },
  );
  const markSwitch = markLogs(ctx);
  const debugSwitch = await freePort();
  const shellSwitch = spawnAppShell(ctx, { env: variantEnv(ctx, 'j-k2b'), debugPort: debugSwitch, appPath: k2Path });
  entry.evidence.shellSwitchPid = shellSwitch.pid;
  const switchedHealth = await waitUntil(
    async () => {
      const token = readToken(ctx.home) || ctx.token;
      const health = await fetchHealth(ctx.port, token, 1500);
      if (
        health.ok &&
        health.body?.pid !== rbPid &&
        health.body?.runtimeBuildKey === k2.buildKey &&
        health.body?.buildId === k2.buildId
      ) {
        ctx.token = token;
        ctx.tokens.add(token);
        return health;
      }
      return undefined;
    },
    90_000,
    'J portable switch health',
    300,
  );
  const newPid = switchedHealth.body.pid;
  recordServer(ctx, newPid, ctx.home);
  await waitDead(rbPid, 10_000);
  const switchedState = await waitUntil(
    () => {
      const state = readUpgradeStateJson(ctx);
      return state?.active?.buildKey === k2.buildKey && state?.pending === null ? state : undefined;
    },
    15_000,
    'J switched state',
    200,
  );
  const newIdentity = psIdentity(newPid);
  const completedJ = await waitLogAfter(
    ctx,
    markSwitch,
    (line) =>
      line.msg === 'server_upgrade_completed' &&
      line.data?.targetBuildKey === k2.buildKey &&
      line.data?.oldPid === rbPid &&
      line.data?.newPid === newPid,
    20_000,
    'J switch completed log',
  );
  const spawnedAttachJ = await waitLogAfter(
    ctx,
    markSwitch,
    (line) =>
      line.msg === 'server_attach' &&
      line.data?.mode === 'spawned' &&
      line.data?.serverPid === newPid &&
      line.data?.runtimeLauncher === 'node',
    20_000,
    'J switch spawned node attach',
  );
  assertCheck(
    entry,
    'J successful switch starts the portable node server and exits the old Electron server',
    switchedHealth.body.runtimeLauncher === 'node' &&
      Boolean(
        newIdentity?.command.includes(`${ctx.home}/runtime/node/${k2.nodeKey}/bin/node`) &&
          newIdentity?.command.includes(`${k2Dir}/server/src/index.ts`) &&
          !newIdentity?.command.includes(`${ctx.appPath}/Contents/MacOS/Hermit`),
      ) &&
      switchedState.active?.pid === newPid &&
      fs.realpathSync(path.join(ctx.home, 'runtime', 'current')) === fs.realpathSync(k2Dir) &&
      fs.realpathSync(path.join(ctx.home, 'runtime', 'node', 'current')) ===
        fs.realpathSync(path.join(ctx.home, 'runtime', 'node', k2.nodeKey)) &&
      completedJ.length > 0 &&
      spawnedAttachJ.length > 0,
    {
      health: switchedHealth.body,
      command: newIdentity?.command,
      state: switchedState.active,
      completed: completedJ[0]?.data,
      attach: spawnedAttachJ[0]?.data,
    },
  );
  const uiSwitched = await waitUntil(
    async () => {
      try {
        const ui = await readUiState(debugSwitch);
        return ui.hasToken && ui.prefsStatus === 200 && ui.marker === k2.uiMarker ? ui : undefined;
      } catch {
        return undefined;
      }
    },
    15_000,
    'J K2 shell UI after switch',
    300,
  );
  snapshotUpgradeState(ctx, entry, 'J-switched');
  entry.evidence.switch = {
    oldPid: rbPid,
    newPid,
    state: switchedState,
    health: switchedHealth.body,
    command: newIdentity?.command,
    uiMarker: uiSwitched.marker,
  };

  // 6) GC after successful switch removes the old Electron build once outside grace.
  const markCleanup = markLogs(ctx);
  const gcDry = await runCliFor(ctx, cliEnv, ['cleanup', '--dry-run', '--json']);
  const dryOldEntry = gcEntry(gcDry.json, 'build', koldLeaf);
  const dryK2Entry = gcEntry(gcDry.json, 'build', k2Leaf);
  const dryNodeEntry = gcEntry(gcDry.json, 'node', `node/${k2.nodeKey}`);
  const dryDepsEntry = gcEntry(gcDry.json, 'deps', `deps/${k2.depsKey}`);
  assertCheck(
    entry,
    'J GC dry-run plans only the old Electron build and protects active build, node and deps',
    gcDry.code === 0 &&
      gcDry.json?.ok === true &&
      gcDry.json?.dryRun === true &&
      Array.isArray(gcDry.json?.plan?.builds) &&
      gcDry.json.plan.builds.includes(koldLeaf) &&
      !gcDry.json.plan.builds.includes(k2Leaf) &&
      dryOldEntry?.action === 'remove' &&
      dryK2Entry?.action === 'protected' &&
      ['upgrade_active', 'current_link', 'process_reference'].every((reason) => dryK2Entry.reasons.includes(reason)) &&
      dryNodeEntry?.action === 'protected' &&
      ['node_current_link', 'referenced', 'process_reference'].every((reason) =>
        dryNodeEntry.reasons.includes(reason),
      ) &&
      dryDepsEntry?.action === 'protected' &&
      dryDepsEntry.reasons.includes('referenced') &&
      fs.existsSync(koldDir),
    {
      exitCode: gcDry.code,
      plan: gcDry.json?.plan,
      old: dryOldEntry,
      k2: dryK2Entry,
      node: dryNodeEntry,
      deps: dryDepsEntry,
      stderr: gcDry.stderr.slice(-300),
    },
  );
  const gcReal = await runCliFor(ctx, cliEnv, ['cleanup', '--json']);
  assertCheck(
    entry,
    'J GC real cleanup removes the old Electron build only',
    gcReal.code === 0 &&
      gcReal.json?.ok === true &&
      gcReal.json?.dryRun === false &&
      gcReal.json?.skipped === null &&
      gcReal.json?.removed?.builds?.includes(koldLeaf) &&
      gcReal.json?.removed?.deps?.length === 0 &&
      gcReal.json?.removed?.nodes?.length === 0 &&
      gcReal.json?.counts?.removedBuilds === 1 &&
      gcReal.json?.freedBytes > 0 &&
      !fs.existsSync(koldDir) &&
      fs.existsSync(k2Dir) &&
      fs.existsSync(path.join(ctx.home, 'runtime', 'node', k2.nodeKey)) &&
      fs.existsSync(path.join(ctx.home, 'runtime', 'deps', k2.depsKey)) &&
      fs.realpathSync(path.join(ctx.home, 'runtime', 'current')) === fs.realpathSync(k2Dir) &&
      fs.existsSync(koldPath),
    {
      exitCode: gcReal.code,
      removed: gcReal.json?.removed,
      counts: gcReal.json?.counts,
      freedBytes: gcReal.json?.freedBytes,
      koldExists: fs.existsSync(koldDir),
      k2Exists: fs.existsSync(k2Dir),
      stderr: gcReal.stderr.slice(-300),
    },
  );
  const healthAfterGc = await fetchHealth(ctx.port, ctx.token);
  const gcEvents = readJsonl(desktopLogFile(ctx))
    .slice(markCleanup)
    .filter((line) => String(line.msg ?? '').startsWith('runtime_gc_'));
  const cliGcEvents = gcEvents.filter((line) => line.data?.trigger === 'cli');
  const gcStartedLog = cliGcEvents.find((line) => line.msg === 'runtime_gc_started');
  const gcCompletedLog = cliGcEvents.find(
    (line) => line.msg === 'runtime_gc_completed' && line.data?.removedBuilds === 1,
  );
  assertCheck(
    entry,
    'J running server and UI survive GC, and GC logs carry no home/token',
    healthAfterGc.ok &&
      healthAfterGc.body.pid === newPid &&
      healthAfterGc.body.bootId === switchedHealth.body.bootId &&
      gcStartedLog?.data?.trigger === 'cli' &&
      gcCompletedLog?.data?.trigger === 'cli' &&
      gcCompletedLog?.data?.removedBuilds === 1 &&
      gcEvents.length > 0 &&
      gcEvents.every((line) => {
        const serialized = JSON.stringify(line);
        return !serialized.includes(ctx.home) && !serialized.includes(ctx.token);
      }) &&
      (await apiRequest(ctx.port, ctx.token, '/api/preferences')).status === 200,
    {
      health: healthAfterGc.body,
      started: gcStartedLog?.data,
      completed: gcCompletedLog?.data,
      triggers: gcEvents.map((line) => `${line.msg}:${line.data?.trigger ?? ''}`),
    },
  );
  entry.evidence.cleanup = {
    dryPlan: gcDry.json?.plan,
    removed: gcReal.json?.removed,
    counts: gcReal.json?.counts,
    freedBytes: gcReal.json?.freedBytes,
    events: gcEvents,
  };
  await stopServerCleanly(ctx, entry);
  await stopShellProcess(ctx, shellSwitch.pid);
}

async function runK(ctx, entry) {
  const k1 = acceptanceVariants().K1;
  const k2 = await ensureVariantApp('K2');
  const k2Path = variantAppInContext(ctx, k2);
  const fake = setupFakeLaunchd(ctx, 'k');
  const cliEnv = isolatedEnv(ctx, 'k-cli', fake.env);
  const shellEnv = (name) => variantEnv(ctx, name, fake.env);
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const label = serviceLabelFor(ctx.home);
  const plistPath = path.join(fake.launchAgentsDir, `${label}.plist`);
  const formalBefore = formalLaunchAgentsSnapshot();
  assertCheck(
    entry,
    'K isolated service label carries the home hash and differs from the formal label',
    label !== 'dev.hermitai.server' &&
      /^dev\.hermitai\.server\.[0-9a-f]{8}$/.test(label) &&
      label === `dev.hermitai.server.${createHash('sha256').update(path.resolve(ctx.home)).digest('hex').slice(0, 8)}`,
    { label },
  );

  // 1) Base shell starts a node server managed by the shell.
  const mark1 = markLogs(ctx);
  const debug1 = await freePort();
  const shell1 = spawnAppShell(ctx, { env: shellEnv('k1'), debugPort: debug1 });
  entry.evidence.shell1Pid = shell1.pid;
  const health1 = await waitHealth(ctx, 90_000, { label: 'K shell1 health' });
  const pid1 = health1.body.pid;
  const bootId1 = health1.body.bootId;
  await waitLogAfter(
    ctx,
    mark1,
    (line) =>
      line.msg === 'server_attach' &&
      line.data?.mode === 'spawned' &&
      line.data?.managedBy === 'shell' &&
      line.data?.serverPid === pid1 &&
      line.data?.runtimeLauncher === 'node',
    30_000,
    'K shell1 attach',
  );
  await waitLogAfter(ctx, mark1, (line) => line.msg === 'window_loaded', 20_000, 'K shell1 window_loaded');
  assertCheck(
    entry,
    'K shell-managed server runs from the prepared portable node runtime',
    health1.body.runtimeLauncher === 'node' &&
      health1.body.runtimeBuildKey === k1.buildKey &&
      health1.body.buildId === `desktop@${k1.version}` &&
      fs.realpathSync(path.join(ctx.home, 'runtime', 'current')) === fs.realpathSync(runtimeDirOf(ctx, k1)),
    health1.body,
  );

  const statusInitial = await runCliFor(ctx, cliEnv, ['service', 'status', '--json']);
  assertCheck(
    entry,
    'K service status before install is not_installed with the hashed isolated label',
    statusInitial.code === 0 &&
      statusInitial.json?.ok === true &&
      statusInitial.json?.state === 'not_installed' &&
      statusInitial.json?.kind === 'launchd' &&
      statusInitial.json?.label === label &&
      statusInitial.json?.managedRunning === false &&
      statusInitial.json?.serverRunning === true &&
      statusInitial.json?.serverPid === pid1 &&
      statusInitial.json?.serviceManaged === false &&
      statusInitial.json?.handoverDeferred === false &&
      !fs.existsSync(plistPath),
    { exitCode: statusInitial.code, json: statusInitial.json, stderr: statusInitial.stderr.slice(-300) },
  );

  // 2) Redundant service-managed invocation while an instance is live: B1 zero side effects.
  const ownerBeforeB1 = snapshotHomeFiles(ctx.home, OWNER_FILE_SNAPSHOT);
  const logsBeforeB1 = snapshotAppendOnlyLogs(ctx.home);
  const serviceLogPath = path.join(ctx.home, 'logs', 'service.log');
  const b1Env = {
    ...cliEnv,
    PORT: String(ctx.port),
    HOST: '::',
    HERMIT_STATE_DIR: ctx.home,
    HERMIT_CONFIG_FILE: path.join(ctx.home, 'config.json'),
    HERMIT_OWNER: 'cli',
    HERMIT_KEEP_AWAKE: '0',
    HERMIT_SERVICE_MANAGED: '1',
    HERMIT_LOG_FILE: path.join(ctx.home, 'logs', 'server.log'),
  };
  const b1Run = await runCommand(process.execPath, ['--import', 'tsx', path.join(SERVER_ROOT, 'src', 'index.ts')], {
    env: b1Env,
    cwd: SERVER_ROOT,
    timeoutMs: 20_000,
  });
  const b1Event = parseJsonOutput(b1Run.stderr);
  const ownerAfterB1 = snapshotHomeFiles(ctx.home, OWNER_FILE_SNAPSHOT);
  const logsAfterB1 = snapshotAppendOnlyLogs(ctx.home);
  const logsAppendOnlyB1 =
    logsAfterB1['logs/server.log'].startsWith(logsBeforeB1['logs/server.log']) &&
    logsAfterB1['logs/server.jsonl'].startsWith(logsBeforeB1['logs/server.jsonl']) &&
    !logsAfterB1['logs/server.log'].includes('server_service_skipped_busy') &&
    !logsAfterB1['logs/server.jsonl'].includes('server_service_skipped_busy');
  const serviceLogText = fs.existsSync(serviceLogPath) ? fs.readFileSync(serviceLogPath, 'utf8') : '';
  const healthAfterB1 = await fetchHealth(ctx.port, ctx.token);
  assertCheck(
    entry,
    'K B1 service-managed second invocation exits 0 with structured busy event and leaves owner files untouched',
    b1Run.code === 0 &&
      b1Run.signal === null &&
      b1Event?.event === 'server_service_skipped_busy' &&
      typeof b1Event?.reason === 'string' &&
      b1Event.reason.length > 0 &&
      typeof b1Event?.ts === 'string' &&
      typeof b1Event?.pid === 'number' &&
      JSON.stringify(ownerAfterB1) === JSON.stringify(ownerBeforeB1) &&
      ownerAfterB1['server.stop.json'] === null &&
      logsAppendOnlyB1 &&
      serviceLogText.includes('server_service_skipped_busy') &&
      !serviceLogText.includes(ctx.token) &&
      healthAfterB1.ok &&
      healthAfterB1.body.pid === pid1 &&
      healthAfterB1.body.bootId === bootId1,
    {
      code: b1Run.code,
      signal: b1Run.signal,
      stderrTail: b1Run.stderr.slice(-500),
      event: b1Event,
      ownerUnchanged: JSON.stringify(ownerAfterB1) === JSON.stringify(ownerBeforeB1),
      ownerChanged: Object.keys(ownerBeforeB1).filter((key) => ownerBeforeB1[key] !== ownerAfterB1[key]),
      logsAppendOnlyB1,
      serviceLogFound: serviceLogText.includes('server_service_skipped_busy'),
    },
  );
  entry.evidence.b1 = {
    code: b1Run.code,
    event: b1Event,
    ownerUnchanged: JSON.stringify(ownerAfterB1) === JSON.stringify(ownerBeforeB1),
    logsAppendOnly: logsAppendOnlyB1,
  };

  // 3) Install service while a shell-managed server is running: deferred handover, no interruption.
  const markInstall = markLogs(ctx);
  const ownerBeforeInstall = snapshotHomeFiles(ctx.home, OWNER_FILE_SNAPSHOT);
  const fakeMarkInstall = fake.events().length;
  const serviceInstall = await runCliFor(ctx, cliEnv, ['service', 'install', '--json']);
  const installEvents = fake.events().slice(fakeMarkInstall);
  const healthAfterInstall = await fetchHealth(ctx.port, ctx.token);
  const ownerAfterInstall = snapshotHomeFiles(ctx.home, OWNER_FILE_SNAPSHOT);
  const plistText = fs.existsSync(plistPath) ? fs.readFileSync(plistPath, 'utf8') : '';
  const plistMode = fs.existsSync(plistPath) ? fs.statSync(plistPath).mode & 0o777 : null;
  const installLogEvents = readJsonl(desktopLogFile(ctx)).slice(markInstall);
  const serviceEventsInstall = installLogEvents.filter((line) => String(line.msg ?? '').startsWith('service_'));
  const handoverEvent = installLogEvents.find((line) => line.msg === 'service_handover_deferred');
  const installedEvent = installLogEvents.find((line) => line.msg === 'service_installed');
  const cliInstallEvent = installLogEvents.find(
    (line) => line.msg === 'cli_command' && line.data?.command === 'service' && line.data?.ok === true,
  );
  assertCheck(
    entry,
    'K service install while server is running succeeds with deferred handover and no owner-file changes',
    serviceInstall.code === 0 &&
      serviceInstall.json?.ok === true &&
      serviceInstall.json?.action === 'install' &&
      serviceInstall.json?.state === 'installed_enabled' &&
      serviceInstall.json?.kind === 'launchd' &&
      serviceInstall.json?.label === label &&
      serviceInstall.json?.serverRunning === true &&
      serviceInstall.json?.changed === true &&
      serviceInstall.json?.handoverDeferred === true &&
      serviceInstall.json?.managedRunning === false &&
      JSON.stringify(ownerAfterInstall) === JSON.stringify(ownerBeforeInstall) &&
      ownerAfterInstall['server.stop.json'] === null &&
      healthAfterInstall.ok &&
      healthAfterInstall.body.pid === pid1 &&
      healthAfterInstall.body.bootId === bootId1 &&
      handoverEvent?.data?.reason === 'server_running' &&
      installedEvent?.data?.handover === 'deferred' &&
      Boolean(cliInstallEvent) &&
      serviceEventsInstall.length > 0 &&
      serviceEventsInstall.every((line) => {
        const serialized = JSON.stringify(line);
        return !serialized.includes(ctx.home) && !serialized.includes(ctx.token);
      }),
    {
      exitCode: serviceInstall.code,
      json: serviceInstall.json,
      stderr: serviceInstall.stderr.slice(-400),
      ownerUnchanged: JSON.stringify(ownerAfterInstall) === JSON.stringify(ownerBeforeInstall),
      handover: handoverEvent?.data,
      installed: installedEvent?.data,
    },
  );
  assertCheck(
    entry,
    'K fake launchd received bootstrap then enable and plist is 0600 with stable paths/env and no token',
    fs.existsSync(plistPath) &&
      plistMode === 0o600 &&
      plistText.includes(label) &&
      plistText.includes('HERMIT_SERVICE_MANAGED') &&
      plistText.includes(path.join(ctx.home, 'runtime', 'current', 'server', 'src', 'index.ts')) &&
      plistText.includes(path.join(ctx.home, 'runtime', 'node', 'current', 'bin', 'node')) &&
      plistText.includes(path.join(ctx.home, 'logs', 'service.out.log')) &&
      plistText.includes(path.join(ctx.home, 'logs', 'service.err.log')) &&
      plistText.includes(ctx.claudeDir) &&
      plistText.includes(ctx.codexDir) &&
      plistText.includes('<integer>10</integer>') &&
      plistText.includes('<false/>') &&
      !plistText.includes(ctx.token) &&
      installEvents.some((event) => event.cmd === 'bootstrap' && event.label === label) &&
      installEvents.some((event) => event.cmd === 'enable' && event.label === label) &&
      installEvents.findIndex((event) => event.cmd === 'bootstrap') <
        installEvents.findIndex((event) => event.cmd === 'enable'),
    {
      plistMode,
      plistExists: fs.existsSync(plistPath),
      tokenInPlist: Boolean(plistText.includes(ctx.token)),
      commands: installEvents.map((event) => event.cmd),
    },
  );
  const statusHandover = await runCliFor(ctx, cliEnv, ['service', 'status', '--json']);
  assertCheck(
    entry,
    'K service status after deferred install reports loaded idle job and deferred handover',
    statusHandover.code === 0 &&
      statusHandover.json?.ok === true &&
      statusHandover.json?.state === 'installed_enabled' &&
      statusHandover.json?.kind === 'launchd' &&
      statusHandover.json?.label === label &&
      statusHandover.json?.managedRunning === false &&
      statusHandover.json?.serverRunning === true &&
      statusHandover.json?.serverPid === pid1 &&
      statusHandover.json?.serviceManaged === false &&
      statusHandover.json?.handoverDeferred === true &&
      statusHandover.json?.lastResult === '0',
    statusHandover.json,
  );
  entry.evidence.install = {
    status: serviceInstall.json,
    statusAfter: statusHandover.json,
    handoverEvent: handoverEvent?.data,
    installedEvent: installedEvent?.data,
  };

  // 4) Close the shell, reopen another shell: adopts the shell-managed server with deferred handover.
  assertCheck(entry, 'K shell1 exits leaving the shell-managed server alive', await stopShellProcess(ctx, shell1.pid));
  const mark2 = markLogs(ctx);
  const debug2 = await freePort();
  const shell2 = spawnAppShell(ctx, { env: shellEnv('k2'), debugPort: debug2 });
  const health2 = await waitHealth(ctx, 45_000, { expectedPid: pid1, label: 'K shell2 adopted health' });
  const handoverAttach = await waitLogAfter(
    ctx,
    mark2,
    (line) => line.msg === 'service_handover_deferred' && line.data?.reason === 'server_running',
    20_000,
    'K attach handover deferred log',
  );
  const attach2 = await waitLogAfter(
    ctx,
    mark2,
    (line) =>
      line.msg === 'server_attach' &&
      line.data?.mode === 'adopted' &&
      line.data?.serverPid === pid1 &&
      line.data?.managedBy === 'shell' &&
      line.data?.runtimeLauncher === 'node' &&
      line.data?.appVersion === k1.version,
    20_000,
    'K shell2 adopted attach',
  );
  await waitLogAfter(ctx, mark2, (line) => line.msg === 'window_loaded', 20_000, 'K shell2 window_loaded');
  assertCheck(
    entry,
    'K reopened shell adopts the running server as shell-managed and logs deferred service handover',
    health2.body.pid === pid1 &&
      handoverAttach.length > 0 &&
      attach2.length > 0 &&
      attach2[0]?.data?.runtimeLauncher === 'node',
    { attach: attach2[0]?.data, handover: handoverAttach[0]?.data },
  );
  assertCheck(entry, 'K shell2 exits cleanly', await stopShellProcess(ctx, shell2.pid));

  const stopShellServer = await runCliFor(ctx, cliEnv, ['stop', '--json']);
  assertCheck(
    entry,
    'K CLI stop stops the shell-managed server while the service job stays idle',
    stopShellServer.code === 0 &&
      stopShellServer.json?.ok === true &&
      stopShellServer.json?.stopped === true &&
      (await waitDead(pid1, 10_000)),
    { exitCode: stopShellServer.code, json: stopShellServer.json },
  );
  await waitUntil(
    async () => ((await fetchHealth(ctx.port, ctx.token, 1200)).ok ? undefined : true),
    10_000,
    'K health down after stop',
  );

  // 5) Shell start with service enabled starts the server through the fake launchd watcher.
  const markSvcStart = markLogs(ctx);
  const fakeMarkStart = fake.events().length;
  const debug3 = await freePort();
  const shell3 = spawnAppShell(ctx, { env: shellEnv('k3'), debugPort: debug3 });
  const health3 = await waitHealth(ctx, 90_000, { notPid: pid1, label: 'K service start health' });
  const pidSvc = health3.body.pid;
  recordServer(ctx, pidSvc, ctx.home);
  const svcStartReq = await waitLogAfter(
    ctx,
    markSvcStart,
    (line) =>
      line.msg === 'service_start_requested' &&
      line.data?.kind === 'launchd' &&
      line.data?.targetBuildKey === k1.buildKey,
    25_000,
    'K service_start_requested',
  );
  const svcAttach = await waitLogAfter(
    ctx,
    markSvcStart,
    (line) =>
      line.msg === 'server_attach' &&
      line.data?.mode === 'spawned' &&
      line.data?.managedBy === 'service' &&
      line.data?.serverPid === pidSvc &&
      line.data?.runtimeLauncher === 'node',
    25_000,
    'K service spawned attach',
  );
  await waitLogAfter(ctx, markSvcStart, (line) => line.msg === 'window_loaded', 20_000, 'K shell3 window_loaded');
  const svcIdentity = psIdentity(pidSvc);
  const svcJob = await waitUntil(
    () => {
      const job = fake.job(label);
      return job?.running === true && job.pid === pidSvc ? job : undefined;
    },
    15_000,
    'K fake job running',
    150,
  );
  const startEvents = fake.events().slice(fakeMarkStart);
  assertCheck(
    entry,
    'K shell start launches the node server via fake launchd and records managedBy service',
    health3.body.runtimeLauncher === 'node' &&
      health3.body.runtimeBuildKey === k1.buildKey &&
      health3.body.buildId === `desktop@${k1.version}` &&
      svcStartReq.length > 0 &&
      svcAttach.length > 0 &&
      Boolean(
        svcIdentity?.command.includes(`${ctx.home}/runtime/node/current/bin/node`) &&
          svcIdentity?.command.includes(`${ctx.home}/runtime/current/server/src/index.ts`) &&
          svcIdentity?.command.includes('--import tsx') &&
          !svcIdentity?.command.includes(`${ctx.appPath}/Contents/MacOS/Hermit`),
      ) &&
      fs.realpathSync(path.join(ctx.home, 'runtime', 'current')) === fs.realpathSync(runtimeDirOf(ctx, k1)) &&
      fs.realpathSync(path.join(ctx.home, 'runtime', 'node', 'current')) ===
        fs.realpathSync(path.join(ctx.home, 'runtime', 'node', k1.nodeKey)) &&
      svcJob.loaded === true &&
      svcJob.plistPath === plistPath &&
      alive(svcJob.watcherPid) &&
      startEvents.some((event) => event.cmd === 'kickstart' && event.label === label),
    {
      health: health3.body,
      command: svcIdentity?.command,
      startRequested: svcStartReq[0]?.data,
      attach: svcAttach[0]?.data,
      job: svcJob,
      commands: startEvents.map((event) => event.cmd),
    },
  );
  const statusService = await runCliFor(ctx, cliEnv, ['service', 'status', '--json']);
  assertCheck(
    entry,
    'K service status reports the node server as managedRunning and serviceManaged',
    statusService.code === 0 &&
      statusService.json?.ok === true &&
      statusService.json?.state === 'installed_enabled' &&
      statusService.json?.managedRunning === true &&
      statusService.json?.pid === pidSvc &&
      statusService.json?.serverRunning === true &&
      statusService.json?.serverPid === pidSvc &&
      statusService.json?.serviceManaged === true &&
      statusService.json?.handoverDeferred === false,
    statusService.json,
  );
  entry.evidence.serviceStart = {
    pid: pidSvc,
    health: health3.body,
    attach: svcAttach[0]?.data,
    status: statusService.json,
    job: { loaded: svcJob.loaded, running: svcJob.running, pid: svcJob.pid },
  };
  assertCheck(
    entry,
    'K shell3 exits leaving the service-managed server running',
    await stopShellProcess(ctx, shell3.pid),
  );
  const healthAfterShell3Exit = await fetchHealth(ctx.port, ctx.token);
  assertCheck(
    entry,
    'K service-managed server survives shell exit',
    healthAfterShell3Exit.ok && healthAfterShell3Exit.body.pid === pidSvc,
  );

  // 6) K2 shell adopts the managed server and switches it through the fake service manager.
  const markSwitch = markLogs(ctx);
  const fakeMarkSwitch = fake.events().length;
  const debug4 = await freePort();
  const shell4 = spawnAppShell(ctx, { env: shellEnv('k4'), debugPort: debug4, appPath: k2Path });
  entry.evidence.shell4Pid = shell4.pid;
  const attachBeforeSwitch = await waitLogAfter(
    ctx,
    markSwitch,
    (line) =>
      line.msg === 'server_attach' &&
      line.data?.mode === 'adopted' &&
      line.data?.managedBy === 'service' &&
      line.data?.serverPid === pidSvc &&
      line.data?.runtimeLauncher === 'node',
    30_000,
    'K K2 shell adopts service-managed server',
  );
  assertCheck(
    entry,
    'K K2 shell adopts the existing service-managed server',
    attachBeforeSwitch.length > 0,
    attachBeforeSwitch[0]?.data,
  );
  const switchedHealth = await waitUntil(
    async () => {
      const token = readToken(ctx.home) || ctx.token;
      const health = await fetchHealth(ctx.port, token, 1500);
      if (
        health.ok &&
        health.body?.pid !== pidSvc &&
        health.body?.runtimeBuildKey === k2.buildKey &&
        health.body?.buildId === k2.buildId
      ) {
        ctx.token = token;
        ctx.tokens.add(token);
        return health;
      }
      return undefined;
    },
    90_000,
    'K K2 switch health',
    300,
  );
  const pidK2 = switchedHealth.body.pid;
  recordServer(ctx, pidK2, ctx.home);
  await waitDead(pidSvc, 10_000);
  const switchState = await waitUntil(
    () => {
      const state = readUpgradeStateJson(ctx);
      return state?.active?.buildKey === k2.buildKey && state?.pending === null ? state : undefined;
    },
    20_000,
    'K switched state',
    200,
  );
  const k2StartReq = await waitLogAfter(
    ctx,
    markSwitch,
    (line) =>
      line.msg === 'service_start_requested' &&
      line.data?.kind === 'launchd' &&
      line.data?.targetBuildKey === k2.buildKey,
    20_000,
    'K K2 service_start_requested',
  );
  const k2Completed = await waitLogAfter(
    ctx,
    markSwitch,
    (line) =>
      line.msg === 'server_upgrade_completed' &&
      line.data?.targetBuildKey === k2.buildKey &&
      line.data?.oldPid === pidSvc &&
      line.data?.newPid === pidK2,
    20_000,
    'K K2 upgrade completed',
  );
  const k2Attach = await waitLogAfter(
    ctx,
    markSwitch,
    (line) =>
      line.msg === 'server_attach' &&
      line.data?.mode === 'spawned' &&
      line.data?.managedBy === 'service' &&
      line.data?.serverPid === pidK2 &&
      line.data?.runtimeLauncher === 'node',
    20_000,
    'K K2 service spawned attach',
  );
  const k2Job = await waitUntil(
    () => {
      const job = fake.job(label);
      return job?.running === true && job.pid === pidK2 ? job : undefined;
    },
    15_000,
    'K fake job running K2',
    150,
  );
  const switchEvents = fake.events().slice(fakeMarkSwitch);
  assertCheck(
    entry,
    'K K2 switch restarts the server through the service manager with portable node runtime',
    switchedHealth.body.runtimeLauncher === 'node' &&
      switchState.active?.pid === pidK2 &&
      k2StartReq.length > 0 &&
      k2Completed.length > 0 &&
      k2Attach.length > 0 &&
      fs.realpathSync(path.join(ctx.home, 'runtime', 'current')) === fs.realpathSync(runtimeDirOf(ctx, k2)) &&
      fs.realpathSync(path.join(ctx.home, 'runtime', 'node', 'current')) ===
        fs.realpathSync(path.join(ctx.home, 'runtime', 'node', k2.nodeKey)) &&
      k2Job.plistPath === plistPath &&
      alive(k2Job.watcherPid) &&
      switchEvents.some((event) => event.cmd === 'kickstart' && event.label === label),
    {
      health: switchedHealth.body,
      state: switchState.active,
      startRequested: k2StartReq[0]?.data,
      completed: k2Completed[0]?.data,
      attach: k2Attach[0]?.data,
      job: k2Job,
      commands: switchEvents.map((event) => event.cmd),
    },
  );
  const statusK2 = await runCliFor(ctx, cliEnv, ['service', 'status', '--json']);
  assertCheck(
    entry,
    'K service status reports the K2 node server managed by the fake service job',
    statusK2.code === 0 &&
      statusK2.json?.ok === true &&
      statusK2.json?.state === 'installed_enabled' &&
      statusK2.json?.managedRunning === true &&
      statusK2.json?.pid === pidK2 &&
      statusK2.json?.serverPid === pidK2 &&
      statusK2.json?.serviceManaged === true,
    statusK2.json,
  );
  const uiK2 = await waitUntil(
    async () => {
      try {
        const ui = await readUiState(debug4);
        return ui.hasToken && ui.prefsStatus === 200 && ui.marker === k2.uiMarker ? ui : undefined;
      } catch {
        return undefined;
      }
    },
    15_000,
    'K shell4 UI after switch',
    300,
  );
  entry.evidence.switch = {
    oldPid: pidSvc,
    newPid: pidK2,
    health: switchedHealth.body,
    status: statusK2.json,
    uiMarker: uiK2.marker,
  };

  // 7) Explicit stop while service-managed stays stopped and is not restarted.
  const markStop = markLogs(ctx);
  const fakeSpawnedBeforeStop = fake
    .events()
    .filter((event) => event.cmd === 'watcher' && event.event === 'spawned').length;
  const stopManaged = await runCliFor(ctx, cliEnv, ['stop', '--json']);
  assertCheck(
    entry,
    'K explicit CLI stop exits 0 and stops the service-managed K2 server',
    stopManaged.code === 0 &&
      stopManaged.json?.ok === true &&
      stopManaged.json?.stopped === true &&
      (await waitDead(pidK2, 10_000)),
    { exitCode: stopManaged.code, json: stopManaged.json },
  );
  const intentional = await waitLogAfter(
    ctx,
    markStop,
    (line) =>
      line.msg === 'server_intentional_stop_detected' && line.data?.serverPid === pidK2 && line.data?.reason === 'api',
    12_000,
    'K intentional stop detected',
  );
  await sleep(3500);
  const healthStopped = await fetchHealth(ctx.port, ctx.token, 1200);
  const jobStopped = fake.job(label);
  const stopEvents = readJsonl(desktopLogFile(ctx)).slice(markStop);
  const fakeSpawnedAfterStop = fake
    .events()
    .filter((event) => event.cmd === 'watcher' && event.event === 'spawned').length;
  assertCheck(
    entry,
    'K explicit stop is not restarted by the shell or service job and no new watcher spawns',
    intentional.length > 0 &&
      !healthStopped.ok &&
      runtimeServerRows(ctx).length === 0 &&
      jobStopped?.loaded === true &&
      jobStopped?.running === false &&
      fakeSpawnedAfterStop === fakeSpawnedBeforeStop &&
      !stopEvents.some((line) => line.msg === 'server_recovered') &&
      !stopEvents.some((line) => line.msg === 'server_attach' && line.data?.mode === 'spawned'),
    {
      intentional: intentional[0]?.data,
      health: healthStopped,
      job: jobStopped,
      spawnedBefore: fakeSpawnedBeforeStop,
      spawnedAfter: fakeSpawnedAfterStop,
      stopEvents: stopEvents.map((line) => line.msg),
    },
  );
  assertCheck(entry, 'K shell4 exits cleanly after explicit stop', await stopShellProcess(ctx, shell4.pid));

  // 8) Restart through the manager, busy uninstall refused by default, then uninstall stops first.
  const mark5 = markLogs(ctx);
  const debug5 = await freePort();
  const shell5 = spawnAppShell(ctx, { env: shellEnv('k5'), debugPort: debug5, appPath: k2Path });
  entry.evidence.shell5Pid = shell5.pid;
  const health5 = await waitHealth(ctx, 90_000, { label: 'K shell5 restart health' });
  const pid5 = health5.body.pid;
  recordServer(ctx, pid5, ctx.home);
  const attach5 = await waitLogAfter(
    ctx,
    mark5,
    (line) =>
      line.msg === 'server_attach' &&
      line.data?.mode === 'spawned' &&
      line.data?.managedBy === 'service' &&
      line.data?.serverPid === pid5 &&
      line.data?.runtimeLauncher === 'node',
    30_000,
    'K shell5 service spawned attach',
  );
  await waitLogAfter(ctx, mark5, (line) => line.msg === 'window_loaded', 20_000, 'K shell5 window_loaded');
  const ui5 = await waitUntil(
    async () => {
      try {
        const ui = await readUiState(debug5);
        return ui.hasToken && ui.prefsStatus === 200 && ui.marker === k2.uiMarker ? ui : undefined;
      } catch {
        return undefined;
      }
    },
    15_000,
    'K shell5 UI',
    300,
  );
  assertCheck(
    entry,
    'K reopened shell restarts the server through the service manager and loads the K2 UI',
    attach5.length > 0 &&
      health5.body.runtimeBuildKey === k2.buildKey &&
      health5.body.runtimeLauncher === 'node' &&
      ui5.prefsStatus === 200 &&
      ui5.marker === k2.uiMarker,
    { health: health5.body, attach: attach5[0]?.data, uiMarker: ui5.marker },
  );
  const status5 = await runCliFor(ctx, cliEnv, ['service', 'status', '--json']);
  assertCheck(
    entry,
    'K shell5 server is reported serviceManaged',
    status5.code === 0 &&
      status5.json?.state === 'installed_enabled' &&
      status5.json?.managedRunning === true &&
      status5.json?.pid === pid5 &&
      status5.json?.serviceManaged === true,
    status5.json,
  );

  const policySpec = await busyDisableDialogPolicy(ctx);
  assertCheck(
    entry,
    'K tray disable-service dialog cancels by default and lists busy counts in its detail',
    policySpec.defaultId === 0 &&
      policySpec.cancelId === 0 &&
      policySpec.confirmIndex === 1 &&
      Array.isArray(policySpec.buttons) &&
      policySpec.buttons.length === 2 &&
      typeof policySpec.message === 'string' &&
      policySpec.message.length > 0 &&
      typeof policySpec.detail === 'string' &&
      policySpec.detail.includes('2') &&
      policySpec.detail.includes('1'),
    policySpec,
  );
  entry.evidence.busyPolicy = policySpec;

  const terminal = await openTerminal(ctx, { view: 'k-busy', terminalId: 'term-k-busy', cwd: ctx.projectDir });
  const busyHealth = await waitUntil(
    async () => {
      const health = await fetchHealth(ctx.port, ctx.token, 1500);
      return health.ok && (health.body?.activeTerminals ?? 0) >= 1 ? health : undefined;
    },
    10_000,
    'K terminal busy health',
    200,
  );
  const markBusy = markLogs(ctx);
  const uninstallBusy = await runCliFor(ctx, cliEnv, ['service', 'uninstall', '--json']);
  const busyEvents = readJsonl(desktopLogFile(ctx)).slice(markBusy);
  const busyFailed = busyEvents.find((line) => line.msg === 'service_uninstall_failed');
  const healthAfterBusy = await fetchHealth(ctx.port, ctx.token);
  const jobBusy = fake.job(label);
  const statusBusy = await runCliFor(ctx, cliEnv, ['service', 'status', '--json']);
  assertCheck(
    entry,
    'K busy service uninstall is refused by default without stopping the server or removing the plist',
    busyHealth.body.activeTerminals >= 1 &&
      uninstallBusy.code === 1 &&
      uninstallBusy.json?.ok === false &&
      (uninstallBusy.json?.code === 'busy' || uninstallBusy.json?.reason === 'busy') &&
      busyFailed?.data?.reason === 'busy' &&
      !busyEvents.some((line) => line.msg === 'service_uninstalled') &&
      healthAfterBusy.ok &&
      healthAfterBusy.body.pid === pid5 &&
      (healthAfterBusy.body.activeTerminals ?? 0) >= 1 &&
      fs.existsSync(plistPath) &&
      jobBusy?.running === true &&
      jobBusy?.pid === pid5 &&
      statusBusy.json?.state === 'installed_enabled' &&
      statusBusy.json?.serviceManaged === true &&
      statusBusy.json?.serverPid === pid5,
    {
      exitCode: uninstallBusy.code,
      json: uninstallBusy.json,
      failedEvent: busyFailed?.data,
      health: healthAfterBusy.body,
      plistExists: fs.existsSync(plistPath),
      job: jobBusy,
    },
  );
  entry.evidence.busyUninstall = {
    exitCode: uninstallBusy.code,
    json: uninstallBusy.json,
    failedEvent: busyFailed?.data,
  };

  terminal.ws.send(JSON.stringify({ type: 'terminal_terminate', terminalId: 'term-k-busy' }));
  await waitUntil(
    async () => {
      const health = await fetchHealth(ctx.port, ctx.token, 1500);
      return health.ok && (health.body?.activeTerminals ?? 0) === 0 ? health : undefined;
    },
    15_000,
    'K terminal cleared',
    200,
  );
  try {
    terminal.ws.close();
  } catch {
    /* already closed */
  }

  const markUninstall = markLogs(ctx);
  const fakeMarkUninstall = fake.events().length;
  const uninstall = await runCliFor(ctx, cliEnv, ['service', 'uninstall', '--json']);
  const uninstallLogs = readJsonl(desktopLogFile(ctx)).slice(markUninstall);
  const stopLogIdx = uninstallLogs.findIndex((line) => line.msg === 'cli_stop' && line.data?.ok === true);
  const uninstallLogIdx = uninstallLogs.findIndex(
    (line) => line.msg === 'service_uninstalled' && line.data?.stopped === true,
  );
  const uninstallFakeEvents = fake.events().slice(fakeMarkUninstall);
  assertCheck(
    entry,
    'K service uninstall stops the managed server first, then removes the plist and job',
    uninstall.code === 0 &&
      uninstall.json?.ok === true &&
      uninstall.json?.action === 'uninstall' &&
      uninstall.json?.state === 'not_installed' &&
      uninstall.json?.kind === 'launchd' &&
      uninstall.json?.label === label &&
      uninstall.json?.managedRunning === false &&
      uninstall.json?.changed === true &&
      uninstall.json?.serviceStopped === true &&
      uninstall.json?.detachedServerRunning === false &&
      uninstall.json?.stop?.stopped === true &&
      uninstall.json?.stop?.pid === pid5 &&
      (await waitDead(pid5, 10_000)) &&
      stopLogIdx >= 0 &&
      uninstallLogIdx >= 0 &&
      stopLogIdx < uninstallLogIdx &&
      !fs.existsSync(plistPath) &&
      fake.job(label) === null &&
      uninstallFakeEvents.some((event) => event.cmd === 'bootout' && event.label === label) &&
      !uninstallFakeEvents.some((event) => event.cmd === 'kickstart'),
    {
      exitCode: uninstall.code,
      json: uninstall.json,
      stopLogIdx,
      uninstallLogIdx,
      plistExists: fs.existsSync(plistPath),
      job: fake.job(label),
      commands: uninstallFakeEvents.map((event) => event.cmd),
    },
  );
  await waitUntil(
    async () => ((await fetchHealth(ctx.port, ctx.token, 1200)).ok ? undefined : true),
    10_000,
    'K health down after uninstall',
  );
  const printAfter = await runCommand(fake.launchctlPath, ['print', `gui/${uid}/${label}`], {
    env: cliEnv,
    timeoutMs: 5000,
  });
  const statusFinal = await runCliFor(ctx, cliEnv, ['service', 'status', '--json']);
  const formalAfter = formalLaunchAgentsSnapshot();
  assertCheck(
    entry,
    'K after uninstall launchctl print cannot find the job, status is not_installed and the formal LaunchAgents remain untouched',
    printAfter.code === 1 &&
      /Could not find service/.test(printAfter.stderr) &&
      statusFinal.code === 0 &&
      statusFinal.json?.ok === true &&
      statusFinal.json?.state === 'not_installed' &&
      statusFinal.json?.kind === 'launchd' &&
      statusFinal.json?.label === label &&
      statusFinal.json?.managedRunning === false &&
      statusFinal.json?.serverRunning === false &&
      statusFinal.json?.serverPid === null &&
      statusFinal.json?.serviceManaged === false &&
      statusFinal.json?.handoverDeferred === false &&
      runtimeServerRows(ctx).length === 0 &&
      JSON.stringify(formalAfter) === JSON.stringify(formalBefore),
    {
      printAfter: { code: printAfter.code, stderr: printAfter.stderr.trim().slice(0, 200) },
      statusFinal: statusFinal.json,
      runtimeServers: runtimeServerRows(ctx),
      formalBefore,
      formalAfter,
    },
  );
  assertCheck(entry, 'K shell5 exits cleanly', await stopShellProcess(ctx, shell5.pid));

  const allFakeEvents = fake.events();
  entry.evidence.fakeLaunchd = {
    label,
    commands: allFakeEvents.reduce((counts, event) => {
      const key = event.cmd === 'watcher' ? `watcher:${event.event}` : event.cmd;
      counts[key] = (counts[key] ?? 0) + 1;
      return counts;
    }, {}),
    jobRemoved: fake.job(label) === null,
    plistRemoved: !fs.existsSync(plistPath),
  };
  entry.evidence.finalStatus = statusFinal.json;
}

/* ------------------------------- scenario G -------------------------------- */

const TSX_CLI = path.join(repoRoot, 'server', 'node_modules', 'tsx', 'dist', 'cli.mjs');
const UPGRADE_HARNESS = path.join(repoRoot, 'tests', 'unit', 'fixtures', 'serverUpgradeHarness.ts');

function harnessEnv(root, port) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      key.startsWith('HERMIT_') ||
      key === 'PORT' ||
      key === 'HOST' ||
      key.startsWith('CLAUDE_') ||
      key === 'CODEX_HOME' ||
      key === 'CODEX_BIN' ||
      key === 'ELECTRON_RUN_AS_NODE' ||
      key === 'NODE_TEST_CONTEXT'
    ) {
      delete env[key];
    }
  }
  const home = path.join(root, 'home');
  const claude = path.join(root, 'claude');
  const codex = path.join(root, 'codex');
  const project = path.join(root, 'project');
  for (const dir of [home, path.join(home, 'logs'), claude, codex, project]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  env.HERMIT_DESKTOP_HOME = home;
  env.HERMIT_DESKTOP_PORT = String(port);
  env.HERMIT_LOG_LEVEL = 'info';
  env.HERMIT_TERMINAL_DISABLED = '1';
  env.CLAUDE_CONFIG_DIR = claude;
  env.CODEX_HOME = codex;
  env.CLAUDE_BIN = FIXTURE;
  return { env, home, claude, project };
}

async function cleanupHarnessRoot(root) {
  const records = [];
  for (const row of psRows()) {
    if (row.command.includes(`${root}/`) && row.command.includes('src/index.ts')) {
      records.push({ pid: row.pid, lstart: row.lstart });
    }
  }
  const matches = (record) => {
    const live = psIdentity(record.pid);
    return Boolean(live && live.lstart === record.lstart && live.command.includes(root));
  };
  for (const record of records) {
    if (matches(record)) {
      try {
        process.kill(record.pid, 'SIGTERM');
      } catch {
        /* gone */
      }
    }
  }
  const runningDir = path.join(root, 'claude', 'fake-claude', 'running');
  if (fs.existsSync(runningDir)) {
    for (const name of fs.readdirSync(runningDir)) {
      try {
        const marker = JSON.parse(fs.readFileSync(path.join(runningDir, name), 'utf8'));
        if (Number.isInteger(marker.pid) && alive(marker.pid)) {
          const live = psIdentity(marker.pid);
          if (live?.command.includes(FIXTURE)) process.kill(marker.pid, 'SIGKILL');
        }
      } catch {
        /* gone */
      }
    }
  }
  await sleep(600);
  for (const record of records) {
    if (matches(record)) {
      try {
        process.kill(record.pid, 'SIGKILL');
      } catch {
        /* gone */
      }
    }
  }
  await sleep(200);
}

async function runHarnessScenario(ctx, entry, name, timeoutMs = 120_000) {
  const scenarioRoot = path.join(ctx.root, `g-${name}`);
  fs.mkdirSync(scenarioRoot, { recursive: true });
  const port = await freePort();
  const { env, home, project } = harnessEnv(scenarioRoot, port);
  entry.evidence.g = entry.evidence.g || { scenarios: {} };
  entry.evidence.g.scenarios[name] = { port, portHome: home, project };
  let child;
  let stdout = '';
  let stderr = '';
  try {
    child = spawn(process.execPath, [TSX_CLI, UPGRADE_HARNESS, name], {
      cwd: repoRoot,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* gone */
        }
        reject(new Error(`harness ${name} timed out\nstdout:\n${stdout}\nstderr:\n${stderr}`));
      }, timeoutMs);
      child.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once('exit', (exitCode) => {
        clearTimeout(timer);
        resolve(exitCode);
      });
    });
    if (code !== 0) {
      throw new Error(`harness ${name} exited ${code}\nstdout:\n${stdout}\nstderr:\n${stderr}`);
    }
    const marker = '__RESULT__';
    const line = stdout
      .split('\n')
      .reverse()
      .find((item) => item.startsWith(marker));
    if (!line) throw new Error(`harness ${name} produced no result\nstdout:\n${stdout}\nstderr:\n${stderr}`);
    const result = JSON.parse(line.slice(marker.length));
    const tokens = [readToken(home)].filter(Boolean);
    const logTargets = {};
    for (const [key, rel] of [
      ['desktopLog', path.join('logs', 'desktop.log')],
      ['serverLog', path.join('logs', 'server.jsonl')],
      ['auditLog', 'audit.log'],
      ['clientLog', path.join('logs', 'client.jsonl')],
    ]) {
      const source = path.join(home, rel);
      if (!fs.existsSync(source)) continue;
      const target = path.join(ARTIFACT_DIR, 'logs', `${ctx.id.toLowerCase()}-g-${name}-${key}.log`);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const raw = redact(fs.readFileSync(source, 'utf8'), tokens);
      fs.writeFileSync(target, raw);
      logTargets[key] = target;
    }
    const stateFile = path.join(home, 'runtime', 'upgrade.json');
    if (fs.existsSync(stateFile)) {
      const stateTarget = path.join(ARTIFACT_DIR, 'state', `${ctx.id.toLowerCase()}-g-${name}-upgrade.json`);
      fs.mkdirSync(path.dirname(stateTarget), { recursive: true });
      fs.writeFileSync(stateTarget, redact(fs.readFileSync(stateFile, 'utf8'), tokens));
      logTargets.upgradeState = stateTarget;
    }
    entry.evidence.g.scenarios[name].logs = logTargets;
    entry.evidence.g.scenarios[name].result = result;
    return result;
  } finally {
    await cleanupHarnessRoot(scenarioRoot);
    if (!KEEP) fs.rmSync(scenarioRoot, { recursive: true, force: true });
  }
}

async function runG(ctx, entry) {
  entry.evidence.g = { scenarios: {} };
  const cancel = await runHarnessScenario(ctx, entry, 'manual-busy-cancel');
  assertCheck(
    entry,
    'G busy cancel keeps counts, defaults and zero changes',
    cancel.ui.action === 'cancel' &&
      cancel.ui.switched === false &&
      cancel.ui.described.confirm.busy === true &&
      cancel.ui.described.confirm.needsConfirm === true &&
      cancel.ui.described.confirm.counts.activeRuns === 1 &&
      cancel.ui.described.spec.defaultId === 0 &&
      cancel.ui.described.spec.cancelId === 0 &&
      cancel.ui.described.spec.confirmIndex === 1 &&
      JSON.stringify(cancel.ui.described.spec.buttons) === JSON.stringify(['Cancel', 'Interrupt and Switch']) &&
      cancel.ui.described.spec.detail.includes('1 session, 0 background tasks, and 0 terminals are running') &&
      cancel.before.state === cancel.afterCancel.state &&
      cancel.before.lock === false &&
      cancel.afterCancel.lock === false &&
      cancel.afterCancel.pid === cancel.before.pid &&
      cancel.afterCancel.health.activeRuns === 1 &&
      JSON.stringify(cancel.afterCancel.markers) === JSON.stringify(cancel.before.markers) &&
      cancel.afterCancel.transcript === cancel.before.transcript &&
      cancel.afterCancel.marker === null &&
      cancel.cancelledLog === true &&
      cancel.started === false &&
      cancel.completed === false &&
      cancel.stopRequested.length === 0,
    {
      action: cancel.ui.action,
      confirm: cancel.ui.described.confirm,
      spec: cancel.ui.described.spec,
      stopRequested: cancel.stopRequested,
    },
  );

  const confirm = await runHarnessScenario(ctx, entry, 'manual-busy-confirm');
  assertCheck(
    entry,
    'G busy confirm interrupts the run and switches with confirm:true intent switch',
    confirm.ui.action === 'confirm' &&
      confirm.ui.switched === true &&
      confirm.ui.described.confirm.busy === true &&
      confirm.ui.described.confirm.counts.activeRuns === 1 &&
      confirm.ui.described.spec.defaultId === 0 &&
      confirm.ui.described.spec.cancelId === 0 &&
      confirm.oldDead === true &&
      confirm.newPid !== confirm.oldPid &&
      confirm.health.runtimeBuildKey === 'keyB000000000002' &&
      confirm.health.buildId === 'desktop@0.2.3' &&
      confirm.health.activeRuns === 0 &&
      confirm.state.pending === null &&
      confirm.state.active.buildKey === 'keyB000000000002' &&
      confirm.sessionStatus === 200 &&
      confirm.sessionHasReply === true &&
      confirm.transcriptHasReply === true &&
      confirm.startedManual === true &&
      confirm.completedManual === true &&
      confirm.failed.length === 0 &&
      confirm.stopRequestedServer.some((item) => item?.confirmed === true && item?.intent === 'switch') &&
      confirm.stopRequestedDesktop.some((item) => item?.confirmed === true && item?.intent === 'switch'),
    {
      action: confirm.ui.action,
      confirm: confirm.ui.described.confirm,
      stopRequestedServer: confirm.stopRequestedServer,
      stopRequestedDesktop: confirm.stopRequestedDesktop,
      sessionStatus: confirm.sessionStatus,
    },
  );

  const direct = await runHarnessScenario(ctx, entry, 'manual-idle-direct');
  assertCheck(
    entry,
    'G idle manual switch skips the dialog and stops with confirm:false intent switch',
    direct.ui.action === 'direct' &&
      direct.ui.switched === true &&
      direct.ui.described.confirm.needsConfirm === false &&
      direct.ui.described.confirm.busy === false &&
      direct.oldDead === true &&
      direct.newPid !== direct.oldPid &&
      direct.health.runtimeBuildKey === 'keyB000000000002' &&
      direct.state.pending === null &&
      direct.state.active.buildKey === 'keyB000000000002' &&
      direct.startedManual === true &&
      direct.completedManual === true &&
      direct.stopRequestedServer.some((item) => item?.confirmed === false && item?.intent === 'switch'),
    { action: direct.ui.action, confirm: direct.ui.described.confirm, stopRequestedServer: direct.stopRequestedServer },
  );

  const risk = await runHarnessScenario(ctx, entry, 'manual-rollback-risk');
  assertCheck(
    entry,
    'G switch without rollback layout still confirms with the no-rollback line',
    risk.ui.action === 'confirm' &&
      risk.ui.switched === true &&
      risk.ui.described.confirm.rollbackUnavailable === true &&
      risk.ui.described.confirm.needsConfirm === true &&
      risk.ui.described.confirm.legacyServer === false &&
      risk.ui.described.spec.detail.includes('cannot be restored automatically') &&
      risk.oldDead === true &&
      risk.health.runtimeBuildKey === 'keyB000000000002' &&
      risk.state.pending === null &&
      risk.completedManual === true,
    { confirm: risk.ui.described.confirm, spec: risk.ui.described.spec },
  );

  const legacy = await runHarnessScenario(ctx, entry, 'manual-legacy-signal');
  assertCheck(
    entry,
    'G legacy server confirms and stops through the signal fallback',
    legacy.ui.action === 'confirm' &&
      legacy.ui.switched === true &&
      legacy.ui.described.confirm.legacyServer === true &&
      legacy.ui.described.confirm.terminalsUnknown === true &&
      legacy.ui.described.confirm.needsConfirm === true &&
      legacy.ui.described.spec.defaultId === 0 &&
      legacy.ui.described.spec.cancelId === 0 &&
      legacy.ui.described.spec.detail.includes('does not support graceful drain checks') &&
      legacy.ui.described.spec.detail.includes('does not report terminals') &&
      legacy.oldHealth.activeTerminals === undefined &&
      legacy.oldHealth.runtimeBuildKey === undefined &&
      legacy.stopResult.some(
        (item) => item?.ok === true && (item?.method === 'signal' || item?.method === 'sigkill'),
      ) &&
      legacy.serverStopRequested.some((item) => item?.reason === 'SIGTERM') &&
      legacy.oldDead === true &&
      legacy.health.runtimeBuildKey === 'keyB000000000002' &&
      legacy.state.pending === null &&
      legacy.completedManual === true &&
      legacy.failed.length === 0,
    {
      confirm: legacy.ui.described.confirm,
      stopResult: legacy.stopResult,
      serverStopRequested: legacy.serverStopRequested,
    },
  );

  const downgrade = await runHarnessScenario(ctx, entry, 'manual-downgrade-confirm');
  assertCheck(
    entry,
    'G manual downgrade confirms busy work and switches back to this shell',
    downgrade.statusBefore.activeNewer === true &&
      downgrade.statusBefore.pending === null &&
      JSON.stringify(downgrade.tray.map((item) => item.kind)) === JSON.stringify(['downgrade', 'stop']) &&
      downgrade.ui.action === 'confirm' &&
      downgrade.ui.switched === true &&
      downgrade.ui.described.kind === 'downgrade' &&
      downgrade.ui.described.confirm.busy === true &&
      downgrade.ui.described.confirm.counts.activeRuns === 1 &&
      downgrade.ui.described.spec.defaultId === 0 &&
      downgrade.ui.described.spec.cancelId === 0 &&
      JSON.stringify(downgrade.ui.described.spec.buttons) === JSON.stringify(['Cancel', 'Downgrade to This Version']) &&
      downgrade.bDead === true &&
      downgrade.health.runtimeBuildKey === 'keyA000000000001' &&
      downgrade.health.buildId === 'desktop@0.2.2' &&
      downgrade.health.activeRuns === 0 &&
      downgrade.state.pending === null &&
      downgrade.state.active.buildKey === 'keyA000000000001' &&
      downgrade.statusAfter.activeNewer === false &&
      downgrade.sessionStatus === 200 &&
      downgrade.sessionHasReply === true &&
      downgrade.transcriptHasReply === true &&
      downgrade.stopRequestedServer.some((item) => item?.confirmed === true && item?.intent === 'switch') &&
      downgrade.startedManual === true &&
      downgrade.completedManual === true,
    {
      statusBefore: downgrade.statusBefore,
      tray: downgrade.tray,
      confirm: downgrade.ui.described.confirm,
      spec: downgrade.ui.described.spec,
    },
  );
}

/* ------------------------------- scenario H -------------------------------- */

async function waitActiveBuild(ctx, buildKey, timeoutMs = 30_000) {
  return await waitUntil(
    () => {
      const state = readUpgradeStateJson(ctx);
      return state?.active?.buildKey === buildKey ? state : undefined;
    },
    timeoutMs,
    `active build ${buildKey}`,
    200,
  );
}

async function launchVariantShell(ctx, variant, name) {
  const appPath = variantAppInContext(ctx, variant);
  const debugPort = await freePort();
  const mark = markLogs(ctx);
  const shell = spawnAppShell(ctx, { env: variantEnv(ctx, name), debugPort, appPath });
  return { shell, debugPort, mark, appPath };
}

async function runH1(ctx, entry) {
  const k1 = acceptanceVariants().K1;
  const k2 = await ensureVariantApp('K2');
  const k3 = await ensureVariantApp('K3');
  const shellK2 = await launchVariantShell(ctx, k2, 'h1-k2');
  entry.evidence.shellK2Pid = shellK2.shell.pid;
  const healthK2 = await waitHealth(ctx, 60_000, { label: 'H1 K2 health' });
  const serverPid = healthK2.body.pid;
  await waitLogAfter(ctx, shellK2.mark, (line) => line.msg === 'window_loaded', 20_000, 'H1 K2 window_loaded');
  await waitActiveBuild(ctx, k2.buildKey);
  assertCheck(
    entry,
    'K2 shell spawns a K2 server (0.2.3)',
    healthK2.body.runtimeBuildKey === k2.buildKey &&
      healthK2.body.buildId === k2.buildId &&
      Boolean(psIdentity(serverPid)?.command.includes(`${runtimeDirOf(ctx, k2)}/server/src/index.ts`)),
    { health: healthK2.body },
  );

  const shellK3 = await launchVariantShell(ctx, k3, 'h1-k3');
  entry.evidence.shellK3Pid = shellK3.shell.pid;
  await waitLogAfter(ctx, shellK3.mark, (line) => line.msg === 'window_loaded', 20_000, 'H1 K3 window_loaded');
  const pending3 = await waitVariantPending(ctx, k3, 45_000);
  const pendingBefore = JSON.stringify(pending3.state.pending);
  assertCheck(
    entry,
    'K3 shell exits leaving K3 pending on the K2 server',
    await stopShellProcess(ctx, shellK3.shell.pid),
  );

  const markOld = markLogs(ctx);
  const debugK1 = await freePort();
  const shellK1 = spawnAppShell(ctx, {
    env: variantEnv(ctx, 'h1-k1'),
    debugPort: debugK1,
    appPath: ctx.appPath,
  });
  entry.evidence.shellK1Pid = shellK1.pid;
  await waitLogAfter(
    ctx,
    markOld,
    (line) => line.msg === 'server_attach' && line.data?.mode === 'adopted' && line.data?.serverPid === serverPid,
    25_000,
    'H1 K1 adopts K2 server',
  );
  const skipped = await waitLogAfter(
    ctx,
    markOld,
    (line) => line.msg === 'server_upgrade_skipped' && line.data?.reason === 'active_newer',
    20_000,
    'H1 K1 skip active_newer',
  );
  const mismatch = readJsonl(desktopLogFile(ctx))
    .slice(markOld)
    .find((line) => line.msg === 'server_build_mismatch' && line.data?.relation === 'newer');
  await waitLogAfter(ctx, markOld, (line) => line.msg === 'window_loaded', 20_000, 'H1 K1 window_loaded');
  assertCheck(
    entry,
    'old K1 shell logs the newer server and skips without downgrading',
    skipped[0]?.data?.ownBuildKey === k1.buildKey &&
      skipped[0]?.data?.activeBuildKey === k2.buildKey &&
      mismatch?.data?.serverBuildId === k2.buildId &&
      mismatch?.data?.appBuildId === k1.buildId,
    { skipped: skipped[0]?.data, mismatch: mismatch?.data },
  );
  const uiBefore = await readUiState(debugK1);
  assertCheck(
    entry,
    'old K1 shell window stays usable on the adopted K2 server',
    alive(shellK1.pid) && uiBefore.hasToken && uiBefore.prefsStatus === 200 && uiBefore.appVersion === k1.version,
    { alive: alive(shellK1.pid), ui: uiBefore },
  );
  const markAfterAttach = readJsonl(desktopLogFile(ctx)).length;
  await sleep(13_000);
  const healthAfter = await fetchHealth(ctx.port, ctx.token);
  const stateAfter = readUpgradeStateJson(ctx);
  const eventsAfter = readJsonl(desktopLogFile(ctx)).slice(markAfterAttach);
  snapshotUpgradeState(ctx, entry, 'H1-after-old-shell');
  assertCheck(
    entry,
    'old K1 shell does not switch, downgrade or overwrite pending K3',
    healthAfter.ok &&
      healthAfter.body.pid === serverPid &&
      healthAfter.body.runtimeBuildKey === k2.buildKey &&
      alive(shellK1.pid) &&
      stateAfter?.active?.buildKey === k2.buildKey &&
      JSON.stringify(stateAfter?.pending) === pendingBefore &&
      stateAfter?.pending?.target?.buildKey === k3.buildKey &&
      !eventsAfter.some((line) => line.msg === 'server_upgrade_started') &&
      !eventsAfter.some((line) => line.msg === 'server_upgrade_completed') &&
      runtimeServerRows(ctx).length === 1,
    {
      health: healthAfter.body,
      pending: stateAfter?.pending,
      events: eventsAfter.map((line) => line.msg),
      servers: runtimeServerRows(ctx),
    },
  );
  entry.evidence.screenshot = await cdpScreenshot(debugK1, path.join(ARTIFACT_DIR, 'H1-old-shell.png'));
  recordUpgradeEvidence(ctx, entry, upgradeEventFilter);
  await stopServerCleanly(ctx, entry);
}

async function runH2(ctx, entry) {
  const k2 = await ensureVariantApp('K2');
  const debug0 = await freePort();
  const shell0 = spawnAppShell(ctx, { env: variantEnv(ctx, 'h2-k1'), debugPort: debug0, appPath: ctx.appPath });
  entry.evidence.shell0Pid = shell0.pid;
  const health1 = await waitHealth(ctx, 60_000, { label: 'H2 K1 health' });
  const oldPid = health1.body.pid;
  await waitLogAfter(ctx, 0, (line) => line.msg === 'window_loaded', 20_000, 'H2 K1 window_loaded');
  assertCheck(entry, 'K1 shell exits leaving K1 server for two K2 shells', await stopShellProcess(ctx, shell0.pid));

  const mark = markLogs(ctx);
  const shellA = await launchVariantShell(ctx, k2, 'h2-a');
  const shellB = await launchVariantShell(ctx, k2, 'h2-b');
  entry.evidence.shellAPid = shellA.shell.pid;
  entry.evidence.shellBPid = shellB.shell.pid;
  await waitUntil(
    () =>
      readJsonl(desktopLogFile(ctx))
        .slice(mark)
        .filter(
          (line) =>
            line.msg === 'server_attach' &&
            line.data?.mode === 'adopted' &&
            line.data?.appVersion === k2.version &&
            line.data?.serverPid === oldPid,
        ).length >= 2
        ? true
        : undefined,
    30_000,
    'H2 two K2 shells adopt K1 server',
  );
  await waitLogAfter(ctx, mark, (line) => line.msg === 'server_upgrade_registered', 20_000, 'H2 pending registered');
  const switchedHealth = await waitVariantActive(ctx, k2, { timeoutMs: 60_000, notPid: oldPid });
  const newPid = switchedHealth.body.pid;
  entry.evidence.oldPid = oldPid;
  entry.evidence.newPid = newPid;
  assertCheck(entry, 'old K1 server exits after one shell switches', await waitDead(oldPid, 8000), { oldPid });
  await waitUntil(
    () =>
      readJsonl(desktopLogFile(ctx)).filter((line) => line.msg === 'server_upgrade_completed').length === 1
        ? true
        : undefined,
    15_000,
    'H2 single upgrade completed',
  );
  await waitUntil(
    () => {
      const events = readJsonl(desktopLogFile(ctx)).slice(mark);
      const adoptedNew = events.some(
        (line) => line.msg === 'server_attach' && line.data?.mode === 'adopted' && line.data?.serverPid === newPid,
      );
      const sawSwitch =
        events.some((line) => line.msg === 'server_switch_detected') ||
        events.some((line) => line.msg === 'server_recovered' && line.data?.serverPid === newPid);
      return adoptedNew && sawSwitch ? true : undefined;
    },
    25_000,
    'H2 other shell reattaches to new server',
  );
  let uiA = null;
  let uiB = null;
  await waitUntil(
    async () => {
      try {
        const [a, b] = await Promise.all([readUiState(shellA.debugPort), readUiState(shellB.debugPort)]);
        uiA = a;
        uiB = b;
        return a.prefsStatus === 200 && b.prefsStatus === 200 ? true : undefined;
      } catch {
        return undefined;
      }
    },
    30_000,
    'H2 both shells usable after switch',
    1000,
  );
  const desktop = readJsonl(desktopLogFile(ctx));
  const intentional = desktop.filter(
    (line) => line.msg === 'server_intentional_stop_detected' && line.data?.serverPid === oldPid,
  );
  const started = desktop.filter((line) => line.msg === 'server_upgrade_started');
  const completed = desktop.filter((line) => line.msg === 'server_upgrade_completed');
  const switchDetected = desktop.filter((line) => line.msg === 'server_switch_detected');
  const recovered = desktop.filter((line) => line.msg === 'server_recovered' && line.data?.serverPid === newPid);
  const adoptedNewAttach = desktop.filter(
    (line) => line.msg === 'server_attach' && line.data?.mode === 'adopted' && line.data?.serverPid === newPid,
  );
  snapshotUpgradeState(ctx, entry, 'H2-after-switch');
  assertCheck(
    entry,
    'two K2 shells switch once and both reattach to the new server without stopping',
    alive(shellA.shell.pid) &&
      alive(shellB.shell.pid) &&
      healthCheck(switchedHealth, k2) &&
      started.length === 1 &&
      completed.length === 1 &&
      (switchDetected.length >= 1 || recovered.length >= 1) &&
      adoptedNewAttach.length >= 1 &&
      intentional.length === 0 &&
      runtimeServerRows(ctx).length === 1 &&
      runtimeServerRows(ctx)[0].pid === newPid &&
      uiA?.prefsStatus === 200 &&
      uiB?.prefsStatus === 200 &&
      uiA?.marker === k2.uiMarker &&
      uiB?.marker === k2.uiMarker &&
      uiA?.hasToken &&
      uiB?.hasToken,
    {
      alive: [alive(shellA.shell.pid), alive(shellB.shell.pid)],
      started: started.length,
      completed: completed.length,
      switchDetected: switchDetected.map((line) => line.data),
      recovered: recovered.map((line) => line.data),
      adoptedNewAttach: adoptedNewAttach.length,
      intentional: intentional.map((line) => line.data),
      uiA,
      uiB,
      servers: runtimeServerRows(ctx),
    },
  );
  entry.evidence.screenshotA = await cdpScreenshot(shellA.debugPort, path.join(ARTIFACT_DIR, 'H2-shell-a.png'));
  entry.evidence.screenshotB = await cdpScreenshot(shellB.debugPort, path.join(ARTIFACT_DIR, 'H2-shell-b.png'));
  recordUpgradeEvidence(ctx, entry, upgradeEventFilter);
  await stopServerCleanly(ctx, entry);
}

function healthCheck(health, variant) {
  return (
    health?.ok === true && health.body?.runtimeBuildKey === variant.buildKey && health.body?.buildId === variant.buildId
  );
}

async function runH3(ctx, entry) {
  const k1 = acceptanceVariants().K1;
  const k2 = await ensureVariantApp('K2');
  const debug0 = await freePort();
  const shell0 = spawnAppShell(ctx, { env: variantEnv(ctx, 'h3-k1'), debugPort: debug0, appPath: ctx.appPath });
  const health1 = await waitHealth(ctx, 60_000, { label: 'H3 K1 health' });
  const oldPid = health1.body.pid;
  await waitLogAfter(ctx, 0, (line) => line.msg === 'window_loaded', 20_000, 'H3 K1 window_loaded');
  assertCheck(entry, 'K1 shell exits leaving the K1 server', await stopShellProcess(ctx, shell0.pid));

  const shell1 = await launchVariantShell(ctx, k2, 'h3-k2');
  entry.evidence.shellK2Pid = shell1.shell.pid;
  await waitLogAfter(ctx, shell1.mark, (line) => line.msg === 'window_loaded', 20_000, 'H3 K2 window_loaded');
  const pending = await waitVariantPending(ctx, k2, 45_000);
  assertCheck(entry, 'K2 shell exits after registering pending K2', await stopShellProcess(ctx, shell1.shell.pid));

  const now = new Date().toISOString();
  const lockFile = path.join(ctx.home, 'runtime', 'upgrade.lock');
  const staleLock = {
    version: 1,
    owner: { pid: 999999, processStart: 'crashed-shell', startedAt: now },
    acquiredAt: now,
    target: { buildKey: k2.buildKey, buildId: k2.buildId, runtimeDir: `runtime/${k2.runtimeDirName}` },
    previous: { pid: oldPid, buildId: k1.buildId, runtimeBuildKey: k1.buildKey, exitMethod: 'api' },
    manual: false,
  };
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  fs.writeFileSync(lockFile, `${JSON.stringify(staleLock, null, 2)}\n`, { mode: 0o600 });
  entry.evidence.staleLock = staleLock;
  entry.evidence.pendingBefore = pending.state.pending;

  const markRelaunch = markLogs(ctx);
  const relaunch = await launchVariantShell(ctx, k2, 'h3-relaunch');
  entry.evidence.relaunchPid = relaunch.shell.pid;
  const recovered = await waitLogAfter(
    ctx,
    markRelaunch,
    (line) => line.msg === 'server_upgrade_lock_recovered',
    35_000,
    'H3 stale lock recovery log',
  );
  let lockAfterRecover = null;
  if (fs.existsSync(lockFile)) {
    try {
      lockAfterRecover = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    } catch {
      lockAfterRecover = null;
    }
  }
  assertCheck(
    entry,
    'stale upgrade lock from a crashed shell is recovered as aborted',
    recovered[0]?.data?.result === 'aborted' &&
      recovered[0]?.data?.ownerPid === 999999 &&
      (lockAfterRecover === null || lockAfterRecover.owner?.pid !== 999999),
    { event: recovered[0]?.data, lockAfter: lockAfterRecover },
  );
  snapshotUpgradeState(ctx, entry, 'H3-lock-recovered');
  const activeHealth = await waitVariantActive(ctx, k2, { timeoutMs: 60_000, notPid: oldPid });
  const newPid = activeHealth.body.pid;
  entry.evidence.newPid = newPid;
  assertCheck(entry, 'old K1 server exits after recovery switches to K2', await waitDead(oldPid, 8000), { oldPid });
  await waitLogAfter(ctx, markRelaunch, (line) => line.msg === 'window_loaded', 20_000, 'H3 relaunch window_loaded');
  await waitLogAfter(
    ctx,
    markRelaunch,
    (line) => line.msg === 'server_upgrade_completed' && line.data?.manual === false,
    20_000,
    'H3 completed',
  );
  const stateAfter = readUpgradeStateJson(ctx);
  const ui = await readUiState(relaunch.debugPort);
  snapshotUpgradeState(ctx, entry, 'H3-after-switch');
  assertCheck(
    entry,
    'recovered shell continues to the deferred switch and clears pending',
    healthCheck(activeHealth, k2) &&
      activeHealth.body.pid !== oldPid &&
      stateAfter?.pending === null &&
      stateAfter?.active?.buildKey === k2.buildKey &&
      stateAfter?.active?.pid === newPid &&
      ui.prefsStatus === 200 &&
      ui.marker === k2.uiMarker &&
      runtimeServerRows(ctx).length === 1,
    { health: activeHealth.body, state: stateAfter, ui, servers: runtimeServerRows(ctx) },
  );
  entry.evidence.screenshot = await cdpScreenshot(relaunch.debugPort, path.join(ARTIFACT_DIR, 'H3-after-recovery.png'));
  recordUpgradeEvidence(ctx, entry, upgradeEventFilter);
  await stopServerCleanly(ctx, entry);
}

async function runH4(ctx, entry) {
  const k1 = acceptanceVariants().K1;
  const k2 = await ensureVariantApp('K2');
  const debug0 = await freePort();
  const shell0 = spawnAppShell(ctx, { env: variantEnv(ctx, 'h4-k1'), debugPort: debug0, appPath: ctx.appPath });
  const health1 = await waitHealth(ctx, 60_000, { label: 'H4 K1 health' });
  const oldPid = health1.body.pid;
  const oldIdentity = psIdentity(oldPid);
  await waitLogAfter(ctx, 0, (line) => line.msg === 'window_loaded', 20_000, 'H4 K1 window_loaded');
  assertCheck(entry, 'K1 shell exits leaving the K1 server', await stopShellProcess(ctx, shell0.pid));

  const shell1 = await launchVariantShell(ctx, k2, 'h4-k2');
  entry.evidence.shellK2Pid = shell1.shell.pid;
  await waitLogAfter(ctx, shell1.mark, (line) => line.msg === 'window_loaded', 20_000, 'H4 K2 window_loaded');
  await waitVariantPending(ctx, k2, 45_000);
  assertCheck(entry, 'K2 shell exits after registering pending K2', await stopShellProcess(ctx, shell1.shell.pid));

  const stateFile = path.join(ctx.home, 'runtime', 'upgrade.json');
  const baseState = readUpgradeStateJson(ctx);
  const nowIso = new Date().toISOString();
  const backoffNext = new Date(Date.now() + 3600_000).toISOString();
  const backoffState = {
    ...baseState,
    pending: {
      ...baseState.pending,
      status: 'backoff',
      attempts: 1,
      nextEligibleAt: backoffNext,
      lastAttempt: { at: nowIso, result: 'rolled_back', reason: 'exited', manual: false, rolledBack: true },
    },
  };
  fs.writeFileSync(stateFile, `${JSON.stringify(backoffState, null, 2)}\n`, { mode: 0o600 });

  const markBackoff = markLogs(ctx);
  const shellBackoff = await launchVariantShell(ctx, k2, 'h4-backoff');
  entry.evidence.shellBackoffPid = shellBackoff.shell.pid;
  await waitLogAfter(
    ctx,
    shellBackoff.mark,
    (line) => line.msg === 'window_loaded',
    20_000,
    'H4 backoff window_loaded',
  );
  await sleep(14_000);
  const healthBackoff = await fetchHealth(ctx.port, ctx.token);
  const stateBackoff = readUpgradeStateJson(ctx);
  const eventsBackoff = readJsonl(desktopLogFile(ctx)).slice(markBackoff);
  snapshotUpgradeState(ctx, entry, 'H4-backoff');
  assertCheck(
    entry,
    'restart with backoff in the future keeps the old K1 server and does not retry early',
    healthBackoff.ok &&
      healthBackoff.body.pid === oldPid &&
      healthBackoff.body.runtimeBuildKey === k1.buildKey &&
      stateBackoff?.pending?.status === 'backoff' &&
      stateBackoff.pending.attempts === 1 &&
      stateBackoff.pending.nextEligibleAt === backoffNext &&
      stateBackoff.pending.target?.buildKey === k2.buildKey &&
      !eventsBackoff.some((line) => line.msg === 'server_upgrade_started') &&
      !eventsBackoff.some((line) => line.msg === 'server_upgrade_completed') &&
      runtimeServerRows(ctx).length === 1 &&
      runtimeServerRows(ctx)[0].pid === oldPid,
    {
      health: healthBackoff.body,
      pending: stateBackoff?.pending,
      events: eventsBackoff.map((line) => line.msg),
      servers: runtimeServerRows(ctx),
    },
  );
  assertCheck(entry, 'backoff shell exits before paused restart', await stopShellProcess(ctx, shellBackoff.shell.pid));

  const fallback = {
    buildKey: k1.buildKey,
    depsKey: k1.depsKey,
    buildId: k1.buildId,
    appVersion: k1.version,
    builtAt: k1.builtAt,
    platform: process.platform,
    arch: process.arch,
    runtimeDir: `runtime/${k1.runtimeDirName}`,
  };
  const pausedNext = new Date(Date.now() - 60_000).toISOString();
  const pausedState = {
    ...backoffState,
    pending: {
      ...backoffState.pending,
      status: 'paused',
      attempts: 3,
      nextEligibleAt: pausedNext,
      fallback,
      lastAttempt: { at: nowIso, result: 'failed', reason: 'rollback_exited', manual: false, rolledBack: false },
    },
  };
  fs.writeFileSync(stateFile, `${JSON.stringify(pausedState, null, 2)}\n`, { mode: 0o600 });

  const markPaused = markLogs(ctx);
  const shellPaused = await launchVariantShell(ctx, k2, 'h4-paused');
  entry.evidence.shellPausedPid = shellPaused.shell.pid;
  await waitLogAfter(ctx, shellPaused.mark, (line) => line.msg === 'window_loaded', 20_000, 'H4 paused window_loaded');
  await sleep(14_000);
  const healthPaused = await fetchHealth(ctx.port, ctx.token);
  const statePaused = readUpgradeStateJson(ctx);
  const eventsPaused = readJsonl(desktopLogFile(ctx)).slice(markPaused);
  const identityPaused = psIdentity(oldPid);
  snapshotUpgradeState(ctx, entry, 'H4-paused');
  assertCheck(
    entry,
    'restart with paused pending keeps the same K1 server and never retries automatically',
    healthPaused.ok &&
      healthPaused.body.pid === oldPid &&
      healthPaused.body.runtimeBuildKey === k1.buildKey &&
      identityPaused?.lstart === oldIdentity?.lstart &&
      statePaused?.pending?.status === 'paused' &&
      statePaused.pending.attempts === 3 &&
      statePaused.pending.nextEligibleAt === pausedNext &&
      statePaused.pending.fallback?.buildKey === k1.buildKey &&
      statePaused.pending.target?.buildKey === k2.buildKey &&
      !eventsPaused.some((line) => line.msg === 'server_upgrade_started') &&
      !eventsPaused.some((line) => line.msg === 'server_upgrade_completed') &&
      runtimeServerRows(ctx).length === 1 &&
      runtimeServerRows(ctx)[0].pid === oldPid,
    {
      health: healthPaused.body,
      pending: statePaused?.pending,
      events: eventsPaused.map((line) => line.msg),
      servers: runtimeServerRows(ctx),
    },
  );
  recordUpgradeEvidence(ctx, entry, upgradeEventFilter);
  await stopServerCleanly(ctx, entry);
}

async function runH5(ctx, entry) {
  const k1 = acceptanceVariants().K1;
  const k2 = await ensureVariantApp('K2');
  const debugK1 = await freePort();
  const shellK1 = spawnAppShell(ctx, { env: variantEnv(ctx, 'h5-k1'), debugPort: debugK1, appPath: ctx.appPath });
  entry.evidence.shellK1Pid = shellK1.pid;
  const health1 = await waitHealth(ctx, 60_000, { label: 'H5 K1 health' });
  const oldPid = health1.body.pid;
  await waitLogAfter(ctx, 0, (line) => line.msg === 'window_loaded', 20_000, 'H5 K1 window_loaded');

  const shellK2 = await launchVariantShell(ctx, k2, 'h5-k2');
  entry.evidence.shellK2Pid = shellK2.shell.pid;
  await waitLogAfter(ctx, shellK2.mark, (line) => line.msg === 'window_loaded', 20_000, 'H5 K2 window_loaded');
  const pending = await waitVariantPending(ctx, k2, 45_000);
  entry.evidence.pendingBeforeStop = pending.state.pending;

  const markStop = markLogs(ctx);
  const stopResponse = await apiRequest(ctx.port, ctx.token, '/api/server/stop', {
    method: 'POST',
    body: { confirm: true },
    timeoutMs: 3000,
  });
  assertCheck(entry, 'explicit stop API accepted while K2 is pending', stopResponse.status === 200, stopResponse.body);
  assertCheck(entry, 'old K1 server exits on explicit stop', await waitDead(oldPid, 10_000), { oldPid });
  await waitLogAfter(
    ctx,
    markStop,
    (line) => line.msg === 'server_intentional_stop_detected' && line.data?.reason === 'api',
    15_000,
    'H5 intentional stop detected',
  );
  await sleep(4000);
  const healthStopped = await fetchHealth(ctx.port, ctx.token, 800);
  const stateStopped = readUpgradeStateJson(ctx);
  const eventsStopped = readJsonl(desktopLogFile(ctx)).slice(markStop);
  snapshotUpgradeState(ctx, entry, 'H5-stopped');
  assertCheck(
    entry,
    'explicit stop keeps the stopped state without auto-starting a new server',
    !healthStopped.ok &&
      runtimeServerRows(ctx).length === 0 &&
      stateStopped?.pending?.status === 'pending' &&
      stateStopped.pending.attempts === 0 &&
      stateStopped.pending.target?.buildKey === k2.buildKey &&
      stateStopped.active?.buildKey === k1.buildKey &&
      !eventsStopped.some((line) => line.msg === 'server_upgrade_started') &&
      !eventsStopped.some((line) => line.msg === 'server_upgrade_completed') &&
      psRows().every((row) => !(row.command.includes(`${ctx.home}/runtime/`) && row.command.includes('src/index.ts'))),
    {
      health: healthStopped.body,
      pending: stateStopped?.pending,
      events: eventsStopped.map((line) => line.msg),
      servers: runtimeServerRows(ctx),
    },
  );
  assertCheck(
    entry,
    'stopped shells exit before reopen',
    (await stopShellProcess(ctx, shellK1.pid)) && (await stopShellProcess(ctx, shellK2.shell.pid)),
  );

  const markReopen = markLogs(ctx);
  const reopen = await launchVariantShell(ctx, k2, 'h5-reopen');
  entry.evidence.reopenPid = reopen.shell.pid;
  const reopenedHealth = await waitHealth(ctx, 60_000, { needle: ctx.home, notPid: oldPid, label: 'H5 reopen health' });
  const newPid = reopenedHealth.body.pid;
  await waitLogAfter(
    ctx,
    markReopen,
    (line) =>
      line.msg === 'server_attach' &&
      line.data?.mode === 'spawned' &&
      line.data?.appVersion === k2.version &&
      line.data?.serverPid === newPid,
    20_000,
    'H5 reopen spawned attach',
  );
  await waitLogAfter(ctx, markReopen, (line) => line.msg === 'window_loaded', 20_000, 'H5 reopen window_loaded');
  const cleared = await waitLogAfter(
    ctx,
    markReopen,
    (line) => line.msg === 'server_upgrade_cleared' && line.data?.reason === 'active_matches_target',
    20_000,
    'H5 cleared pending',
  );
  const stateReopened = await waitUntil(
    () => {
      const state = readUpgradeStateJson(ctx);
      return state?.active?.buildKey === k2.buildKey && state?.pending === null ? state : undefined;
    },
    15_000,
    'H5 reopened state',
    200,
  );
  const ui = await readUiState(reopen.debugPort);
  snapshotUpgradeState(ctx, entry, 'H5-reopen');
  assertCheck(
    entry,
    'reopening the K2 shell starts the preferred K2 runtime and clears pending',
    healthCheck(reopenedHealth, k2) &&
      newPid !== oldPid &&
      Boolean(psIdentity(newPid)?.command.includes(`${runtimeDirOf(ctx, k2)}/server/src/index.ts`)) &&
      stateReopened.active.pid === newPid &&
      cleared[0]?.data?.targetBuildKey === k2.buildKey &&
      ui.prefsStatus === 200 &&
      ui.marker === k2.uiMarker &&
      runtimeServerRows(ctx).length === 1 &&
      runtimeServerRows(ctx)[0].pid === newPid,
    {
      health: reopenedHealth.body,
      state: stateReopened,
      cleared: cleared[0]?.data,
      ui,
      servers: runtimeServerRows(ctx),
    },
  );
  entry.evidence.screenshot = await cdpScreenshot(reopen.debugPort, path.join(ARTIFACT_DIR, 'H5-reopen.png'));
  recordUpgradeEvidence(ctx, entry, upgradeEventFilter);
  await stopServerCleanly(ctx, entry);
}

async function runH6(ctx, entry) {
  const k1 = acceptanceVariants().K1;
  const k2 = await ensureVariantApp('K2');
  const shellK2 = await launchVariantShell(ctx, k2, 'h6-k2');
  entry.evidence.shellK2Pid = shellK2.shell.pid;
  const healthK2 = await waitHealth(ctx, 60_000, { label: 'H6 K2 health' });
  const k2Pid = healthK2.body.pid;
  await waitLogAfter(ctx, shellK2.mark, (line) => line.msg === 'window_loaded', 20_000, 'H6 K2 window_loaded');
  await waitActiveBuild(ctx, k2.buildKey);
  assertCheck(entry, 'K2 shell spawns the active K2 server', healthCheck(healthK2, k2), healthK2.body);

  const markOld = markLogs(ctx);
  const debugK1 = await freePort();
  const shellK1 = spawnAppShell(ctx, {
    env: variantEnv(ctx, 'h6-k1'),
    debugPort: debugK1,
    appPath: ctx.appPath,
  });
  entry.evidence.shellK1Pid = shellK1.pid;
  await waitLogAfter(
    ctx,
    markOld,
    (line) => line.msg === 'server_build_mismatch' && line.data?.relation === 'newer',
    25_000,
    'H6 K1 mismatch newer',
  );
  const skipped = await waitLogAfter(
    ctx,
    markOld,
    (line) => line.msg === 'server_upgrade_skipped' && line.data?.reason === 'active_newer',
    20_000,
    'H6 K1 skip active_newer',
  );
  await waitLogAfter(ctx, markOld, (line) => line.msg === 'window_loaded', 20_000, 'H6 K1 window_loaded');
  const uiBefore = await readUiState(debugK1);
  const markAfterAttach = readJsonl(desktopLogFile(ctx)).length;
  await sleep(13_000);
  const healthAfter = await fetchHealth(ctx.port, ctx.token);
  const stateAfter = readUpgradeStateJson(ctx);
  const eventsAfter = readJsonl(desktopLogFile(ctx)).slice(markAfterAttach);
  snapshotUpgradeState(ctx, entry, 'H6-no-downgrade');
  assertCheck(
    entry,
    'rollback-installed old K1 shell never downgrades the K2 server automatically',
    skipped[0]?.data?.ownBuildKey === k1.buildKey &&
      skipped[0]?.data?.activeBuildKey === k2.buildKey &&
      alive(shellK1.pid) &&
      uiBefore.hasToken &&
      uiBefore.prefsStatus === 200 &&
      uiBefore.appVersion === k1.version &&
      healthAfter.ok &&
      healthAfter.body.pid === k2Pid &&
      healthAfter.body.runtimeBuildKey === k2.buildKey &&
      stateAfter?.active?.buildKey === k2.buildKey &&
      stateAfter?.active?.pid === k2Pid &&
      stateAfter?.pending === null &&
      !eventsAfter.some((line) => line.msg === 'server_upgrade_started') &&
      !eventsAfter.some((line) => line.msg === 'server_upgrade_completed') &&
      runtimeServerRows(ctx).length === 1 &&
      runtimeServerRows(ctx)[0].pid === k2Pid,
    {
      skipped: skipped[0]?.data,
      health: healthAfter.body,
      state: stateAfter,
      events: eventsAfter.map((line) => line.msg),
      ui: uiBefore,
      servers: runtimeServerRows(ctx),
    },
  );
  entry.evidence.screenshot = await cdpScreenshot(debugK1, path.join(ARTIFACT_DIR, 'H6-old-shell.png'));
  recordUpgradeEvidence(ctx, entry, upgradeEventFilter);
  await stopServerCleanly(ctx, entry);
}

/* --------------------------------- run all --------------------------------- */

const report = {
  startedAt: new Date().toISOString(),
  finishedAt: null,
  platform: { platform: process.platform, arch: process.arch, node: process.version },
  app: APP_ARG,
  repoRoot,
  artifactDir: ARTIFACT_DIR,
  scenarios: [],
  summary: { total: 0, passed: 0, failed: 0 },
};

fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
fs.mkdirSync(ARTIFACT_DIR, { recursive: true });

try {
  if (!process.versions.node) throw new Error('node unavailable');
  if (process.platform !== 'darwin') throw new Error('主线验收脚本仅支持 macOS');
  if (!fs.existsSync(path.join(APP_ARG, 'Contents', 'MacOS', 'Hermit'))) {
    throw new Error(`找不到打包 App：${APP_ARG}（先运行 pnpm desktop:dist:arm64:fast）`);
  }
  const cases = [
    ['A', 'restart shell keeps server pid and live run (runtime copy)', runA],
    ['B', 'install replacement keeps server pid and live run without STAGE_DIR', runB],
    ['C', 'fast build/install chain and update mock', runC],
    ['D1', 'explicit stop, multi-shell, single-instance, draining, reopen', runD1],
    ['D2', 'stale server.json/lock/stop marker keep unrelated process safe', runD2],
    ['D3', 'foreign port refusal keeps occupant alive', runD3],
    ['D4', 'token mismatch refusal keeps server and token intact', runD4],
    ['D5', 'old server probe (no new fields/capabilities) is adopted', runD5],
    ['D6', 'half-dead SIGSTOP server recovered after grace', runD6],
    ['D7', 'install --force kills stopped shell, previous exit is warn only', runD7],
    ['D8', 'server crash without marker is restarted by shell', runD8],
    ['E', 'deferred runtime upgrade: pending, idle auto switch, same-version rebuild', runE],
    ['F1', 'upgrade failure rolls back to K1, backs off and does not retry', runF1],
    ['F2', 'failed rollback pauses, falls back to K1 after restore', runF2],
    ['F3', 'prepare failure keeps the old K1 server running', runF3],
    ['G', 'manual switch confirm/cancel, idle direct, legacy signal, downgrade', runG],
    ['H1', 'old shell on newer server skips without downgrade or pending overwrite', runH1],
    ['H2', 'two slice-4 shells share one switch and the other reattaches', runH2],
    ['H3', 'crashed shell stale lock is recovered and deferred switch completes', runH3],
    ['H4', 'backoff and paused survive restart without early retry', runH4],
    ['H5', 'explicit stop while pending then reopen starts K2 and clears pending', runH5],
    ['H6', 'old App on newer server does not auto downgrade', runH6],
    ['I', 'portable runtime: node preparation, replacement survival, legacy Electron fixture', runI],
    ['J', 'cross-type rollback and runtime GC protection/cleanup', runJ],
    ['K', 'service manager collaboration with fake launchd', runK],
  ];
  for (const [id, title, fn] of cases) {
    if (!selected(id)) continue;
    await runCase(id, title, fn);
  }
} catch (error) {
  console.error(`[lifecycle] fatal: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  cleanupVariantApps();
  report.finishedAt = new Date().toISOString();
  report.summary.total = report.scenarios.length;
  report.summary.passed = report.scenarios.filter((scenario) => scenario.pass).length;
  report.summary.failed = report.summary.total - report.summary.passed;
  report.pass = report.summary.failed === 0 && report.summary.total > 0;
  fs.writeFileSync(OUT_FILE, `${JSON.stringify(report, null, 2)}\n`);
  log(`report ${OUT_FILE}`);
  log(`summary total=${report.summary.total} passed=${report.summary.passed} failed=${report.summary.failed}`);
  if (!report.pass && !process.exitCode) process.exitCode = 1;
}
