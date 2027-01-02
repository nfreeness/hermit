import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-read-paths-'));
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
const projectDir = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', '-tmp-paths');
fs.mkdirSync(projectDir, { recursive: true });

const { agentFileChanges, __setTranscriptReadHookForTests } = await import('./changes.js');
const { listSubagents, __setSubagentReadHookForTests } = await import('./subagents.js');
const { resolveForkPoint, __setForkPointHookForTests } = await import('./store.js');
const { TranscriptChangedError } = await import('../transcript/read.js');
await import('./backend.js');
const { __seedSessionIndexForTests } = await import('../read-model/session-index.js');

test.after(() => {
  __setTranscriptReadHookForTests(null);
  __setSubagentReadHookForTests(null);
  __setForkPointHookForTests(null);
  fs.rmSync(root, { recursive: true, force: true });
});

const FIXED = new Date('2026-01-01T00:00:00.000Z');

function jsonRows(rows: unknown[]): string {
  return `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`;
}

function editRow(uuid: string, timestamp: string, filePath: string): Record<string, unknown> {
  return {
    type: 'user',
    uuid,
    timestamp,
    promptId: 'p1',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: `tool-${uuid}`, content: 'ok' }],
    },
    toolUseResult: {
      filePath,
      oldString: 'old',
      newString: 'new',
      structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-old', '+new'] }],
    },
  };
}

function writeTranscript(name: string, rows: unknown[]): string {
  const file = path.join(projectDir, `${name}.jsonl`);
  fs.writeFileSync(file, jsonRows(rows));
  fs.utimesSync(file, FIXED, FIXED);
  __seedSessionIndexForTests([{ backend: 'claude-code', id: name, file }]);
  return file;
}

function writeAgentRows(file: string, rows: unknown[]): void {
  fs.writeFileSync(file, jsonRows(rows));
  fs.utimesSync(file, FIXED, FIXED);
}

function agentSession(sessionId: string, agentId: string, parentRows: unknown[], agentRows: unknown[]) {
  const parent = path.join(projectDir, `${sessionId}.jsonl`);
  fs.writeFileSync(parent, jsonRows(parentRows));
  fs.utimesSync(parent, FIXED, FIXED);
  __seedSessionIndexForTests([{ backend: 'claude-code', id: sessionId, file: parent }]);
  const dir = path.join(projectDir, sessionId, 'subagents');
  fs.mkdirSync(dir, { recursive: true });
  const agentFile = path.join(dir, `agent-${agentId}.jsonl`);
  writeAgentRows(agentFile, agentRows);
  fs.writeFileSync(
    path.join(dir, `agent-${agentId}.meta.json`),
    JSON.stringify({ description: 'work', finished: true }),
  );
  return { parent, agentFile };
}

const launchRow = (uuid: string, timestamp: string, agentId: string): Record<string, unknown> => ({
  type: 'user',
  uuid,
  timestamp,
  message: {
    role: 'user',
    content: `Running in the background as @${agentId}\n<forked-skill-launch>${JSON.stringify({
      agentId,
      skillName: 'review',
    })}</forked-skill-launch>`,
  },
});

const agentUser = (uuid: string, timestamp: string) => ({
  type: 'user',
  uuid,
  timestamp,
  message: { role: 'user', content: 'do the work' },
});

const agentReply = (uuid: string, parentUuid: string, timestamp: string) => ({
  type: 'assistant',
  uuid,
  parentUuid,
  timestamp,
  message: {
    id: 'm1',
    model: 'claude-sonnet-5-5',
    usage: { input_tokens: 10, output_tokens: 5 },
    content: [{ type: 'text', text: 'done' }],
  },
});

async function captureWarnings<T>(fn: () => T): Promise<{ result: T; warnings: unknown[][] }> {
  const warnings: unknown[][] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args);
  };
  try {
    const result = await fn();
    return { result, warnings };
  } finally {
    console.warn = original;
  }
}

test('transcriptEdits retries a same-size rewrite with restored mtime', () => {
  const file = writeTranscript('changes-rewrite', [editRow('u1', '2026-01-01T00:00:01.000Z', '/tmp/old-a.txt')]);
  const replacement = Buffer.from(jsonRows([editRow('u1', '2026-01-01T00:00:01.000Z', '/tmp/new-b.txt')]));
  assert.equal(replacement.length, fs.statSync(file).size);
  let calls = 0;
  __setTranscriptReadHookForTests((pathName) => {
    calls += 1;
    if (calls > 1) return;
    fs.writeFileSync(pathName, replacement);
    fs.utimesSync(pathName, FIXED, FIXED);
  });
  const changes = agentFileChanges(file, null);
  __setTranscriptReadHookForTests(null);
  assert.equal(calls, 2);
  assert.deepEqual(
    changes.map((change) => change.path),
    ['/tmp/new-b.txt'],
  );
});

test('transcriptEdits allows an append during the read and rereads on the next call', () => {
  const file = writeTranscript('changes-append', [editRow('u1', '2026-01-01T00:00:01.000Z', '/tmp/first.txt')]);
  let appended = false;
  __setTranscriptReadHookForTests((pathName) => {
    if (appended) return;
    appended = true;
    fs.appendFileSync(pathName, jsonRows([editRow('u2', '2026-01-01T00:00:02.000Z', '/tmp/second.txt')]));
  });
  const first = agentFileChanges(file, null);
  assert.deepEqual(
    first.map((change) => change.path),
    ['/tmp/first.txt'],
  );
  const second = agentFileChanges(file, null);
  __setTranscriptReadHookForTests(null);
  assert.deepEqual(second.map((change) => change.path).sort(), ['/tmp/first.txt', '/tmp/second.txt']);
});

test('transcriptEdits propagates persistent snapshot changes and still throws read errors', () => {
  const file = writeTranscript('changes-persistent', [editRow('u1', '2026-01-01T00:00:01.000Z', '/tmp/a.txt')]);
  const original = fs.readFileSync(file);
  const changed = Buffer.from(original);
  const at = changed.indexOf(0x61);
  if (at >= 0) changed[at] = 0x62;
  let calls = 0;
  __setTranscriptReadHookForTests((pathName) => {
    calls += 1;
    fs.writeFileSync(pathName, changed);
    fs.utimesSync(pathName, FIXED, FIXED);
  });
  assert.throws(() => agentFileChanges(file, null), TranscriptChangedError);
  __setTranscriptReadHookForTests(null);
  assert.equal(calls, 2);

  assert.throws(
    () => agentFileChanges(path.join(projectDir, 'does-not-exist.jsonl'), null),
    (error: NodeJS.ErrnoException) => error.code === 'ENOENT',
  );
});

test('transcriptEdits skips an overlong line, warns, and keeps the other edits', async () => {
  const file = path.join(projectDir, 'changes-overlong.jsonl');
  __seedSessionIndexForTests([{ backend: 'claude-code', id: 'changes-overlong', file }]);
  const rowA = JSON.stringify(editRow('u1', '2026-01-01T00:00:01.000Z', '/tmp/a.txt'));
  const rowB = JSON.stringify(editRow('u2', '2026-01-01T00:00:02.000Z', '/tmp/b.txt'));
  const big = `{"type":"user","message":"${'x'.repeat(16 * 1024 * 1024 + 16)}"}`;
  fs.writeFileSync(file, `${rowA}\n${big}\n${rowB}\n`);
  const { result, warnings } = await captureWarnings(() => agentFileChanges(file, null));
  assert.deepEqual(
    result.map((change) => change.path),
    ['/tmp/a.txt', '/tmp/b.txt'],
  );
  assert.ok(
    warnings.some(
      (args) =>
        args[0] === '[transcript] 跳过长行' && (args[1] as { scope?: string } | undefined)?.scope === 'transcriptEdits',
    ),
  );
});

test('aggregateTranscript retries a same-size rewrite and falls back on persistent changes', () => {
  const session = 'agent-rewrite';
  const agent = 'agent-a';
  const { agentFile } = agentSession(
    session,
    agent,
    [agentUser('p1', '2026-01-01T00:00:00.000Z')],
    [agentUser('u1', '2026-01-01T00:00:01.000Z'), agentReply('a1', 'u1', '2026-01-01T00:00:06.000Z')],
  );
  const original = fs.readFileSync(agentFile, 'utf8');
  const rewritten = original.replace('2026-01-01T00:00:06.000Z', '2026-01-01T00:00:09.000Z');
  assert.equal(Buffer.byteLength(rewritten), Buffer.byteLength(original));
  let calls = 0;
  __setSubagentReadHookForTests((file, scope) => {
    if (scope !== 'aggregate' || file !== agentFile) return;
    calls += 1;
    if (calls > 1) return;
    fs.writeFileSync(file, rewritten);
    fs.utimesSync(file, FIXED, FIXED);
  });
  const infos = listSubagents(session);
  assert.equal(calls, 2);
  const info = infos.find((entry) => entry.agentId === agent);
  assert.ok(info);
  assert.equal(info.durationMs, 8000);
  assert.equal(info.messageCount, 2);

  // A rewrite on every attempt exhausts the single retry and falls back to an
  // empty aggregate instead of looping.
  const session2 = 'agent-rewrite-fail';
  const agent2 = 'agent-b';
  const second = agentSession(
    session2,
    agent2,
    [agentUser('p2', '2026-01-01T00:00:00.000Z')],
    [agentUser('u1', '2026-01-01T00:00:01.000Z'), agentReply('a1', 'u1', '2026-01-01T00:00:06.000Z')],
  );
  let calls2 = 0;
  __setSubagentReadHookForTests((file, scope) => {
    if (scope !== 'aggregate' || file !== second.agentFile) return;
    calls2 += 1;
    fs.writeFileSync(file, rewritten);
    fs.utimesSync(file, FIXED, FIXED);
  });
  const failed = listSubagents(session2).find((entry) => entry.agentId === agent2);
  __setSubagentReadHookForTests(null);
  assert.equal(calls2, 2);
  assert.ok(failed);
  assert.equal(failed.messageCount, 0);
});

test('aggregateTranscript and parentScan accept appends during the read and reread later', () => {
  const session = 'agent-append';
  const agent = 'agent-a';
  const { parent, agentFile } = agentSession(
    session,
    agent,
    [launchRow('l1', '2026-01-01T00:00:01.000Z', 'agent-a')],
    [agentUser('u1', '2026-01-01T00:00:02.000Z')],
  );
  let parentAppended = false;
  let agentAppended = false;
  __setSubagentReadHookForTests((file, scope) => {
    if (scope === 'parentScan' && file === parent && !parentAppended) {
      parentAppended = true;
      fs.appendFileSync(file, jsonRows([launchRow('l2', '2026-01-01T00:00:03.000Z', 'agent-b')]));
    }
    if (scope === 'aggregate' && file === agentFile && !agentAppended) {
      agentAppended = true;
      fs.appendFileSync(file, jsonRows([agentReply('a1', 'u1', '2026-01-01T00:00:05.000Z')]));
    }
  });
  const first = listSubagents(session);
  assert.deepEqual(first.map((entry) => entry.agentId).sort(), ['agent-a']);
  assert.equal(first[0]?.messageCount, 1);
  const second = listSubagents(session);
  __setSubagentReadHookForTests(null);
  assert.deepEqual(second.map((entry) => entry.agentId).sort(), ['agent-a', 'agent-b']);
  assert.equal(second.find((entry) => entry.agentId === 'agent-a')?.messageCount, 2);
});

test('subagent scans skip an overlong line with a warning', async () => {
  const session = 'agent-overlong';
  const agent = 'agent-a';
  const big = `{"type":"assistant","message":"${'y'.repeat(16 * 1024 * 1024 + 16)}"}`;
  const parent = path.join(projectDir, `${session}.jsonl`);
  fs.writeFileSync(parent, `${big}\n${jsonRows([launchRow('l1', '2026-01-01T00:00:01.000Z', 'agent-a')])}`);
  __seedSessionIndexForTests([{ backend: 'claude-code', id: session, file: parent }]);
  const dir = path.join(projectDir, session, 'subagents');
  fs.mkdirSync(dir, { recursive: true });
  const agentFile = path.join(dir, `agent-${agent}.jsonl`);
  fs.writeFileSync(
    agentFile,
    `${big}\n${jsonRows([
      agentUser('u1', '2026-01-01T00:00:02.000Z'),
      agentReply('a1', 'u1', '2026-01-01T00:00:05.000Z'),
    ])}`,
  );
  const { result, warnings } = await captureWarnings(() => listSubagents(session));
  const info = result.find((entry) => entry.agentId === agent);
  assert.ok(info);
  assert.equal(info.messageCount, 2);
  const scopes = warnings.map((args) => (args[1] as { scope?: string } | undefined)?.scope);
  assert.ok(scopes.includes('parentScan'));
  assert.ok(scopes.includes('aggregateTranscript'));
});

function forkTranscript(id: string): string {
  const rows = [
    { type: 'user', sessionId: id, cwd: '/tmp/paths', uuid: 'u1', message: { role: 'user', content: 'first' } },
    {
      type: 'assistant',
      sessionId: id,
      cwd: '/tmp/paths',
      uuid: 'a1',
      parentUuid: 'u1',
      message: { id: 'm1', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'answer' }] },
    },
    {
      type: 'user',
      sessionId: id,
      cwd: '/tmp/paths',
      uuid: 'u2',
      parentUuid: 'a1',
      message: { role: 'user', content: 'second' },
    },
    {
      type: 'assistant',
      sessionId: id,
      cwd: '/tmp/paths',
      uuid: 'a2',
      parentUuid: 'u2',
      message: { id: 'm2', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'answer two' }] },
    },
    { type: 'last-prompt', sessionId: id, leafUuid: 'a2' },
  ];
  const file = writeTranscript(id, rows);
  return file;
}

test('resolveForkPoint stops before an idle peer message that opens its own turn', () => {
  const id = 'fork-peer';
  const rows = [
    {
      type: 'user',
      sessionId: id,
      cwd: '/tmp/paths',
      uuid: 'u1',
      parentUuid: null,
      promptId: 'u1',
      message: { role: 'user', content: 'first' },
    },
    {
      type: 'assistant',
      sessionId: id,
      cwd: '/tmp/paths',
      uuid: 'a1',
      parentUuid: 'u1',
      message: { id: 'm1', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'answer one' }] },
    },
    {
      type: 'user',
      sessionId: id,
      cwd: '/tmp/paths',
      uuid: 'p1',
      parentUuid: 'a1',
      isMeta: true,
      turnOrigin: 'peer',
      promptId: 'p1',
      origin: { kind: 'peer', from: 'uds:/tmp/other.sock', name: 'other', body: 'run tests' },
      message: {
        role: 'user',
        content: '<cross-session-message from="other">run tests</cross-session-message>',
      },
    },
    {
      type: 'assistant',
      sessionId: id,
      cwd: '/tmp/paths',
      uuid: 'a2',
      parentUuid: 'p1',
      message: { id: 'm2', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'peer answer' }] },
    },
    {
      type: 'user',
      sessionId: id,
      cwd: '/tmp/paths',
      uuid: 'u2',
      parentUuid: 'a2',
      promptId: 'u2',
      message: { role: 'user', content: 'second' },
    },
    {
      type: 'assistant',
      sessionId: id,
      cwd: '/tmp/paths',
      uuid: 'a3',
      parentUuid: 'u2',
      message: { id: 'm3', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'answer three' }] },
    },
    { type: 'last-prompt', sessionId: id, leafUuid: 'a3' },
  ];
  writeTranscript(id, rows);
  assert.equal(resolveForkPoint(id, 'a1'), 'a1');
  assert.equal(resolveForkPoint(id, 'a2'), 'a2');
  assert.equal(resolveForkPoint(id, 'a3'), 'a3');
});

test('resolveForkPoint accepts an append and maps rewrite, truncation and errors to undefined', () => {
  const id = 'fork-paths';
  const file = forkTranscript(id);
  assert.equal(resolveForkPoint(id, 'a1'), 'a1');
  assert.equal(resolveForkPoint(id, 'missing'), undefined);
  assert.equal(resolveForkPoint('missing-session', 'a1'), undefined);

  let appendCalls = 0;
  __setForkPointHookForTests((pathName) => {
    appendCalls += 1;
    if (appendCalls > 1) return;
    fs.appendFileSync(
      pathName,
      jsonRows([
        {
          type: 'user',
          sessionId: id,
          cwd: '/tmp/paths',
          uuid: 'u3',
          parentUuid: 'a2',
          message: { role: 'user', content: 'third' },
        },
      ]),
    );
  });
  assert.equal(resolveForkPoint(id, 'a1'), 'a1');
  assert.equal(appendCalls, 1);
  __setForkPointHookForTests(null);

  // Same-size rewrite that restores mtime is rejected by the final snapshot.
  const fixedContent = fs.readFileSync(file);
  const rewritten = Buffer.from(fixedContent);
  const at = rewritten.indexOf(0x66);
  if (at >= 0) rewritten[at] = 0x67;
  __setForkPointHookForTests((pathName) => {
    fs.writeFileSync(pathName, rewritten);
    fs.utimesSync(pathName, FIXED, FIXED);
  });
  assert.equal(resolveForkPoint(id, 'a1'), undefined);
  __setForkPointHookForTests(null);

  // Restore, then truncate between passes.
  fs.writeFileSync(file, fixedContent);
  fs.utimesSync(file, FIXED, FIXED);
  __setForkPointHookForTests((pathName) => {
    fs.truncateSync(pathName, 10);
  });
  assert.equal(resolveForkPoint(id, 'a1'), undefined);
  __setForkPointHookForTests(null);

  fs.writeFileSync(file, fixedContent);
  fs.utimesSync(file, FIXED, FIXED);
  __setForkPointHookForTests(() => {
    throw new Error('hook failure');
  });
  assert.equal(resolveForkPoint(id, 'a1'), undefined);
  __setForkPointHookForTests(null);
});
