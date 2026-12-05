/**
 * The server can be started from inside another Claude session: the desktop
 * app spawns it from its own process, and a developer may start it from a
 * terminal that is itself a Claude Code session.
 *
 * That host session injects its identity *and* its transport. `ANTHROPIC_BASE_URL`
 * points at a proxy that only exists while the host is alive, and
 * `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST` / `CLAUDE_CODE_HOST_AUTH_ENV_VAR` tell
 * the CLI its credentials come from there. A child CLI that inherits this stops
 * reading the keychain and reports `Not logged in · Please run /login`.
 *
 * Listing what the host injects cannot keep up with it — one release added
 * `ANTHROPIC_BASE_URL` and a name-by-name list silently missed it. So the rule
 * is by namespace, not by name: when a host marker is present, every
 * `ANTHROPIC_*` and `CLAUDE_*` variable belongs to that host and is dropped.
 * With no marker (launched from Finder, or from a plain shell) nothing is
 * touched and the user's own configuration passes through untouched.
 */

const HOST_MARKERS = [
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST',
  'CLAUDE_CODE_HOST_AUTH_ENV_VAR',
  'ANTHROPIC_UNIX_SOCKET',
];

/** Namespaces a host session owns wholesale. */
const HOST_NAMESPACE_RE = /^(?:ANTHROPIC_|CLAUDE_|CLAUDECODE$|AI_AGENT$)/;

/**
 * Hermit's own knobs inside the namespace. Stripping these would change how
 * Hermit itself behaves, and neither describes the host's session.
 */
const HERMIT_READS = new Set(['CLAUDE_BIN', 'CLAUDE_CONFIG_DIR']);

/**
 * Whether this process was started inside a host session, decided once from
 * the environment as it was before any cleanup. Spawn boundaries consult this
 * instead of re-testing `process.env`, which by then is already clean and
 * carries the SDK's own `sdk-ts` entrypoint.
 */
let launchedInsideHost = false;

export function hasHostSession(env: NodeJS.ProcessEnv): boolean {
  return HOST_MARKERS.some((key) => env[key] !== undefined);
}

export function isHostSessionEnv(key: string): boolean {
  return HOST_NAMESPACE_RE.test(key) && !HERMIT_READS.has(key);
}

/** True when the server inherited another Claude session's environment. */
export function launchWasInsideHostSession(): boolean {
  return launchedInsideHost;
}

/**
 * Drop the host session's namespace from `env` in place and remember that this
 * launch was a host launch. Returns whether a host session was found.
 */
export function stripHostSessionEnv(env: NodeJS.ProcessEnv): boolean {
  const host = hasHostSession(env);
  if (!host) return false;
  launchedInsideHost = true;
  for (const key of Object.keys(env)) {
    if (isHostSessionEnv(key)) delete env[key];
  }
  return true;
}

/** Test seam: forget the launch decision so one case cannot leak into the next. */
export function resetLaunchEnvironment(): void {
  launchedInsideHost = false;
}

/**
 * What a packaged app sees when it is launched from Finder: the launchd
 * baseline. A server started from a shell sees that shell's exports on top,
 * which is how another app's session (or a stray `NODE_OPTIONS`) reaches it.
 *
 * Keeping only the baseline makes both launch paths behave the same. Anything
 * a user means as configuration belongs in `~/.claude/settings.json` (its `env`
 * block) or Hermit's own settings, not in whatever shell happened to start us.
 * PATH is already normalised by the desktop shell, which resolves the login
 * shell's value before spawning the server.
 */
const OS_ENV = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'TMP',
  'TERM',
  'TZ',
  'LANG',
  'LANGUAGE',
  'SSH_AUTH_SOCK',
  '__CFBundleIdentifier',
  // A corporate TLS interception setup lives here, next to the proxy vars.
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
]);

const OS_ENV_RE = /^LC_[A-Z]+$/;

/** Hermit's own configuration, plus the knobs its scripts export. */
const HERMIT_ENV_RE = /^HERMIT_/;
const HERMIT_ENV = new Set(['PORT', 'HOST', 'CLAUDE_BIN', 'CLAUDE_CONFIG_DIR', 'CODEX_BIN', 'CODEX_HOME', 'NODE_ENV']);

export function isBaselineEnv(key: string): boolean {
  return OS_ENV.has(key) || OS_ENV_RE.test(key) || HERMIT_ENV_RE.test(key) || HERMIT_ENV.has(key);
}

/** Drop everything that is neither the OS baseline nor Hermit's own config. */
export function applyBaselineEnv(env: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(env)) {
    if (!isBaselineEnv(key)) delete env[key];
  }
}
