import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  captureDetailEtagSnapshot,
  captureDetailEtagSnapshotAsync,
  detailEtagFor,
  detailEtagForAsync,
  detailEtagFromSnapshot,
  type DetailEtagInput,
} from './detail-etag.js';
import type { TranscriptDynamicSnapshot } from './detail-merge.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-detail-etag-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

function snapshot(live = false): TranscriptDynamicSnapshot {
  return {
    state: {},
    external: null,
    run: { isWorking: live, isRunning: live, runStartedAt: null, sessionActivity: null, taskSnapshot: null },
    promptBinding: null,
    liveActivity: null,
    taskInventory: null,
    projectionListed: true,
    originSummary: null,
    live,
    ownerStartedAt: null,
    recordedBackend: null,
    backgroundOwned: false,
  };
}

test('detail ETag is stable for identical inputs and changes with every response input', () => {
  const sessionId = 'session-etag';
  const file = path.join(root, `${sessionId}.jsonl`);
  fs.writeFileSync(file, '{"row":1}\n');
  const base: DetailEtagInput = {
    sessionId,
    file,
    backend: 'claude-code',
    snapshot: snapshot(),
    query: {},
    includeSubagents: true,
  };
  const etag = detailEtagFor(base);
  assert.match(etag, /^W\/"[A-Za-z0-9_-]+"$/);
  assert.equal(detailEtagFor({ ...base }), etag);

  assert.notEqual(detailEtagFor({ ...base, snapshot: snapshot(true) }), etag, 'snapshot changes move the ETag');
  assert.notEqual(
    detailEtagFor({
      ...base,
      snapshot: {
        ...snapshot(),
        control: { holder: 'external', phase: 'running', revision: 'external:running:1' },
      },
    }),
    etag,
    'control changes move the ETag',
  );
  assert.notEqual(detailEtagFor({ ...base, query: { limit: '10' } }), etag, 'query changes move the ETag');
  assert.notEqual(detailEtagFor({ ...base, backend: 'codex' }), etag, 'backend changes move the ETag');
  const titled = detailEtagFor({ ...base, displayTitle: '新标题' });
  assert.notEqual(titled, etag, 'displayTitle changes move the ETag');
  assert.equal(detailEtagFor({ ...base, displayTitle: '新标题' }), titled);
  assert.notEqual(detailEtagFor({ ...base, displayTitle: '另一个标题' }), titled);

  fs.writeFileSync(file, '{"row":1}\n{"row":2}\n');
  const fileChanged = detailEtagFor(base);
  assert.notEqual(fileChanged, etag, 'transcript changes move the ETag');

  const subagents = path.join(root, sessionId, 'subagents');
  fs.mkdirSync(subagents, { recursive: true });
  fs.writeFileSync(path.join(subagents, 'agent-a.jsonl'), '{"child":1}\n');
  const subagentChanged = detailEtagFor(base);
  assert.notEqual(subagentChanged, fileChanged, 'subagent changes move the ETag');
  assert.equal(
    detailEtagFor({ ...base, includeSubagents: false }),
    detailEtagFor({
      ...base,
      includeSubagents: false,
    }),
    'subagent changes are ignored when subagent enrichment is off',
  );
  fs.writeFileSync(path.join(subagents, 'agent-a.jsonl'), '{"child":1}\n{"child":2}\n');
  assert.notEqual(detailEtagFor(base), subagentChanged, 'child transcript edits move the ETag');
});

test('an ETag computed from a captured snapshot stays bound to it after later file changes', () => {
  const sessionId = 'session-snapshot';
  const file = path.join(root, `${sessionId}.jsonl`);
  fs.writeFileSync(file, '{"row":1}\n');
  const input: DetailEtagInput = {
    sessionId,
    file,
    backend: 'claude-code',
    snapshot: snapshot(),
    query: {},
    includeSubagents: true,
  };
  const before = captureDetailEtagSnapshot(input);
  const fromBefore = detailEtagFromSnapshot(input, before);
  assert.equal(fromBefore, detailEtagFor(input));
  fs.appendFileSync(file, '{"row":2}\n');
  const subagents = path.join(root, sessionId, 'subagents');
  fs.mkdirSync(subagents, { recursive: true });
  fs.writeFileSync(path.join(subagents, 'agent-a.jsonl'), '{"child":1}\n');
  assert.equal(detailEtagFromSnapshot(input, before), fromBefore, 'snapshot ETag ignores later mutations');
  assert.notEqual(detailEtagFor(input), fromBefore, 'live ETag moves with the files');
});

test('recorded turn durations are part of the ETag fingerprint', () => {
  const sessionId = 'session-durations';
  const file = path.join(root, `${sessionId}.jsonl`);
  fs.writeFileSync(file, '{"row":1}\n');
  const base: DetailEtagInput = {
    sessionId,
    file,
    backend: 'claude-code',
    snapshot: snapshot(),
    query: {},
    includeSubagents: true,
  };
  const absent = detailEtagFor(base);
  assert.equal(detailEtagFor({ ...base, turnDurations: {} }), absent, 'an empty record matches no record');
  const recorded = detailEtagFor({ ...base, turnDurations: { 'turn-1': 35_000, 'turn-2': 28_000 } });
  assert.notEqual(recorded, absent, 'a non-empty record moves the ETag without a transcript change');
  assert.equal(
    detailEtagFor({ ...base, turnDurations: { 'turn-2': 28_000, 'turn-1': 35_000 } }),
    recorded,
    'key insertion order does not matter',
  );
  assert.notEqual(
    detailEtagFor({ ...base, turnDurations: { 'turn-1': 35_000, 'turn-2': 29_000 } }),
    recorded,
    'a changed recorded value moves the ETag',
  );
  assert.notEqual(
    detailEtagFor({ ...base, turnDurations: { 'turn-1': 35_000 } }),
    recorded,
    'a removed record moves the ETag',
  );
  // The pre-record ETag no longer revalidates once the record exists.
  assert.notEqual(detailEtagFor({ ...base, turnDurations: { 'turn-1': 35_000 } }), absent);
});

test('async main-thread ETag helpers match the worker-side synchronous snapshot', async () => {
  const sessionId = 'session-async-etag';
  const file = path.join(root, `${sessionId}.jsonl`);
  fs.writeFileSync(file, '{"row":1}\n');
  const base: DetailEtagInput = {
    sessionId,
    file,
    backend: 'claude-code',
    snapshot: snapshot(),
    query: {},
    includeSubagents: true,
  };
  const missing: DetailEtagInput = {
    ...base,
    sessionId: 'session-async-missing',
    file: path.join(root, 'missing.jsonl'),
  };
  assert.equal(await detailEtagForAsync(base), detailEtagFor(base));
  assert.equal(await detailEtagForAsync(missing), detailEtagFor(missing));
  const before = await captureDetailEtagSnapshotAsync(base);
  assert.equal(detailEtagFromSnapshot(base, before), detailEtagFor(base));

  fs.appendFileSync(file, '{"row":2}\n');
  const subagents = path.join(root, sessionId, 'subagents');
  fs.mkdirSync(subagents, { recursive: true });
  fs.writeFileSync(path.join(subagents, 'agent-a.jsonl'), '{"child":1}\n');
  const afterFile = await detailEtagForAsync(base);
  assert.notEqual(afterFile, detailEtagFromSnapshot(base, before));
  assert.equal(afterFile, detailEtagFor(base));

  fs.writeFileSync(path.join(subagents, 'agent-a.jsonl'), '{"child":1}\n{"child":2}\n');
  const afterChild = await detailEtagForAsync(base);
  assert.notEqual(afterChild, afterFile);
  assert.equal(afterChild, detailEtagFor(base));
  assert.equal(
    await detailEtagForAsync({ ...base, includeSubagents: false }),
    detailEtagFor({ ...base, includeSubagents: false }),
  );
});
