import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  readTaskOutputFile,
  rememberedTaskOutputFile,
  rememberTaskOutputFile,
  taskOutputFileFromLine,
} from './task-outputs.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-task-output-'));
const SESSION = '647d7cea-9dfe-4275-8c42-a516a710dc14';
const PROJECT = '-Users-example-Projects-Hermit';
const taskFile = (taskId: string): string =>
  path.join(os.tmpdir(), 'claude-501', PROJECT, SESSION, 'tasks', `${taskId}.output`);

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('a short output file is read whole', () => {
  const file = path.join(dir, 'short.output');
  fs.writeFileSync(file, 'line-1\nline-2\n');
  const output = readTaskOutputFile(file, 1024);
  assert.equal(output?.output, 'line-1\nline-2\n');
  assert.equal(output?.totalBytes, 14);
  assert.equal(output?.truncated, false);
  assert.equal(output?.source, 'file');
});

test('a long output keeps only the tail and says earlier bytes were dropped', () => {
  const file = path.join(dir, 'long.output');
  fs.writeFileSync(file, 'a'.repeat(2000) + 'TAIL');
  const output = readTaskOutputFile(file, 64);
  assert.equal(output?.output.endsWith('TAIL'), true);
  assert.equal(output?.output.length, 64);
  assert.equal(output?.totalBytes, 2004);
  assert.equal(output?.truncated, true);
});

test('a removed output file reads as unavailable, not empty', () => {
  assert.equal(readTaskOutputFile(path.join(dir, 'gone.output')), null);
});

test('a byte tail cut inside a multi-byte character does not lead with U+FFFD', () => {
  const file = path.join(dir, 'utf8.output');
  fs.writeFileSync(file, `${'a'.repeat(100)}${'中'.repeat(20)}`);
  const output = readTaskOutputFile(file, 7);
  assert.equal(output?.truncated, true);
  assert.equal(output?.output.startsWith('�'), false);
});

test('the settled output file is remembered per session and task', () => {
  rememberTaskOutputFile('session-a', 'task-1', '/tmp/one.output');
  rememberTaskOutputFile('session-a', 'task-2', '/tmp/two.output');
  assert.equal(rememberedTaskOutputFile('session-a', 'task-1'), '/tmp/one.output');
  assert.equal(rememberedTaskOutputFile('session-a', 'task-2'), '/tmp/two.output');
  // Another session's task with the same id is a different object.
  assert.equal(rememberedTaskOutputFile('session-b', 'task-1'), null);
});

test('a task notification row names its output file', () => {
  const line = JSON.stringify({
    content: `<task-notification>\n<task-id>b4znsy4fi</task-id>\n<output-file>${taskFile('b4znsy4fi')}</output-file>\n<status>completed</status>`,
  });
  assert.equal(taskOutputFileFromLine(line, SESSION, 'b4znsy4fi'), taskFile('b4znsy4fi'));
});

test('a launch result names the output file before the task settles', () => {
  const line = JSON.stringify({
    content: `Command running in background with ID: b4znsy4fi. Output is being written to: ${taskFile('b4znsy4fi')}. You will be notified when it completes.`,
  });
  assert.equal(taskOutputFileFromLine(line, SESSION, 'b4znsy4fi'), taskFile('b4znsy4fi'));
});

test('another task id in the same row does not name this task output', () => {
  const line = `<task-id>other</task-id><output-file>${taskFile('other')}</output-file>`;
  assert.equal(taskOutputFileFromLine(line, SESSION, 'mine'), null);
});

test('a multi-task wake-up row reads the block for the requested task', () => {
  const line = [
    `<task-notification><task-id>first</task-id><output-file>${taskFile('first')}</output-file></task-notification>`,
    `<task-notification><task-id>second</task-id><output-file>${taskFile('second')}</output-file></task-notification>`,
  ].join('');
  assert.equal(taskOutputFileFromLine(line, SESSION, 'second'), taskFile('second'));
});

test('a path outside the session task directory is not readable', () => {
  const injected = JSON.stringify({
    content: `<task-notification><task-id>mine</task-id><output-file>/etc/passwd</output-file></task-notification>`,
  });
  assert.equal(taskOutputFileFromLine(injected, SESSION, 'mine'), null);
  const traversal = JSON.stringify({
    content: `<task-notification><task-id>mine</task-id><output-file>${path.join(
      os.tmpdir(),
      'claude-501',
      PROJECT,
      SESSION,
      'tasks',
      '..',
      '..',
      'secret.output',
    )}</output-file></task-notification>`,
  });
  assert.equal(taskOutputFileFromLine(traversal, SESSION, 'mine'), null);
  // Another session's task output is not this session's.
  const otherSession = JSON.stringify({
    content: `<task-notification><task-id>mine</task-id><output-file>${taskFile('mine').replace(
      SESSION,
      'another-session',
    )}</output-file></task-notification>`,
  });
  assert.equal(taskOutputFileFromLine(otherSession, SESSION, 'mine'), null);
});

test("an agent's JSONL transcript is not a command output stream", () => {
  const line = `<task-id>a1</task-id><output-file>${path.join(
    os.tmpdir(),
    'claude-501',
    PROJECT,
    SESSION,
    'tasks',
    'a1.jsonl',
  )}</output-file>`;
  assert.equal(taskOutputFileFromLine(line, SESSION, 'a1'), null);
});
