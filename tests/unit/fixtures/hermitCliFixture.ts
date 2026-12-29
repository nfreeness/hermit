/**
 * Shared isolated fixture helpers for hermit CLI unit/integration tests.
 * Builds tiny portable stage directories from the real server/src with a
 * fixture Node runtime (symlink to the test Node) and pre-created deps so no
 * downloads or model calls happen.
 */
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { nodeKeyFor, stageManifest, type StageManifest } from '../../../packages/runtime/src/manifest.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');
const serverRoot = path.join(repoRoot, 'server');
const cliEntry = path.join(serverRoot, 'src', 'cli', 'index.ts');
const fakeClaudeCli = path.join(repoRoot, 'tests', 'fixtures', 'fake-claude-cli.mjs');

export function fixtureNodeKey(platform: string = process.platform, arch: string = process.arch): string {
  return nodeKeyFor(process.version.replace(/^v/, ''), platform, arch);
}

export interface StageOptions {
  root: string;
  version: string;
  builtAt?: string;
  webHtml?: string;
  indexSource?: string;
  extraNote?: string;
}

/** Regenerate SHA256SUMS exactly like the runtime archive generator (files only, sorted). */
export function writeStageSums(root: string): void {
  const lines: string[] = [];
  const walk = (dir: string, relativeDir: string): void => {
    const names = readdirSync(dir).sort();
    for (const name of names) {
      const relative = relativeDir ? `${relativeDir}/${name}` : name;
      if (!relativeDir && name === 'SHA256SUMS') continue;
      const full = path.join(dir, name);
      const stats = lstatSync(full);
      if (stats.isSymbolicLink()) continue;
      if (stats.isDirectory()) {
        walk(full, relative);
      } else if (stats.isFile()) {
        const sha256 = createHash('sha256').update(readFileSync(full)).digest('hex');
        lines.push(`${sha256}  ${relative}`);
      }
    }
  };
  walk(root, '');
  lines.sort();
  writeFileSync(path.join(root, 'SHA256SUMS'), `${lines.join('\n')}\n`);
}

export function buildStage(options: StageOptions): { manifest: StageManifest; root: string } {
  const root = options.root;
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  cpSync(path.join(serverRoot, 'src'), path.join(root, 'server', 'src'), { recursive: true });
  writeFileSync(
    path.join(root, 'server', 'package.json'),
    `${JSON.stringify({ name: '@hermit/server', version: options.version, type: 'module', private: true })}\n`,
  );
  if (options.indexSource !== undefined) {
    writeFileSync(path.join(root, 'server', 'src', 'index.ts'), options.indexSource);
  }
  if (options.extraNote !== undefined) {
    writeFileSync(path.join(root, 'server', 'runtime-build-note.txt'), `${options.extraNote}\n`);
  }
  mkdirSync(path.join(root, 'web', 'dist'), { recursive: true });
  writeFileSync(
    path.join(root, 'web', 'dist', 'index.html'),
    options.webHtml ?? '<!doctype html><title>Hermit</title>\n',
  );
  mkdirSync(path.join(root, 'node', 'bin'), { recursive: true });
  symlinkSync(process.execPath, path.join(root, 'node', 'bin', 'node'));
  const nodeKey = fixtureNodeKey();
  const nodeVersion = process.version.replace(/^v/, '');
  writeFileSync(
    path.join(root, 'node', '.hermit-node.json'),
    `${JSON.stringify({ format: 1, nodeKey, nodeVersion, platform: process.platform, arch: process.arch })}\n`,
  );
  writeFileSync(path.join(root, 'VERSION'), `${options.version}\n`);
  const manifest = stageManifest({
    stageRoot: root,
    targetPlatform: process.platform,
    targetArch: process.arch,
    version: options.version,
    ...(options.builtAt ? { builtAt: options.builtAt } : {}),
  });
  writeFileSync(path.join(root, '.hermit-stage.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  writeStageSums(root);
  return { manifest, root };
}

export function cloneStage(sourceRoot: string, targetRoot: string, mutate: (root: string) => void): void {
  rmSync(targetRoot, { recursive: true, force: true });
  cpSync(sourceRoot, targetRoot, { recursive: true, verbatimSymlinks: true });
  mutate(targetRoot);
  writeStageSums(targetRoot);
}

export function refreshStageManifest(root: string, options: { version: string; builtAt?: string }): StageManifest {
  writeFileSync(path.join(root, 'VERSION'), `${options.version}\n`);
  const manifest = stageManifest({
    stageRoot: root,
    targetPlatform: process.platform,
    targetArch: process.arch,
    version: options.version,
    ...(options.builtAt ? { builtAt: options.builtAt } : {}),
  });
  writeFileSync(path.join(root, '.hermit-stage.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  writeStageSums(root);
  return manifest;
}

/** Prepare an isolated home with pre-created deps so install never copies node_modules. */
export function prepareCliHome(home: string, depsKey: string): void {
  rmSync(home, { recursive: true, force: true });
  const depsDir = path.join(home, 'runtime', 'deps', depsKey);
  mkdirSync(depsDir, { recursive: true });
  symlinkSync(path.join(serverRoot, 'node_modules'), path.join(depsDir, 'node_modules'), 'dir');
  writeFileSync(path.join(depsDir, '.hermit-deps.json'), `${JSON.stringify({ format: 1, depsKey })}\n`);
  mkdirSync(path.join(home, 'claude'), { recursive: true });
  mkdirSync(path.join(home, 'codex'), { recursive: true });
}

export function cliEnv(home: string, port: number, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('HERMIT_') || key === 'CLAUDE_BIN' || key === 'CLAUDE_CONFIG_DIR' || key === 'CODEX_HOME') {
      delete env[key];
    }
  }
  for (const key of ['NODE_TEST_CONTEXT', 'NODE_OPTIONS', 'PORT', 'HOST']) delete env[key];
  env.HERMIT_DESKTOP_HOME = home;
  env.HERMIT_DESKTOP_PORT = String(port);
  env.CLAUDE_CONFIG_DIR = path.join(home, 'claude');
  env.CODEX_HOME = path.join(home, 'codex');
  env.CLAUDE_BIN = fakeClaudeCli;
  env.HERMIT_LOG_LEVEL = 'info';
  Object.assign(env, extra);
  return env;
}

export interface CliRunResult extends SpawnSyncReturns<string> {
  url?: string;
  json?: Record<string, any>;
}

export function runCliCommand(
  home: string,
  port: number,
  args: string[],
  options: { env?: Record<string, string>; timeout?: number; command?: string } = {},
): CliRunResult {
  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', cliEntry, '--home', home, '--port', String(port), ...args],
    {
      cwd: serverRoot,
      env: cliEnv(home, port, options.env),
      encoding: 'utf8',
      timeout: options.timeout ?? 120_000,
    },
  ) as CliRunResult;
  result.url = `http://127.0.0.1:${port}`;
  const parsed = parseJsonOutput(result.stdout);
  if (parsed) result.json = parsed;
  return result;
}

export function parseJsonOutput(stdout: string): Record<string, any> | null {
  const lines = stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const value = JSON.parse(lines[index]) as unknown;
      if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, any>;
    } catch {
      /* not json */
    }
  }
  return null;
}

export function readDesktopLog(home: string): Array<{ msg?: string; data?: Record<string, unknown>; level?: string }> {
  const file = path.join(home, 'logs', 'desktop.log');
  if (!existsSync(file)) return [];
  const events: Array<{ msg?: string; data?: Record<string, unknown>; level?: string }> = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      /* ignore malformed */
    }
  }
  return events;
}

export function readJsonFile<T = Record<string, any>>(file: string): T {
  return JSON.parse(readFileSync(file, 'utf8')) as T;
}
