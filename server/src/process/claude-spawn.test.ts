import assert from 'node:assert/strict';
import test from 'node:test';
import { resetLaunchEnvironment, stripHostSessionEnv } from './host-env.js';
import { sanitizeEnv } from './claude-spawn.js';

test.beforeEach(() => resetLaunchEnvironment());

test('a host launch keeps the SDK identity and drops the host transport', () => {
  stripHostSessionEnv({ CLAUDECODE: '1', ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425' });
  const clean = sanitizeEnv({
    PATH: '/usr/bin',
    CLAUDECODE: '1',
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425',
    ANTHROPIC_AUTH_TOKEN: 'dummy',
    CLAUDE_CODE_ENTRYPOINT: 'sdk-ts',
    CLAUDE_AGENT_SDK_VERSION: '0.3.310',
    ELECTRON_RUN_AS_NODE: '1',
  });
  assert.deepEqual(clean, {
    PATH: '/usr/bin',
    CLAUDE_CODE_ENTRYPOINT: 'sdk-ts',
    CLAUDE_AGENT_SDK_VERSION: '0.3.310',
  });
});

test('a plain launch passes the user configuration through', () => {
  const clean = sanitizeEnv({
    PATH: '/usr/bin',
    ANTHROPIC_BASE_URL: 'https://gateway.example.com',
    ANTHROPIC_API_KEY: 'dummy',
  });
  assert.equal(clean.ANTHROPIC_BASE_URL, 'https://gateway.example.com');
  assert.equal(clean.ANTHROPIC_API_KEY, 'dummy');
});

test('a host entrypoint other than sdk-ts is not SDK identity', () => {
  stripHostSessionEnv({ CLAUDECODE: '1' });
  const clean = sanitizeEnv({ CLAUDE_CODE_ENTRYPOINT: 'claude-desktop-3p' });
  assert.equal(clean.CLAUDE_CODE_ENTRYPOINT, undefined);
});

test('ELECTRON_ variables never reach the CLI', () => {
  const clean = sanitizeEnv({ ELECTRON_RUN_AS_NODE: '1', PATH: '/usr/bin' });
  assert.deepEqual(clean, { PATH: '/usr/bin' });
});

test('undefined values are skipped rather than stringified', () => {
  const clean = sanitizeEnv({ PATH: '/usr/bin', EMPTY: undefined });
  assert.deepEqual(clean, { PATH: '/usr/bin' });
});

test('Hermit launch knobs never reach the CLI', () => {
  const clean = sanitizeEnv({
    PATH: '/usr/bin',
    HERMIT_STATE_DIR: '/Users/someone/.hermit-ai',
    HERMIT_CONFIG_FILE: '/Users/someone/.hermit-ai/config.json',
    CLAUDE_BIN: '/opt/claude',
    CLAUDE_CONFIG_DIR: '/tmp/claude-config',
  });
  assert.deepEqual(clean, {
    PATH: '/usr/bin',
    CLAUDE_BIN: '/opt/claude',
    CLAUDE_CONFIG_DIR: '/tmp/claude-config',
  });
});

test('SDK identity from the supplied env survives a host launch', () => {
  stripHostSessionEnv({ CLAUDECODE: '1', ANTHROPIC_BASE_URL: 'http://127.0.0.1:1' });
  const clean = sanitizeEnv({
    PATH: '/usr/bin',
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:1',
    ANTHROPIC_AUTH_TOKEN: 'dummy',
    CLAUDE_CODE_ENTRYPOINT: 'sdk-ts',
    CLAUDE_AGENT_SDK_VERSION: '0.3.310',
    HERMIT_STATE_DIR: '/tmp/state',
  });
  assert.deepEqual(clean, {
    PATH: '/usr/bin',
    CLAUDE_CODE_ENTRYPOINT: 'sdk-ts',
    CLAUDE_AGENT_SDK_VERSION: '0.3.310',
  });
});
