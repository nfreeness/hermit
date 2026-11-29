import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * Parallel tool calls. The CLI writes one result row per call, and the branch
 * follows only the last of them: the earlier results hang off their own
 * tool_use row as siblings of the chain. Dropping them left those calls
 * unresolved, and a live external turn then showed the first one as still
 * running for the rest of the session.
 */
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-parallel-results-'));
const configDir = path.join(stateDir, 'claude');
const projectDir = path.join(configDir, 'projects', '-private-tmp-hermit-parallel');
fs.mkdirSync(projectDir, { recursive: true });
process.env.HERMIT_STATE_DIR = stateDir;
process.env.CLAUDE_CONFIG_DIR = configDir;

const { parseSessionFile } = await import('./store.js');

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

const SESSION = 'parallel-results';
const CWD = '/private/tmp/hermit-parallel';

function row(value: Record<string, unknown>): string {
  return `${JSON.stringify({
    sessionId: SESSION,
    cwd: CWD,
    isSidechain: false,
    isMeta: false,
    ...value,
  })}\n`;
}

function prompt(uuid: string, text: string, timestamp: string, parent: string | null): string {
  return row({
    type: 'user',
    uuid,
    promptId: `prompt-${uuid}`,
    ...(parent ? { parentUuid: parent } : {}),
    timestamp,
    message: { role: 'user', content: text },
  });
}

function toolUse(
  uuid: string,
  messageId: string,
  timestamp: string,
  parent: string,
  id: string,
  name: string,
  input: Record<string, unknown>,
): string {
  return row({
    type: 'assistant',
    uuid,
    parentUuid: parent,
    timestamp,
    message: {
      id: messageId,
      model: 'claude-sonnet-5-5',
      content: [{ type: 'tool_use', id, name, input }],
    },
  });
}

function toolResult(uuid: string, timestamp: string, parent: string, id: string, content: string): string {
  return row({
    type: 'user',
    uuid,
    parentUuid: parent,
    timestamp,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] },
  });
}

function reply(uuid: string, messageId: string, timestamp: string, parent: string, text: string): string {
  return row({
    type: 'assistant',
    uuid,
    parentUuid: parent,
    timestamp,
    message: {
      id: messageId,
      model: 'claude-sonnet-5-5',
      content: [{ type: 'text', text }],
    },
  });
}

function lastPrompt(leafUuid: string): string {
  return row({ type: 'last-prompt', lastPrompt: 'x', leafUuid });
}

test('a result written as a sibling row still answers its call', () => {
  const file = path.join(projectDir, `${SESSION}.jsonl`);
  fs.writeFileSync(
    file,
    [
      prompt('u1', 'check both', '2026-01-01T10:00:00.000Z', null),
      // Two calls in one API message, each its own row.
      toolUse('a1', 'm1', '2026-01-01T10:00:05.000Z', 'u1', 'call_00_a', 'Bash', {
        command: 'pnpm typecheck',
      }),
      toolUse('a2', 'm1', '2026-01-01T10:00:06.000Z', 'a1', 'call_01_b', 'Bash', {
        command: 'pnpm test:unit',
      }),
      // Results finish at different times, so they land as separate rows. The
      // chain continues from the second one; the first is a sibling.
      toolResult('r1', '2026-01-01T10:00:09.000Z', 'a1', 'call_00_a', 'types ok'),
      toolResult('r2', '2026-01-01T10:00:12.000Z', 'a2', 'call_01_b', 'tests ok'),
      reply('a3', 'm2', '2026-01-01T10:00:15.000Z', 'r2', 'both passed'),
      lastPrompt('a3'),
    ].join(''),
  );

  const parsed = parseSessionFile(file, SESSION, true);
  const tools = parsed.items
    .filter((item) => item.kind === 'assistant')
    .flatMap((item) => item.blocks)
    .filter((block) => block.kind === 'tool');
  assert.deepEqual(
    tools.map((block) => [block.id, block.result]),
    [
      ['call_00_a', 'types ok'],
      ['call_01_b', 'tests ok'],
    ],
  );
});

test('an abandoned branch keeps its results out', () => {
  const session = 'parallel-results-branch';
  const file = path.join(projectDir, `${session}.jsonl`);
  fs.writeFileSync(
    file,
    [
      prompt('u1', 'start', '2026-01-01T10:00:00.000Z', null),
      toolUse('a1', 'm1', '2026-01-01T10:00:05.000Z', 'u1', 'call_00_a', 'Bash', {
        command: 'echo abandoned',
      }),
      // The reader rewound before this result landed: it hangs off a call that
      // is no longer on the branch, so it must not resurrect the call.
      toolResult('r1', '2026-01-01T10:00:06.000Z', 'a1', 'call_00_a', 'too late'),
      prompt('u2', 'rewind', '2026-01-01T10:00:10.000Z', 'u1'),
      reply('a2', 'm2', '2026-01-01T10:00:12.000Z', 'u2', 'fresh start'),
      lastPrompt('a2'),
    ].join(''),
  );

  const parsed = parseSessionFile(file, session, true);
  const tools = parsed.items
    .filter((item) => item.kind === 'assistant')
    .flatMap((item) => item.blocks)
    .filter((block) => block.kind === 'tool');
  assert.equal(tools.length, 0);
});
