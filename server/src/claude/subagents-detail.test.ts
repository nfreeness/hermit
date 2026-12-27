import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-subagent-detail-'));
const configDir = path.join(stateDir, 'claude');
const projectDir = path.join(configDir, 'projects', '-private-tmp-hermit-subagents');
fs.mkdirSync(projectDir, { recursive: true });
process.env.HERMIT_STATE_DIR = stateDir;
process.env.CLAUDE_CONFIG_DIR = configDir;

const { getSubagent } = await import('./subagents.js');
// Transcript files resolve through the harness registry, as at server boot.
await import('./backend.js');
const { __seedSessionIndexForTests } = await import('../read-model/session-index.js');

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

const SESSION = 'subagent-detail';
const CWD = '/private/tmp/hermit-subagents';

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
const subagentsDir = path.join(projectDir, SESSION, 'subagents');
fs.mkdirSync(subagentsDir, { recursive: true });
__seedSessionIndexForTests([{ backend: 'claude-code', id: SESSION, file: sessionFile }]);

test('getSubagent returns the agent transcript turns', () => {
  const agentId = 'agent_detail';
  fs.writeFileSync(
    path.join(subagentsDir, `agent-${agentId}.jsonl`),
    [
      row(agentId, {
        type: 'user',
        uuid: 'u1',
        parentUuid: null,
        timestamp: '2026-01-01T10:00:00.000Z',
        message: { role: 'user', content: 'find the bug' },
      }),
      row(agentId, {
        type: 'assistant',
        uuid: 'a1',
        parentUuid: 'u1',
        timestamp: '2026-01-01T10:00:05.000Z',
        message: {
          id: 'm1',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'text', text: 'found it' }],
        },
      }),
    ].join(''),
  );
  fs.writeFileSync(
    path.join(subagentsDir, `agent-${agentId}.meta.json`),
    JSON.stringify({ agentType: 'general-purpose', description: '找 bug', finished: true }),
  );
  fs.writeFileSync(
    sessionFile,
    row(SESSION, {
      type: 'user',
      uuid: 's1',
      timestamp: '2026-01-01T09:59:00.000Z',
      message: { role: 'user', content: 'use an agent' },
    }),
  );

  const detail = getSubagent(SESSION, agentId, null);
  assert.ok(detail);
  assert.equal(detail.info.agentId, agentId);
  assert.equal(detail.info.description, '找 bug');
  assert.ok(detail.items.length > 0);
  assert.ok((detail.turns ?? []).length > 0);
});

test('a missing transcript still returns an empty turn list', () => {
  fs.writeFileSync(
    sessionFile,
    row(SESSION, {
      type: 'user',
      uuid: 's2',
      timestamp: '2026-01-01T09:59:00.000Z',
      message: {
        role: 'user',
        content:
          'Running in the background as @ghost\n<forked-skill-launch>{"agentId":"ghost","skillName":"ghost"}</forked-skill-launch>',
      },
    }),
  );
  const detail = getSubagent(SESSION, 'ghost', null);
  assert.ok(detail);
  assert.equal(detail.info.transcriptMissing, true);
  assert.deepEqual(detail.items, []);
  assert.deepEqual(detail.turns, []);
});

test('an agent transcript keeps the prompts from before a compaction', () => {
  // The agent compacted and kept only its last exchange. Every row is a
  // sidechain row, so the main-chain view can never resolve a leaf; cropping
  // to the preserved segment used to hide the agent's first prompt and every
  // turn before the compaction, and this panel is their only reader.
  const agentId = 'agent_compacted';
  const at = (minute: number): string => `2026-01-01T10:0${minute}:00.000Z`;
  const isSidechain = true;
  fs.writeFileSync(
    path.join(subagentsDir, `agent-${agentId}.jsonl`),
    [
      row(agentId, {
        type: 'user',
        uuid: 'u1',
        parentUuid: null,
        timestamp: at(0),
        isSidechain,
        message: { role: 'user', content: 'earlier question' },
      }),
      row(agentId, {
        type: 'assistant',
        uuid: 'a1',
        parentUuid: 'u1',
        timestamp: at(1),
        isSidechain,
        message: {
          id: 'm1',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'text', text: 'earlier answer' }],
        },
      }),
      row(agentId, {
        type: 'system',
        subtype: 'compact_boundary',
        uuid: 'cb',
        parentUuid: 'a1',
        timestamp: at(2),
        isSidechain,
        compactMetadata: {
          preservedSegment: { headUuid: 'u2', anchorUuid: 'a1', tailUuid: 'u2' },
          preservedMessages: { uuids: ['u2'] },
        },
      }),
      row(agentId, {
        type: 'user',
        uuid: 'u2',
        parentUuid: 'cb',
        timestamp: at(3),
        isSidechain,
        message: { role: 'user', content: 'later question' },
      }),
      row(agentId, {
        type: 'assistant',
        uuid: 'a2',
        parentUuid: 'u2',
        timestamp: at(4),
        isSidechain,
        message: {
          id: 'm2',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'text', text: 'later answer' }],
        },
      }),
    ].join(''),
  );
  fs.writeFileSync(
    path.join(subagentsDir, `agent-${agentId}.meta.json`),
    JSON.stringify({ agentType: 'general-purpose', description: '被压缩的 agent', finished: true }),
  );

  const detail = getSubagent(SESSION, agentId, null);
  assert.ok(detail);
  const prompts = detail.items
    .filter((item) => item.kind === 'user')
    .map((item) => (item.kind === 'user' ? item.text : ''));
  assert.deepEqual(prompts, ['earlier question', 'later question']);
  assert.equal(detail.turns?.length, 2);
});
