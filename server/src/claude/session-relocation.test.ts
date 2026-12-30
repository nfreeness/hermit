import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * A native Claude Code `relocated` row changes the project a session belongs
 * to without changing the human prompt time the sidebar sorts by.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-relocation-parse-'));
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
const projectDir = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', '-repo-target');
fs.mkdirSync(projectDir, { recursive: true });

const { parseSessionFile, configureParserCache } = await import('./parser.js');
const { projectIdFor } = await import('./project-id.js');
configureParserCache({ bytes: 8 * 1024 * 1024, transcriptEntries: 16, detailEntries: 16, summaryEntries: 64 });

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

type Row = Record<string, unknown>;

function prompt(uuid: string, timestamp: string, cwd: string): Row {
  return {
    type: 'user',
    uuid,
    timestamp,
    isSidechain: false,
    userType: 'external',
    cwd,
    message: { role: 'user', content: 'hello' },
  };
}

function reply(uuid: string, parentUuid: string, timestamp: string, cwd: string): Row {
  return {
    type: 'assistant',
    uuid,
    parentUuid,
    timestamp,
    isSidechain: false,
    cwd,
    message: {
      id: `msg-${uuid}`,
      model: 'claude-sonnet-5-5',
      content: [{ type: 'text', text: 'done' }],
    },
  };
}

function relocated(cwd: string, timestamp = '2026-11-14T15:07:00.000Z'): Row {
  return { type: 'relocated', relocatedCwd: cwd, timestamp };
}

function write(id: string, rows: Row[]): string {
  const file = path.join(projectDir, `${id}.jsonl`);
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return file;
}

test('a relocated row changes project ownership but not updatedAt', () => {
  const file = write('moved-once', [
    prompt('u1', '2026-11-05T13:14:58.000Z', '/repo/a'),
    reply('a1', 'u1', '2026-11-05T13:15:14.000Z', '/repo/a'),
    relocated('/repo/b'),
  ]);

  const summary = parseSessionFile(file, 'moved-once').summary;
  assert.equal(summary.projectPath, '/repo/b');
  assert.equal(summary.projectId, projectIdFor('/repo/b'));
  assert.equal(summary.updatedAt, '2026-11-05T13:14:58.000Z');
  assert.equal(summary.createdAt, '2026-11-05T13:14:58.000Z');
});

test('the latest relocated row wins', () => {
  const file = write('moved-twice', [
    prompt('u1', '2026-11-05T13:14:58.000Z', '/repo/a'),
    relocated('/repo/b'),
    relocated('/repo/c', '2026-11-16T09:00:00.000Z'),
  ]);

  const summary = parseSessionFile(file, 'moved-twice').summary;
  assert.equal(summary.projectPath, '/repo/c');
  assert.equal(summary.projectId, projectIdFor('/repo/c'));
  assert.equal(summary.updatedAt, '2026-11-05T13:14:58.000Z');
});

test('an appended relocated row updates projectPath incrementally', () => {
  const file = write('append-relocated', [
    prompt('u1', '2026-11-05T13:00:00.000Z', '/repo/a'),
    reply('a1', 'u1', '2026-11-05T13:00:05.000Z', '/repo/a'),
  ]);
  const before = parseSessionFile(file, 'append-relocated').summary;
  assert.equal(before.projectPath, '/repo/a');

  fs.appendFileSync(file, `${JSON.stringify(relocated('/repo/b'))}\n`);
  const result = parseSessionFile(file, 'append-relocated');
  assert.equal(result.summary.projectPath, '/repo/b');
  assert.equal(result.summary.projectId, projectIdFor('/repo/b'));
  assert.equal(result.summary.updatedAt, before.updatedAt);
});
