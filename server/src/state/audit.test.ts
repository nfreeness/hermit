import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// audit.ts binds STATE_DIR at import time; keep the developer's real log out of it.
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-audit-test-'));
process.env.HERMIT_STATE_DIR = stateDir;

const { AUDIT_FILE, AUDIT_PREVIOUS, audit, createSourceThrottle, flushAudit, setAuditSink } = await import(
  './audit.js'
);

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

test('an event is one JSON line, and the file is private', async () => {
  audit('test.event', { address: '203.0.113.7' });
  await flushAudit();

  const lines = fs.readFileSync(AUDIT_FILE, 'utf8').trim().split('\n');
  const last = JSON.parse(lines[lines.length - 1] ?? '{}') as Record<string, unknown>;
  assert.equal(last.event, 'test.event');
  assert.equal(last.address, '203.0.113.7');
  assert.equal(typeof last.at, 'string');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(AUDIT_FILE).mode & 0o777, 0o600);
  }
});

test('a full log is rotated and keeps recording', async () => {
  const full = 2 * 1024 * 1024 + 1;
  fs.writeFileSync(AUDIT_FILE, 'x'.repeat(full));

  audit('test.after-rotation');
  await flushAudit();

  assert.equal(fs.statSync(AUDIT_PREVIOUS).size, full);
  const lines = fs.readFileSync(AUDIT_FILE, 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  assert.equal((JSON.parse(lines[0] ?? '{}') as { event: string }).event, 'test.after-rotation');
});

test('the source throttle is fire-and-forget and never leaves an unhandled rejection', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    const note = createSourceThrottle('test.throttled', 60_000);
    note('203.0.113.9', { phase: 'first' });
    note('203.0.113.9', { phase: 'duplicate' });
    note('203.0.113.10', { phase: 'other' });
    await flushAudit();
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }

  assert.deepEqual(unhandled, []);
  const events = fs
    .readFileSync(AUDIT_FILE, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { event?: string; address?: string })
    .filter((line) => line.event === 'test.throttled');
  assert.deepEqual(
    events.map((line) => line.address),
    ['203.0.113.9', '203.0.113.10'],
  );
});

test('an injected sink receives events and flush waits for it instead of writing the file', async () => {
  const received: Array<{ event: string; detail: Record<string, unknown> }> = [];
  let flushes = 0;
  setAuditSink({
    record(event, detail) {
      received.push({ event, detail });
    },
    async flush() {
      flushes += 1;
    },
  });
  try {
    const before = fs.existsSync(AUDIT_FILE) ? fs.readFileSync(AUDIT_FILE, 'utf8') : '';
    audit('test.forwarded', { reason: 'unit' });
    await flushAudit();
    assert.deepEqual(received, [{ event: 'test.forwarded', detail: { reason: 'unit' } }]);
    assert.equal(flushes, 1);
    const after = fs.existsSync(AUDIT_FILE) ? fs.readFileSync(AUDIT_FILE, 'utf8') : '';
    assert.equal(after, before);
  } finally {
    setAuditSink(null);
  }
  audit('test.local-again');
  await flushAudit();
  const lines = fs.readFileSync(AUDIT_FILE, 'utf8').trim().split('\n');
  assert.equal((JSON.parse(lines[lines.length - 1] ?? '{}') as { event?: string }).event, 'test.local-again');
});
