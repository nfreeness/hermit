import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { Logger } from '../logging/logger.js';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-outbox-test-'));
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_DATA_DIR = stateDir;
process.env.HERMIT_CONFIG_FILE = path.join(stateDir, 'config.json');

const { MAX_BEST_EFFORT_PENDING, RunnerOutbox, defaultOutboxStorage, readOutbox, readOutboxMeta } = await import(
  './outbox.js'
);
type OutboxStorage = import('./outbox.js').OutboxStorage;

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

function tempDir(name: string): string {
  return fs.mkdtempSync(path.join(stateDir, `${name}-`));
}

function files(dir: string): { outboxFile: string; metaFile: string } {
  return { outboxFile: path.join(dir, 'outbox.jsonl'), metaFile: path.join(dir, 'outbox.meta.json') };
}

function captureLog(): { log: Logger; events: Array<{ event: string; fields: Record<string, unknown> }> } {
  const events: Array<{ event: string; fields: Record<string, unknown> }> = [];
  const log = {
    warn(event: string, fields: Record<string, unknown>) {
      events.push({ event, fields });
    },
  } as unknown as Logger;
  return { log, events };
}

function lines(file: string): Array<Record<string, unknown>> {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

test('outbox appends JSONL envelopes with monotonic seq and matching meta', () => {
  const dir = tempDir('format');
  const { outboxFile, metaFile } = files(dir);
  const outbox = new RunnerOutbox({ generation: 7, outboxFile, metaFile, now: () => 1_700_000_000_000 });
  outbox.publish({ type: 'telemetry.turn', critical: true, sessionId: 's1', payload: { sessionId: 's1', costUsd: 1 } });
  outbox.publish({ type: 'run.turnEnd', critical: true, runId: 'r1', sessionId: 's1', payload: { turnId: 't1' } });

  const stored = lines(outboxFile);
  assert.equal(stored.length, 2);
  assert.deepEqual(stored[0], {
    v: 1,
    eventId: '7-1',
    generation: 7,
    seq: 1,
    type: 'telemetry.turn',
    sessionId: 's1',
    critical: true,
    payload: { sessionId: 's1', costUsd: 1 },
    createdAt: new Date(1_700_000_000_000).toISOString(),
  });
  assert.equal(stored[1]!.eventId, '7-2');
  assert.equal(stored[1]!.seq, 2);
  assert.equal(stored[1]!.runId, 'r1');
  assert.ok(fs.readFileSync(outboxFile, 'utf8').endsWith('\n'));
  assert.deepEqual(readOutboxMeta(metaFile, 7), {
    v: 1,
    generation: 7,
    lastSeq: 2,
    compactedThroughSeq: 0,
    updatedAt: new Date(1_700_000_000_000).toISOString(),
  });
  const read = readOutbox({ outboxFile, metaFile, generation: 7 });
  assert.deepEqual(
    read.events.map((event) => event.seq),
    [1, 2],
  );
  assert.equal(read.truncatedTail, false);
});

test('read ignores an incomplete trailing line and leaves earlier events intact', () => {
  const dir = tempDir('partial');
  const { outboxFile, metaFile } = files(dir);
  const outbox = new RunnerOutbox({ generation: 3, outboxFile, metaFile });
  outbox.publish({ type: 'telemetry.turn', critical: true, payload: {} });
  outbox.publish({ type: 'telemetry.turn', critical: true, payload: {} });
  fs.appendFileSync(
    outboxFile,
    '{"v":1,"eventId":"3-3","generation":3,"seq":3,"type":"telemetry.turn","critical":true,"payload":{}',
  );
  const read = readOutbox({ outboxFile, metaFile, generation: 3 });
  assert.deepEqual(
    read.events.map((event) => event.seq),
    [1, 2],
  );
  assert.equal(read.truncatedTail, true);
  assert.deepEqual(read.gaps, []);
});

test('a trailing partial line is truncated before the next publish and never glued to a new event', () => {
  const dir = tempDir('tail-repair');
  const { outboxFile, metaFile } = files(dir);
  const { log, events } = captureLog();
  const first = new RunnerOutbox({ generation: 3, outboxFile, metaFile, log });
  first.publish({ type: 'telemetry.turn', critical: true, payload: { i: 1 } });
  const partial = '{"v":1,"eventId":"3-2","generation":3,"seq":2,"type":"telemetry.turn","critical":true,"payload":{';
  fs.appendFileSync(outboxFile, partial);

  const restarted = new RunnerOutbox({ generation: 3, outboxFile, metaFile, log });
  assert.deepEqual(
    events.filter((item) => item.event === 'runner_outbox_tail_truncated').map((item) => item.fields),
    [{ generation: 3, droppedBytes: Buffer.byteLength(partial, 'utf8'), result: 'truncated' }],
  );
  assert.equal(fs.readFileSync(outboxFile, 'utf8').endsWith('\n'), true);
  assert.equal(
    fs.readFileSync(outboxFile, 'utf8').includes('"seq":2,"type":"telemetry.turn","critical":true,"payload":{'),
    false,
  );

  const published = restarted.publish({
    type: 'run.turnEnd',
    critical: true,
    sessionId: 's1',
    payload: { turnId: 't1' },
  });
  assert.equal(published?.seq, 2);
  assert.equal(published?.eventId, '3-2');
  const stored = lines(outboxFile);
  assert.equal(stored.length, 2);
  assert.equal(stored[1]!.type, 'run.turnEnd');
  const read = readOutbox({ outboxFile, metaFile, generation: 3 });
  assert.deepEqual(
    read.events.map((event) => event.seq),
    [1, 2],
  );
  assert.deepEqual(read.gaps, []);
  assert.equal(read.truncatedTail, false);
});

test('a file holding only a partial line is repaired to empty before use', () => {
  const dir = tempDir('tail-only');
  const { outboxFile, metaFile } = files(dir);
  const { log, events } = captureLog();
  fs.writeFileSync(outboxFile, '{"v":1,"eventId":"9-1","generation":9');
  const outbox = new RunnerOutbox({ generation: 9, outboxFile, metaFile, log });
  assert.equal(fs.readFileSync(outboxFile, 'utf8'), '');
  assert.equal(events.filter((item) => item.event === 'runner_outbox_tail_truncated').length, 1);
  const published = outbox.publish({ type: 'telemetry.turn', critical: true, payload: {} });
  assert.equal(published?.seq, 1);
  assert.deepEqual(
    lines(outboxFile).map((line) => line.seq),
    [1],
  );
});

test('a failed append that left a partial line is repaired before retrying', () => {
  const dir = tempDir('tail-retry');
  const { outboxFile, metaFile } = files(dir);
  const { log } = captureLog();
  let failWithPartial = true;
  const partial = '{"v":1,"eventId":"1-1","generation":1';
  const storage: OutboxStorage = {
    read: (file) => defaultOutboxStorage.read(file),
    writeAtomic: (file, content) => defaultOutboxStorage.writeAtomic(file, content),
    appendLine: (file, line) => {
      if (failWithPartial) {
        failWithPartial = false;
        fs.appendFileSync(file, partial);
        throw new Error('disk full');
      }
      defaultOutboxStorage.appendLine(file, line);
    },
  };
  const outbox = new RunnerOutbox({ generation: 1, outboxFile, metaFile, storage, log });
  outbox.enqueue({ type: 'telemetry.turn', critical: true, payload: { i: 1 } });
  assert.deepEqual(outbox.flush(), []);
  assert.equal(fs.readFileSync(outboxFile, 'utf8'), partial);
  const appended = outbox.flush();
  assert.equal(appended.length, 1);
  assert.equal(appended[0]!.seq, 1);
  const read = readOutbox({ outboxFile, metaFile, generation: 1 });
  assert.deepEqual(
    read.events.map((event) => event.seq),
    [1],
  );
  assert.deepEqual(read.gaps, []);
});

test('seq is allocated only on a durable append; failed append keeps the number free', () => {
  const dir = tempDir('append-fail');
  const { outboxFile, metaFile } = files(dir);
  const { log, events } = captureLog();
  let fail = true;
  const storage: OutboxStorage = {
    read: (file) => defaultOutboxStorage.read(file),
    writeAtomic: (file, content) => defaultOutboxStorage.writeAtomic(file, content),
    appendLine: (file, line) => {
      if (fail) throw new Error('disk full');
      defaultOutboxStorage.appendLine(file, line);
    },
  };
  const outbox = new RunnerOutbox({ generation: 1, outboxFile, metaFile, storage, log });
  outbox.enqueue({ type: 'telemetry.turn', critical: true, payload: {} });
  assert.deepEqual(outbox.flush(), []);
  assert.equal(outbox.read().events.length, 0);
  assert.equal(events.filter((item) => item.event === 'runner_outbox_append_failed').length, 1);

  fail = false;
  const appended = outbox.flush();
  assert.equal(appended.length, 1);
  assert.equal(appended[0]!.seq, 1);
  assert.equal(appended[0]!.eventId, '1-1');
  assert.deepEqual(
    lines(outboxFile).map((line) => line.seq),
    [1],
  );
});

test('best-effort events merge or drop before append and never consume seq', () => {
  const dir = tempDir('merge');
  const { outboxFile, metaFile } = files(dir);
  const { log, events } = captureLog();
  const outbox = new RunnerOutbox({ generation: 2, outboxFile, metaFile, log });

  outbox.enqueue({
    type: 'session.transcriptChanged',
    critical: false,
    payload: { sessionIds: ['a'] },
  });
  outbox.enqueue({
    type: 'session.transcriptChanged',
    critical: false,
    payload: { sessionIds: ['b', 'a'] },
  });
  outbox.enqueue({
    type: 'session.activity',
    critical: false,
    sessionId: 's1',
    payload: { sessionId: 's1', activity: 1 },
  });
  outbox.enqueue({
    type: 'session.activity',
    critical: false,
    sessionId: 's1',
    payload: { sessionId: 's1', activity: 2 },
  });
  const appended = outbox.flush();
  assert.equal(appended.length, 2);
  assert.deepEqual(
    appended.map((event) => event.seq),
    [1, 2],
  );
  assert.deepEqual(appended[0]!.payload, { sessionIds: ['a', 'b'] });
  assert.deepEqual(appended[1]!.payload, { sessionId: 's1', activity: 2 });

  // Dropping the oldest pending best-effort event leaves no seq hole.
  const dir2 = tempDir('drop');
  const files2 = files(dir2);
  const { log: log2, events: events2 } = captureLog();
  const outbox2 = new RunnerOutbox({ generation: 2, ...files2, log: log2 });
  for (let i = 0; i < MAX_BEST_EFFORT_PENDING + 1; i += 1) {
    outbox2.enqueue({
      type: 'session.activity',
      critical: false,
      sessionId: `s${i}`,
      payload: { sessionId: `s${i}`, activity: i },
    });
  }
  assert.equal(outbox2.pendingCount(), MAX_BEST_EFFORT_PENDING);
  const flushed = outbox2.flush();
  assert.equal(flushed.length, MAX_BEST_EFFORT_PENDING);
  assert.equal(flushed[0]!.seq, 1);
  assert.equal(flushed.at(-1)!.seq, MAX_BEST_EFFORT_PENDING);
  assert.equal(events2.filter((item) => item.event === 'runner_outbox_best_effort_dropped').length, 1);
  assert.equal(events.length, 0);
});

test('backpressure still triggers while a partial tail cannot be repaired and clears after recovery', () => {
  const dir = tempDir('tail-repair-backpressure');
  const { outboxFile, metaFile } = files(dir);
  const { log, events } = captureLog();
  let failWrites = true;
  let firstAppend = true;
  const partial = '{"v":1,"eventId":"1-1","generation":1';
  const enospc = (): Error => Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
  const storage: OutboxStorage = {
    read: (file) => defaultOutboxStorage.read(file),
    writeAtomic: (file, content) => {
      if (failWrites) throw enospc();
      defaultOutboxStorage.writeAtomic(file, content);
    },
    appendLine: (file, line) => {
      if (failWrites) {
        if (firstAppend) {
          firstAppend = false;
          fs.appendFileSync(file, partial);
        }
        throw enospc();
      }
      defaultOutboxStorage.appendLine(file, line);
    },
  };
  let resumed = 0;
  const outbox = new RunnerOutbox({
    generation: 1,
    outboxFile,
    metaFile,
    storage,
    log,
    maxEvents: 2,
    onBackpressureCleared: () => {
      resumed += 1;
    },
  });

  for (let i = 0; i < 4; i += 1) {
    outbox.publish({ type: 'telemetry.turn', critical: true, payload: { i } });
  }
  assert.equal(outbox.pendingCount(), 4);
  assert.equal(outbox.isBackpressured(), true);
  assert.deepEqual(
    events.filter((item) => item.event === 'runner_outbox_backpressure').map((item) => item.fields),
    [{ generation: 1, pendingCritical: 3, pendingBestEffort: 0, result: 'paused' }],
  );
  assert.equal(fs.readFileSync(outboxFile, 'utf8'), partial);
  assert.equal(resumed, 0);

  // The disk recovers: the partial tail is truncated, all pending events are
  // appended in order, and acking frees capacity so dispatch resumes once.
  failWrites = false;
  const appended = outbox.flush();
  assert.deepEqual(
    appended.map((event) => event.seq),
    [1, 2, 3, 4],
  );
  assert.equal(outbox.pendingCount(), 0);
  assert.equal(outbox.isBackpressured(), true, 'pending moved to durable; only acking frees capacity');
  assert.equal(resumed, 0);
  const read = readOutbox({ outboxFile, metaFile, generation: 1 });
  assert.deepEqual(
    read.events.map((event) => event.seq),
    [1, 2, 3, 4],
  );
  assert.deepEqual(read.gaps, []);
  assert.equal(read.truncatedTail, false);
  assert.equal(
    events.filter((item) => item.event === 'runner_outbox_tail_repair_failed').length,
    3,
    'repair failed once per flush while the disk was full',
  );

  assert.equal(outbox.compact(4), true);
  assert.equal(outbox.isBackpressured(), false);
  assert.equal(resumed, 1);
});

test('a failed read of an existing outbox never clears the pending tail repair', () => {
  const dir = tempDir('tail-read-fail');
  const { outboxFile, metaFile } = files(dir);
  const { log } = captureLog();
  const partial = '{"v":1,"eventId":"1-1","generation":1';
  fs.writeFileSync(outboxFile, partial);
  let readFails = false;
  let repairFails = true;
  const storage: OutboxStorage = {
    read: (file) => (readFails && file === outboxFile ? null : defaultOutboxStorage.read(file)),
    writeAtomic: (file, content) => {
      if (repairFails) throw new Error('disk full');
      defaultOutboxStorage.writeAtomic(file, content);
    },
    appendLine: (file, line) => defaultOutboxStorage.appendLine(file, line),
  };
  const outbox = new RunnerOutbox({ generation: 1, outboxFile, metaFile, storage, log });
  // Startup repair left the tail pending; a later read now fails transiently.
  readFails = true;
  outbox.enqueue({ type: 'telemetry.turn', critical: true, payload: {} });
  assert.deepEqual(outbox.flush(), []);
  assert.equal(fs.readFileSync(outboxFile, 'utf8'), partial, 'nothing is appended onto the partial line');

  readFails = false;
  repairFails = false;
  const appended = outbox.flush();
  assert.equal(appended.length, 1);
  assert.equal(appended[0]!.seq, 1);
  const read = readOutbox({ outboxFile, metaFile, generation: 1 });
  assert.deepEqual(
    read.events.map((event) => event.seq),
    [1],
  );
  assert.deepEqual(read.gaps, []);
});

test('critical overflow keeps every event and pauses dispatch with backpressure log', () => {
  const dir = tempDir('backpressure');
  const { outboxFile, metaFile } = files(dir);
  const { log, events } = captureLog();
  const outbox = new RunnerOutbox({ generation: 4, outboxFile, metaFile, maxEvents: 2, log });
  for (let i = 0; i < 3; i += 1) {
    outbox.publish({ type: 'telemetry.turn', critical: true, payload: { i } });
  }
  assert.equal(lines(outboxFile).length, 3, 'critical events are never dropped');
  assert.equal(outbox.isBackpressured(), true);
  assert.deepEqual(
    events.filter((item) => item.event === 'runner_outbox_backpressure').map((item) => item.fields),
    [{ generation: 4, pendingCritical: 3, pendingBestEffort: 0, result: 'paused' }],
  );
  outbox.compact(3);
  assert.equal(outbox.isBackpressured(), false);
  assert.equal(lines(outboxFile).length, 0);
});

test('compaction writes meta before replacing the outbox and keeps only the unacked suffix', () => {
  const dir = tempDir('compact-order');
  const { outboxFile, metaFile } = files(dir);
  const ops: string[] = [];
  const storage: OutboxStorage = {
    read: (file) => defaultOutboxStorage.read(file),
    appendLine: (file, line) => defaultOutboxStorage.appendLine(file, line),
    writeAtomic: (file, content) => {
      ops.push(path.basename(file));
      defaultOutboxStorage.writeAtomic(file, content);
    },
  };
  const outbox = new RunnerOutbox({ generation: 5, outboxFile, metaFile, storage });
  for (let i = 0; i < 3; i += 1) outbox.publish({ type: 'telemetry.turn', critical: true, payload: { i } });
  ops.length = 0;
  assert.equal(outbox.compact(2), true);
  assert.deepEqual(ops, ['outbox.meta.json', 'outbox.jsonl']);
  assert.deepEqual(
    lines(outboxFile).map((line) => line.seq),
    [3],
  );
  const meta = readOutboxMeta(metaFile, 5);
  assert.equal(meta.lastSeq, 3);
  assert.equal(meta.compactedThroughSeq, 2);
  assert.equal(outbox.compact(2), false, 'baseline never moves backwards');
});

test('crash between meta and outbox rewrite still starts reading from max(appliedSeq, compactedThroughSeq)', () => {
  const dir = tempDir('compact-crash');
  const { outboxFile, metaFile } = files(dir);
  let failOutboxWrite = false;
  const storage: OutboxStorage = {
    read: (file) => defaultOutboxStorage.read(file),
    appendLine: (file, line) => defaultOutboxStorage.appendLine(file, line),
    writeAtomic: (file, content) => {
      if (failOutboxWrite && file === outboxFile) throw new Error('crash before outbox rewrite');
      defaultOutboxStorage.writeAtomic(file, content);
    },
  };
  const outbox = new RunnerOutbox({ generation: 6, outboxFile, metaFile, storage });
  for (let i = 0; i < 3; i += 1) outbox.publish({ type: 'telemetry.turn', critical: true, payload: { i } });
  failOutboxWrite = true;
  assert.throws(() => outbox.compact(2));
  // Meta is new, the old file still carries the already-acked prefix.
  assert.equal(readOutboxMeta(metaFile, 6).compactedThroughSeq, 2);
  assert.deepEqual(
    lines(outboxFile).map((line) => line.seq),
    [1, 2, 3],
  );

  const readWithAck = readOutbox({ outboxFile, metaFile, generation: 6, appliedSeq: 0 });
  assert.deepEqual(
    readWithAck.events.map((event) => event.seq),
    [3],
  );
  assert.deepEqual(readWithAck.gaps, []);

  const readBehind = readOutbox({ outboxFile, metaFile, generation: 6, appliedSeq: 1 });
  assert.deepEqual(
    readBehind.events.map((event) => event.seq),
    [3],
  );
  const readAhead = readOutbox({ outboxFile, metaFile, generation: 6, appliedSeq: 3 });
  assert.deepEqual(readAhead.events, []);
});
