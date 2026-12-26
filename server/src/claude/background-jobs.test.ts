import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { backgroundOwnedIds } from './background-jobs.js';

function writeJob(root: string, shortId: string, state: Record<string, unknown> | string): void {
  const dir = path.join(root, shortId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'state.json'), typeof state === 'string' ? state : JSON.stringify(state));
}

test('background jobs own their session until stopped', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-bg-jobs-'));
  try {
    writeJob(root, '01b3890b', { state: 'done', sessionId: 'session-done' });
    writeJob(root, '3bf943cb', { state: 'stopped', sessionId: 'session-stopped' });
    writeJob(root, 'aaaaaaaa', { state: 'running', sessionId: 'session-running' });
    writeJob(root, 'bbbbbbbb', '{not json');
    fs.writeFileSync(path.join(root, 'pins.json'), '{}');
    fs.mkdirSync(path.join(root, 'notes'));

    const owned = backgroundOwnedIds(root);
    assert.deepEqual([...owned].sort(), ['01b3890b', 'aaaaaaaa', 'bbbbbbbb']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('stopping a background job releases the session on the next scan', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-bg-jobs-'));
  try {
    writeJob(root, '01b3890b', { state: 'done', sessionId: 'session-done' });
    assert.deepEqual([...backgroundOwnedIds(root)], ['01b3890b']);
    writeJob(root, '01b3890b', { state: 'stopped', sessionId: 'session-done' });
    assert.equal(backgroundOwnedIds(root).size, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a done job with active background tasks still owns its session until stopped or removed', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-bg-jobs-'));
  try {
    writeJob(root, '01b3890b', {
      state: 'done',
      sessionId: 'session-active-done',
      inFlight: { tasks: 1, queued: 0, kinds: ['local_bash'] },
    });
    writeJob(root, '02c4901c', {
      state: 'done',
      sessionId: 'session-active-done-removed',
      inFlight: { tasks: 1, queued: 0, kinds: ['local_bash'] },
    });
    assert.deepEqual([...backgroundOwnedIds(root)].sort(), ['01b3890b', '02c4901c']);
    writeJob(root, '01b3890b', { state: 'stopped', sessionId: 'session-active-done' });
    // `claude rm` removes the job directory; the ownership ends as well.
    fs.rmSync(path.join(root, '02c4901c'), { recursive: true, force: true });
    assert.equal(backgroundOwnedIds(root).size, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a missing or empty jobs directory owns nothing', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-bg-jobs-'));
  try {
    assert.equal(backgroundOwnedIds(path.join(root, 'missing')).size, 0);
    assert.equal(backgroundOwnedIds(root).size, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
