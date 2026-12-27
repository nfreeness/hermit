import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-subagent-provider-'));
const configDir = path.join(stateDir, 'claude');
const projectDir = path.join(configDir, 'projects', '-private-tmp-hermit-provider');
fs.mkdirSync(projectDir, { recursive: true });
process.env.HERMIT_STATE_DIR = stateDir;
process.env.CLAUDE_CONFIG_DIR = configDir;

// Registering the backend is what puts its provider behind the registry, as
// at server boot.
await import('./backend.js');
const { subagentProviderForSession } = await import('../agent/registry.js');
const { __seedSessionIndexForTests } = await import('../read-model/session-index.js');

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

const SESSION = 'subagent-provider';
const AGENT = 'agent_provider';
const CWD = '/private/tmp/hermit-provider';

function row(sessionId: string, value: Record<string, unknown>): string {
  return `${JSON.stringify({
    sessionId,
    cwd: CWD,
    isSidechain: false,
    isMeta: false,
    ...value,
  })}\n`;
}

const sessionFile = path.join(projectDir, `${SESSION}.jsonl`);
fs.writeFileSync(
  sessionFile,
  row(SESSION, {
    type: 'user',
    uuid: 'u1',
    timestamp: '2026-01-01T10:00:00.000Z',
    message: { role: 'user', content: 'go' },
  }),
);
__seedSessionIndexForTests([{ backend: 'claude-code', id: SESSION, file: sessionFile }]);
const subagentsDir = path.join(projectDir, SESSION, 'subagents');
fs.mkdirSync(subagentsDir, { recursive: true });
fs.writeFileSync(
  path.join(subagentsDir, `agent-${AGENT}.jsonl`),
  [
    row(AGENT, {
      type: 'user',
      uuid: 'u1',
      timestamp: '2026-01-01T10:00:01.000Z',
      message: { role: 'user', content: 'find the bug' },
    }),
    row(AGENT, {
      type: 'assistant',
      uuid: 'a1',
      parentUuid: 'u1',
      timestamp: '2026-01-01T10:00:03.000Z',
      message: { content: [{ type: 'text', text: 'found it' }] },
    }),
  ].join(''),
);
fs.writeFileSync(
  path.join(subagentsDir, `agent-${AGENT}.meta.json`),
  JSON.stringify({ agentType: 'Explore', description: 'find the bug' }),
);

test('the registry resolves the backend provider for a session', () => {
  const provider = subagentProviderForSession(SESSION);
  assert.ok(provider);
  const list = provider.list(SESSION);
  assert.equal(list.length, 1);
  assert.equal(list[0]?.agentId, AGENT);
  assert.equal(list[0]?.description, 'find the bug');
  assert.equal(list[0]?.agentType, 'Explore');
  assert.equal(list[0]?.status, 'completed');

  const detail = provider.detail(SESSION, AGENT);
  assert.ok(detail);
  assert.equal(detail.info.agentId, AGENT);
  assert.ok(detail.items.length > 0);
});

test('an unknown session has no provider', () => {
  assert.equal(subagentProviderForSession('missing-session'), null);
});

test('the provider names the session a subagent transcript belongs to', () => {
  const provider = subagentProviderForSession(SESSION);
  assert.ok(provider?.ownerOf);
  const file = path.join(projectDir, SESSION, 'subagents', `agent-${AGENT}.jsonl`);
  assert.equal(provider.ownerOf(AGENT, file), SESSION);
  // A session transcript itself is not a subagent file.
  assert.equal(provider.ownerOf(SESSION, path.join(projectDir, `${SESSION}.jsonl`)), null);
});
