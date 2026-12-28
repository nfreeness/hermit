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
const KEEP = process.argv.includes('--keep');
const VERBOSE = process.argv.includes('--verbose');

const SESSION_A = '11111111-1111-4111-8111-111111111111';
const SESSION_B = '22222222-2222-4222-8222-222222222222';
const SESSION_D1 = '33333333-3333-4333-8333-333333333333';
const SESSION_D7 = '77777777-7777-4777-8777-777777777777';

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

async function makeModifiedApp(baseApp, destination, { version, marker }) {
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
  const signArgs = ['--force', '--deep', '--sign', '-', '--options', 'runtime'];
  if (fs.existsSync(entitlements)) signArgs.push('--entitlements', entitlements);
  signArgs.push(destination);
  execFileSync('codesign', signArgs, { stdio: 'pipe' });
  if (fs.existsSync(entitlements)) fs.rmSync(entitlements, { force: true });
  verifyCodesign(destination);
  return { version, marker, path: destination };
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

function rememberShell(ctx, pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  ctx.shellPids.add(pid);
  if (!ctx.shellRecords.has(pid)) {
    const identity = psIdentity(pid);
    ctx.shellRecords.set(pid, {
      pid,
      lstart: identity?.lstart ?? null,
      command: identity?.command ?? '',
      needle: ctx.appPath,
    });
  }
}

function spawnAppShell(ctx, { env, debugPort, args = [] }) {
  const exe = path.join(ctx.appPath, 'Contents', 'MacOS', 'Hermit');
  const finalArgs = [...(debugPort ? [`--remote-debugging-port=${debugPort}`] : []), ...args];
  const child = spawn(exe, finalArgs, { env, detached: true, stdio: 'ignore' });
  child.unref();
  if (!child.pid) throw new Error('无法启动 Hermit 壳');
  rememberShell(ctx, child.pid);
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
  for (const row of psRows()) {
    if (
      policy.shellPidsForPath([row], ctx.appPath).length > 0 ||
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
        (live.command.includes(ctx.appPath) ||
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
  return SCENARIO_FILTER.some(
    (item) => item === id || (item === 'D' && id.startsWith('D')) || (item === 'ALL' && true),
  );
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
  assertCheck(entry, 'install retained exactly one backup while server runs', backups.length === 1, backups);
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
  ];
  for (const [id, title, fn] of cases) {
    if (!selected(id)) continue;
    await runCase(id, title, fn);
  }
} catch (error) {
  console.error(`[lifecycle] fatal: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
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
