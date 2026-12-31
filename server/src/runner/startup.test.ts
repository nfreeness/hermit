import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-runner-startup-test-'));
const dataDir = path.join(stateDir, 'data');
fs.mkdirSync(dataDir, { recursive: true });
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_DATA_DIR = dataDir;
process.env.HERMIT_CONFIG_FILE = path.join(stateDir, 'config.json');

const { OutboxBootGate } = await import('./startup.js');
const { OutboxConsumer } = await import('./applier.js');
const { RunnerOutbox, defaultOutboxStorage } = await import('./outbox.js');
const { RunnerDomain } = await import('./writeback.js');
type OutboxStorage = import('./outbox.js').OutboxStorage;

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function spyStorage(onRead: () => void): OutboxStorage {
  return {
    read: (file) => {
      onRead();
      return defaultOutboxStorage.read(file);
    },
    appendLine: (file, line) => defaultOutboxStorage.appendLine(file, line),
    writeAtomic: (file, content) => defaultOutboxStorage.writeAtomic(file, content),
  };
}

test('the outbox consumer never reads or applies events before boot initialization finishes', async () => {
  const dir = fs.mkdtempSync(path.join(stateDir, 'gate-'));
  const outboxFile = path.join(dir, 'outbox.jsonl');
  const metaFile = path.join(dir, 'outbox.meta.json');
  const ackFile = path.join(dir, 'ack.json');
  new RunnerOutbox({ generation: 1, outboxFile, metaFile }).publish({
    type: 'probe',
    critical: true,
    payload: { id: 1 },
  });

  let reads = 0;
  const storage = spyStorage(() => {
    reads += 1;
  });
  const order: string[] = [];
  const gate = new OutboxBootGate();
  // An early registration (e.g. from module top level) must still wait for
  // the instance guard and state initialization before touching runner files.
  gate.start(() => {
    order.push('start');
    const consumer = new OutboxConsumer({
      generation: 1,
      outboxFile,
      metaFile,
      ackFile,
      handlers: {
        probe: () => {
          order.push('handler');
        },
      },
      storage,
    });
    queueMicrotask(() => {
      order.push('drain-scheduled');
      void consumer.drain();
    });
  });

  // Async boot phases like `assertNoLiveInstance` / `initializeAppState`.
  order.push('guard');
  await Promise.resolve();
  await Promise.resolve();
  order.push('initialize');
  await tick();
  assert.deepEqual(order, ['guard', 'initialize']);
  assert.equal(reads, 0);
  assert.equal(fs.existsSync(ackFile), false, 'no ack is written before initialization');

  gate.markReady();
  await tick();
  await tick();
  assert.ok(order.indexOf('start') > order.indexOf('initialize'));
  assert.ok(order.indexOf('handler') > order.indexOf('start'));
  assert.equal(order.includes('drain-scheduled'), true);
  assert.ok(reads > 0);
});

test('queued starts run once on markReady and late starts run immediately', () => {
  const gate = new OutboxBootGate();
  const calls: string[] = [];
  gate.start(() => calls.push('early'));
  assert.equal(gate.isReady(), false);
  gate.markReady();
  gate.markReady();
  gate.start(() => calls.push('late'));
  assert.equal(gate.isReady(), true);
  assert.deepEqual(calls, ['early', 'late']);
});

test('RunnerDomain construction and idle checks do not read outbox files', () => {
  const dir = fs.mkdtempSync(path.join(stateDir, 'lazy-'));
  const outboxFile = path.join(dir, 'outbox.jsonl');
  const metaFile = path.join(dir, 'outbox.meta.json');
  new RunnerOutbox({ generation: 1, outboxFile, metaFile }).publish({
    type: 'probe',
    critical: true,
    payload: {},
  });
  let reads = 0;
  const storage = spyStorage(() => {
    reads += 1;
  });
  const domain = new RunnerDomain({ generation: 1, dir, storage });
  assert.equal(reads, 0);
  assert.equal(domain.isDispatchPaused(), false);
  domain.flush();
  assert.equal(reads, 0, 'flush before any event must not touch the outbox');
  domain.recordTurn('s1', 0.1, 10);
  assert.ok(reads > 0, 'first emitted event constructs the outbox and reads its files');
});
