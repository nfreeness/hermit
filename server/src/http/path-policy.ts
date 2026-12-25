import { realpathSync } from 'node:fs';
import { realpath as realpathAsync } from 'node:fs/promises';
import path from 'node:path';
import { HOME, STATE_DIR } from '../config.js';

/**
 * Paths a prose file reference must not reach.
 *
 * The reader may open a path outside the project: a model-written reference
 * can name `/tmp/report.pdf` or `~/Downloads/archive.zip`, and refusing those
 * would make the feature useless for anything the project did not create. The
 * denial is therefore a list of roots, not a project containment check: OS
 * directories, credential stores, browser profiles and Hermit's own state.
 * Callers hand in a realpath, so a symlink inside the project that points at
 * one of these roots is caught here too.
 */

/** POSIX system directories; none holds user work a reference should open. */
const POSIX_SYSTEM_ROOTS = [
  '/etc',
  '/private/etc',
  '/usr',
  '/bin',
  '/sbin',
  '/System',
  '/Library',
  '/private/var/db',
  '/var/db',
  '/private/var/root',
  '/var/root',
  '/var/log',
  '/dev',
  '/proc',
  '/sys',
  '/root',
  '/boot',
];

/**
 * Secret stores below the home directory: dev-tool credentials and agent
 * tokens. Directories are blocked whole; single files are listed so a broader
 * sibling directory (`.cargo` binaries, `.config` themes) stays reachable.
 */
const HOME_SECRET_DIRS = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.azure',
  '.password-store',
  '.config/gcloud',
  '.config/gh',
  '.config/op',
  '.config/sops',
  '.config/1Password',
  '.config/pip',
  '.config/rclone',
  // Hermit's own tokens, devices and audit log; both the production and dev
  // instance directories are blocked even when STATE_DIR points elsewhere.
  '.hermit-ai',
  '.hermit-ai-dev',
];

const HOME_SECRET_FILES = [
  '.npmrc',
  '.netrc',
  '.git-credentials',
  '.pypirc',
  '.vault-token',
  '.gem/credentials',
  '.boto',
  '.s3cfg',
  '.yarnrc',
  '.yarnrc.yml',
  '.cargo/credentials',
  '.cargo/credentials.toml',
  '.m2/settings.xml',
  '.m2/settings-security.xml',
  '.terraform.d/credentials.tfrc.json',
  '.config/git/credentials',
  '.config/containers/auth.json',
  '.docker/config.json',
  '.claude/.credentials.json',
];

/** Windows system roots, built from the environment so relocations are covered. */
function windowsSystemRoots(env: NodeJS.ProcessEnv): string[] {
  return [
    env.SystemRoot ?? 'C:\\Windows',
    env.ProgramFiles ?? 'C:\\Program Files',
    env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)',
    env.ProgramData ?? 'C:\\ProgramData',
    env.SystemDrive ? `${env.SystemDrive}\\Recovery` : 'C:\\Recovery',
  ];
}

/** Windows credential stores outside the home-directory dotfile layout. */
function windowsSecretRoots(env: NodeJS.ProcessEnv): string[] {
  return env.APPDATA
    ? [
        // DPAPI master keys and certificate private keys: decrypting any
        // protected credential starts in one of these stores.
        path.win32.join(env.APPDATA, 'Microsoft', 'Protect'),
        path.win32.join(env.APPDATA, 'Microsoft', 'Crypto'),
        path.win32.join(env.APPDATA, 'Microsoft', 'Vault'),
      ]
    : [];
}

/** Browser profiles and OS key stores; their files hold cookies and passwords. */
function browserRoots(platform: NodeJS.Platform, home: string, env: NodeJS.ProcessEnv): string[] {
  if (platform === 'darwin') {
    const support = path.posix.join(home, 'Library', 'Application Support');
    return [
      path.posix.join(support, 'Google', 'Chrome'),
      path.posix.join(support, 'Google', 'Chrome Beta'),
      path.posix.join(support, 'Google', 'Chrome Canary'),
      path.posix.join(support, 'Chromium'),
      path.posix.join(support, 'Firefox'),
      path.posix.join(support, 'LibreWolf'),
      path.posix.join(support, 'Microsoft Edge'),
      path.posix.join(support, 'BraveSoftware'),
      path.posix.join(support, 'Arc'),
      path.posix.join(support, 'Vivaldi'),
      path.posix.join(support, 'com.operasoftware.Opera'),
      path.posix.join(home, 'Library', 'Safari'),
      path.posix.join(home, 'Library', 'Cookies'),
      path.posix.join(home, 'Library', 'Keychains'),
    ];
  }
  if (platform === 'win32') {
    const roots: string[] = [];
    const join = path.win32.join;
    if (env.LOCALAPPDATA) {
      roots.push(
        join(env.LOCALAPPDATA, 'Google', 'Chrome'),
        join(env.LOCALAPPDATA, 'Microsoft', 'Edge'),
        join(env.LOCALAPPDATA, 'BraveSoftware'),
        join(env.LOCALAPPDATA, 'Vivaldi'),
        join(env.LOCALAPPDATA, 'Programs', 'Opera'),
        join(env.LOCALAPPDATA, 'Opera Software'),
        join(env.LOCALAPPDATA, 'Microsoft', 'Credentials'),
      );
    }
    if (env.APPDATA) {
      roots.push(
        join(env.APPDATA, 'Mozilla', 'Firefox'),
        join(env.APPDATA, 'Opera Software'),
        join(env.APPDATA, 'Microsoft', 'Credentials'),
      );
    }
    return roots;
  }
  return [
    path.posix.join(home, '.config', 'google-chrome'),
    path.posix.join(home, '.config', 'google-chrome-beta'),
    path.posix.join(home, '.config', 'google-chrome-unstable'),
    path.posix.join(home, '.config', 'chromium'),
    path.posix.join(home, '.config', 'microsoft-edge'),
    path.posix.join(home, '.config', 'BraveSoftware'),
    path.posix.join(home, '.config', 'vivaldi'),
    path.posix.join(home, '.config', 'opera'),
    path.posix.join(home, '.mozilla'),
    path.posix.join(home, '.local', 'share', 'keyrings'),
    path.posix.join(home, 'snap', 'firefox'),
    path.posix.join(home, 'snap', 'chromium'),
    path.posix.join(home, '.var', 'app', 'org.mozilla.firefox'),
    path.posix.join(home, '.var', 'app', 'com.google.Chrome'),
    path.posix.join(home, '.var', 'app', 'org.chromium.Chromium'),
    path.posix.join(home, '.var', 'app', 'com.brave.Browser'),
    path.posix.join(home, '.var', 'app', 'com.microsoft.Edge'),
    path.posix.join(home, '.var', 'app', 'com.opera.Opera'),
  ];
}

interface PathPolicyOptions {
  platform?: NodeJS.Platform;
  home?: string;
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
}

/** Every root the open and preview routes refuse, for one host (raw spellings). */
function rawBlockedRoots(options: PathPolicyOptions = {}): string[] {
  const platform = options.platform ?? process.platform;
  const home = options.home ?? HOME;
  const stateDir = options.stateDir ?? STATE_DIR;
  const env = options.env ?? process.env;
  const join = platform === 'win32' ? path.win32.join : path.posix.join;
  const roots =
    platform === 'win32' ? windowsSystemRoots(env) : [...POSIX_SYSTEM_ROOTS, ...browserRoots(platform, home, env)];
  if (platform === 'win32') {
    roots.push(...browserRoots(platform, home, env), ...windowsSecretRoots(env));
  }
  for (const dir of HOME_SECRET_DIRS) roots.push(join(home, ...dir.split('/')));
  for (const file of HOME_SECRET_FILES) roots.push(join(home, ...file.split('/')));
  roots.push(stateDir);
  return roots;
}

function blockedRoots(options: PathPolicyOptions = {}): string[] {
  return canonicalRoots(rawBlockedRoots(options));
}

const asyncRootsCache = new Map<string, string[]>();

async function blockedRootsAsync(options: PathPolicyOptions = {}): Promise<string[]> {
  const raw = rawBlockedRoots(options);
  const key = raw.join('\u0000');
  const cached = asyncRootsCache.get(key);
  if (cached) return cached;
  const out = new Set(raw);
  await Promise.all(
    raw.map(async (root) => {
      try {
        out.add(await realpathAsync(root));
      } catch {
        /* root does not exist on this host */
      }
    }),
  );
  const roots = [...out];
  if (asyncRootsCache.size >= 64) asyncRootsCache.clear();
  asyncRootsCache.set(key, roots);
  return roots;
}

/**
 * Add each root's real spelling. The caller compares realpaths, and macOS
 * reports `/private/tmp/...` for anything under `/tmp`; a root spelled through
 * the symlink would otherwise never match its own files. Missing roots (a
 * browser that is not installed) keep only their lexical spelling.
 */
function canonicalRoots(roots: string[]): string[] {
  const out = new Set(roots);
  for (const root of roots) {
    try {
      out.add(realpathSync(root));
    } catch {
      /* root does not exist on this host */
    }
  }
  return [...out];
}

/**
 * Fold a Windows spelling onto a local drive path. Realpath keeps UNC and device
 * namespace spellings as written, so `\\localhost\C$\Windows\...` would
 * otherwise compare unequal to `C:\Windows\...`. A device path that names a
 * volume by GUID or a raw device cannot be matched to a root at all; it is
 * refused outright rather than mapped somewhere arbitrary.
 */
function windowsComparable(value: string): { path: string; opaque: boolean } {
  let mapped = value.replace(/^\\\\\?\\UNC\\/i, '\\\\');
  if (/^\\\\[?.]\\/i.test(mapped)) {
    const drive = /^\\\\[?.]\\([A-Za-z]:[\\/].*)$/i.exec(mapped);
    if (!drive) return { path: mapped, opaque: true };
    mapped = drive[1]!;
  }
  // `\\host\C$\rest` is the admin share of that drive, local or remote; the
  // roots it may reach are system, credential and browser files either way.
  const admin = /^\\\\(?:[^\\]+)\\([A-Za-z])\$(?=[\\/]|$)/.exec(mapped);
  if (admin) {
    const rest = mapped.slice(admin[0].length) || '\\';
    mapped = `${admin[1]!.toUpperCase()}:${rest}`;
  }
  return { path: mapped, opaque: false };
}

/** Canonical spelling for comparison; Windows paths are case-insensitive. */
function comparable(value: string, platform: NodeJS.Platform): string {
  const p = platform === 'win32' ? path.win32 : path.posix;
  let resolved = p.resolve(value);
  if (resolved.length > 1 && resolved.endsWith(p.sep)) resolved = resolved.slice(0, -1);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Whether a canonical path sits inside a blocked root. The caller passes a
 * realpath, so symlinked spellings have already collapsed to their target.
 */
export function isBlockedPath(target: string, options: PathPolicyOptions = {}): boolean {
  const platform = options.platform ?? process.platform;
  const p = platform === 'win32' ? path.win32 : path.posix;
  let probe = target;
  if (platform === 'win32') {
    const folded = windowsComparable(target);
    if (folded.opaque) return true;
    probe = folded.path;
  }
  const normalized = comparable(probe, platform);
  for (const root of blockedRoots(options)) {
    const blocked = comparable(root, platform);
    if (normalized === blocked || normalized.startsWith(blocked + p.sep)) return true;
  }
  return false;
}

/** Async main-thread counterpart of {@link isBlockedPath}. */
export async function isBlockedPathAsync(target: string, options: PathPolicyOptions = {}): Promise<boolean> {
  const platform = options.platform ?? process.platform;
  const p = platform === 'win32' ? path.win32 : path.posix;
  let probe = target;
  if (platform === 'win32') {
    const folded = windowsComparable(target);
    if (folded.opaque) return true;
    probe = folded.path;
  }
  const normalized = comparable(probe, platform);
  for (const root of await blockedRootsAsync(options)) {
    const blocked = comparable(root, platform);
    if (normalized === blocked || normalized.startsWith(blocked + p.sep)) return true;
  }
  return false;
}
