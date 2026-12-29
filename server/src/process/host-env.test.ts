import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyBaselineEnv,
  childProcessEnv,
  hasHostSession,
  isBaselineEnv,
  isHostSessionEnv,
  launchWasInsideHostSession,
  resetLaunchEnvironment,
  stripHostSessionEnv,
} from './host-env.js';

/** A realistic slice of what a desktop app session hands its children. */
function desktopEnv(): NodeJS.ProcessEnv {
  return {
    PATH: '/usr/bin',
    HOME: '/Users/someone',
    CLAUDECODE: '1',
    CLAUDE_CODE_ENTRYPOINT: 'claude-desktop-3p',
    CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1',
    CLAUDE_CODE_HOST_AUTH_ENV_VAR: 'ANTHROPIC_AUTH_TOKEN',
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425',
    ANTHROPIC_AUTH_TOKEN: 'dummy',
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: '128000',
    CLAUDE_AGENT_SDK_VERSION: '0.3.310',
    AI_AGENT: 'claude-code_2-1-317_agent',
  };
}

test.beforeEach(() => resetLaunchEnvironment());

test('a host launch drops the whole namespace, transport included', () => {
  const env = desktopEnv();
  assert.equal(stripHostSessionEnv(env), true);
  for (const key of [
    'CLAUDECODE',
    'CLAUDE_CODE_ENTRYPOINT',
    'CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST',
    'CLAUDE_CODE_HOST_AUTH_ENV_VAR',
    'ANTHROPIC_BASE_URL',
    'ANTHROPIC_AUTH_TOKEN',
    'CLAUDE_CODE_MAX_OUTPUT_TOKENS',
    'CLAUDE_AGENT_SDK_VERSION',
    'AI_AGENT',
  ]) {
    assert.equal(env[key], undefined, `${key} should be gone`);
  }
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.HOME, '/Users/someone');
  assert.equal(launchWasInsideHostSession(), true);
});

test('the base URL alone is enough to lose a login, so it never survives', () => {
  const env = desktopEnv();
  stripHostSessionEnv(env);
  assert.equal(env.ANTHROPIC_BASE_URL, undefined);
});

test('a plain shell keeps the user configuration', () => {
  const env: NodeJS.ProcessEnv = {
    PATH: '/usr/bin',
    ANTHROPIC_BASE_URL: 'https://gateway.example.com',
    ANTHROPIC_API_KEY: 'dummy',
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: '32000',
  };
  assert.equal(stripHostSessionEnv(env), false);
  assert.equal(env.ANTHROPIC_BASE_URL, 'https://gateway.example.com');
  assert.equal(env.ANTHROPIC_API_KEY, 'dummy');
  assert.equal(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, '32000');
  assert.equal(launchWasInsideHostSession(), false);
});

test('a stale empty marker still counts as a host session', () => {
  const env: NodeJS.ProcessEnv = { CLAUDECODE: '', ANTHROPIC_BASE_URL: 'http://127.0.0.1:1' };
  assert.equal(hasHostSession(env), true);
  stripHostSessionEnv(env);
  assert.equal(env.ANTHROPIC_BASE_URL, undefined);
});

test('the unix socket marker alone identifies the host', () => {
  const env: NodeJS.ProcessEnv = {
    ANTHROPIC_UNIX_SOCKET: '/tmp/cc.sock',
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:1',
  };
  stripHostSessionEnv(env);
  assert.equal(env.ANTHROPIC_BASE_URL, undefined);
  assert.equal(env.ANTHROPIC_UNIX_SOCKET, undefined);
});

test('Hermit keeps the knobs it reads itself', () => {
  const env = desktopEnv();
  env.CLAUDE_BIN = '/opt/claude';
  env.CLAUDE_CONFIG_DIR = '/tmp/claude-config';
  stripHostSessionEnv(env);
  assert.equal(env.CLAUDE_BIN, '/opt/claude');
  assert.equal(env.CLAUDE_CONFIG_DIR, '/tmp/claude-config');
  assert.equal(isHostSessionEnv('CLAUDE_BIN'), false);
  assert.equal(isHostSessionEnv('CLAUDE_CODE_ENTRYPOINT'), true);
  assert.equal(isHostSessionEnv('PATH'), false);
});

test('the baseline keeps the OS environment', () => {
  const env: NodeJS.ProcessEnv = {
    PATH: '/usr/bin:/bin',
    HOME: '/Users/someone',
    USER: 'someone',
    SHELL: '/bin/zsh',
    TMPDIR: '/var/folders/x',
    LANG: 'zh_CN.UTF-8',
    LC_ALL: 'zh_CN.UTF-8',
    TZ: 'Asia/Shanghai',
    SSH_AUTH_SOCK: '/tmp/agent.sock',
    HTTPS_PROXY: 'http://127.0.0.1:7890',
  };
  applyBaselineEnv(env);
  assert.deepEqual(env, {
    PATH: '/usr/bin:/bin',
    HOME: '/Users/someone',
    USER: 'someone',
    SHELL: '/bin/zsh',
    TMPDIR: '/var/folders/x',
    LANG: 'zh_CN.UTF-8',
    LC_ALL: 'zh_CN.UTF-8',
    TZ: 'Asia/Shanghai',
    SSH_AUTH_SOCK: '/tmp/agent.sock',
    HTTPS_PROXY: 'http://127.0.0.1:7890',
  });
});

test("the baseline keeps Hermit's own configuration", () => {
  const env: NodeJS.ProcessEnv = {
    HERMIT_TOKEN: 'dummy',
    HERMIT_STATE_DIR: '/tmp/state',
    PORT: '8787',
    HOST: '::',
    CLAUDE_BIN: '/opt/claude',
    CLAUDE_CONFIG_DIR: '/tmp/claude',
    CODEX_BIN: '/opt/codex',
    CODEX_HOME: '/tmp/codex',
    NODE_ENV: 'production',
  };
  applyBaselineEnv(env);
  assert.equal(Object.keys(env).length, 9);
});

test('the baseline drops whatever the launching shell added', () => {
  const env: NodeJS.ProcessEnv = {
    PATH: '/usr/bin',
    ANTHROPIC_API_KEY: 'dummy',
    ANTHROPIC_BASE_URL: 'https://gateway.example.com',
    NODE_OPTIONS: '--inspect',
    VIRTUAL_ENV: '/tmp/venv',
    PYTHONPATH: '/tmp/py',
    npm_config_registry: 'https://example.com',
    VSCODE_PID: '1',
    GIT_DIR: '/tmp/git',
    ELECTRON_RUN_AS_NODE: '1',
  };
  applyBaselineEnv(env);
  assert.deepEqual(env, { PATH: '/usr/bin' });
});

test('the baseline decides by name, not by value', () => {
  assert.equal(isBaselineEnv('PATH'), true);
  assert.equal(isBaselineEnv('LC_CTYPE'), true);
  assert.equal(isBaselineEnv('HERMIT_ALLOWED_SOURCES'), true);
  assert.equal(isBaselineEnv('CLAUDE_CONFIG_DIR'), true);
  assert.equal(isBaselineEnv('CODEX_BIN'), true);
  assert.equal(isBaselineEnv('CODEX_HOME'), true);
  assert.equal(isBaselineEnv('ANTHROPIC_API_KEY'), false);
  assert.equal(isBaselineEnv('NODE_OPTIONS'), false);
});

test('the launch decision survives the cleanup', () => {
  stripHostSessionEnv(desktopEnv());
  assert.equal(launchWasInsideHostSession(), true);
  // A second call on an already-clean env must not flip the decision back.
  stripHostSessionEnv({ PATH: '/usr/bin' });
  assert.equal(launchWasInsideHostSession(), true);
});

test('child processes never inherit Hermit launch knobs or Electron flags', () => {
  const source: NodeJS.ProcessEnv = {
    PATH: '/usr/bin',
    PORT: '8787',
    HOST: '::',
    HERMIT_STATE_DIR: '/Users/someone/.hermit-ai',
    HERMIT_CONFIG_FILE: '/Users/someone/.hermit-ai/config.json',
    HERMIT_TOKEN: 'dummy',
    HERMIT_SERVICE_MANAGED: '1',
    HERMIT_SERVICE_LAUNCH_AGENTS_DIR: '/tmp/launch-agents',
    HERMIT_RUNTIME_GC_GRACE_MS: '5000',
    HERMIT_NODE_BINARY: '/Applications/Hermit.app/Contents/MacOS/node',
    HERMIT_CUSTOM_USER_VAR: 'keep-me',
    ELECTRON_RUN_AS_NODE: '1',
    CLAUDE_BIN: '/opt/claude',
    CLAUDE_CONFIG_DIR: '/tmp/claude-config',
    ANTHROPIC_API_KEY: 'dummy',
  };
  const clean = childProcessEnv(source);
  assert.deepEqual(clean, {
    PATH: '/usr/bin',
    HERMIT_CUSTOM_USER_VAR: 'keep-me',
    CLAUDE_BIN: '/opt/claude',
    CLAUDE_CONFIG_DIR: '/tmp/claude-config',
    ANTHROPIC_API_KEY: 'dummy',
  });
  // The source object is never mutated.
  assert.equal(source.HERMIT_STATE_DIR, '/Users/someone/.hermit-ai');
});

test("a task never sees Hermit's own listen address or port", () => {
  const clean = childProcessEnv({ PATH: '/usr/bin', PORT: '8787', HOST: '::' });
  assert.deepEqual(clean, { PATH: '/usr/bin' });
});

test('a host-launched process also drops the host namespace for its children', () => {
  stripHostSessionEnv({ CLAUDECODE: '1', ANTHROPIC_BASE_URL: 'http://127.0.0.1:1' });
  const clean = childProcessEnv({
    PATH: '/usr/bin',
    CLAUDE_CODE_ENTRYPOINT: 'claude-desktop-3p',
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:1',
    CLAUDE_BIN: '/opt/claude',
    CLAUDE_CONFIG_DIR: '/tmp/claude-config',
  });
  assert.deepEqual(clean, {
    PATH: '/usr/bin',
    CLAUDE_BIN: '/opt/claude',
    CLAUDE_CONFIG_DIR: '/tmp/claude-config',
  });
});

test('overrides can set and delete child environment keys', () => {
  const clean = childProcessEnv(
    { PATH: '/usr/bin', LC_ALL: 'en_US.UTF-8', KEEP: '1' },
    { LC_ALL: 'C', TZ: 'UTC', KEEP: undefined },
  );
  assert.deepEqual(clean, { PATH: '/usr/bin', LC_ALL: 'C', TZ: 'UTC' });
});
