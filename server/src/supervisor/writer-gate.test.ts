import assert from 'node:assert/strict';
import test from 'node:test';
import {
  WriterGateError,
  acceptWriteLease,
  assertCanWritePersistentState,
  beginGrantAcceptance,
  canWritePersistentState,
  clearGrantAcceptance,
  currentWriteIdentity,
  getWriterLease,
  installWriterGate,
  isActiveWriter,
  isHeldWriter,
  isWriterGateDraining,
  markWriterDraining,
  resetWriterGateForTests,
  writerGateDeniedCode,
} from './writer-gate.js';
import type { WriteLease } from './schema.js';

const ME = 'api-me';
const OTHER = 'api-other';

function lease(
  state: WriteLease['state'],
  epoch: number,
  holder: string | null = state === 'free' ? null : ME,
): WriteLease {
  return {
    epoch,
    state,
    holder: holder ? { apiBootId: holder, pid: holder === ME ? 1001 : 1002, buildKey: 'b' } : null,
  };
}

test.afterEach(() => resetWriterGateForTests());

test('legacy process (no gate installed) stays writable', () => {
  assert.equal(canWritePersistentState(), true);
  assertCanWritePersistentState();
  assert.equal(isActiveWriter(), true);
  assert.equal(isHeldWriter(), true);
  assert.equal(writerGateDeniedCode(), null);
  assert.equal(isWriterGateDraining(), false);
});

test('trial / never-authorized API: no writes, api_not_writer', () => {
  installWriterGate(ME);
  assert.equal(getWriterLease(), null);
  assert.equal(canWritePersistentState(), false);
  assert.equal(isActiveWriter(), false);
  assert.equal(isHeldWriter(), false);
  assert.equal(writerGateDeniedCode(), 'api_not_writer');
  assert.throws(
    () => assertCanWritePersistentState(),
    (error: unknown) => error instanceof WriterGateError && error.code === 'api_not_writer',
  );

  // A lease for another holder is still not ours.
  acceptWriteLease(lease('held', 1, OTHER));
  assert.equal(canWritePersistentState(), false);
  assert.equal(writerGateDeniedCode(), 'api_not_writer');
  assert.equal(isWriterGateDraining(), false);

  // free never authorizes writes.
  acceptWriteLease(lease('free', 2));
  assert.equal(canWritePersistentState(), false);
  assert.equal(writerGateDeniedCode(), 'api_not_writer');
});

test('granted does not open HTTP writes, only the explicit reload window opens internal writes', () => {
  installWriterGate(ME);
  acceptWriteLease(lease('granted', 1));
  assert.equal(isActiveWriter(), false);
  assert.equal(isHeldWriter(), false);
  assert.equal(canWritePersistentState(), false);
  assert.equal(writerGateDeniedCode(), 'api_not_writer');
  assert.equal(beginGrantAcceptance(2), false, 'wrong epoch cannot open the window');
  assert.equal(beginGrantAcceptance(1), true);
  assert.equal(canWritePersistentState(), true, 'reload migration/state writes are allowed in the grant window');
  assertCanWritePersistentState();
  assert.equal(writerGateDeniedCode(), 'api_not_writer', 'HTTP writes stay refused while granted');
  assert.equal(isWriterGateDraining(), false);

  // Clear on activation failure / leave window.
  clearGrantAcceptance();
  assert.equal(canWritePersistentState(), false);

  // Activation to held: epoch unchanged, writes and HTTP both allowed.
  assert.equal(beginGrantAcceptance(1), true);
  acceptWriteLease(lease('held', 1));
  assert.equal(isActiveWriter(), true);
  assert.equal(isHeldWriter(), true);
  assert.equal(canWritePersistentState(), true);
  assert.equal(writerGateDeniedCode(), null);
  assert.equal(isWriterGateDraining(), false);
  assert.deepEqual(currentWriteIdentity(), { apiBootId: ME, writeEpoch: 1 });
});

test('draining old holder: releasing allows internal writes but HTTP answers api_draining', () => {
  installWriterGate(ME);
  acceptWriteLease(lease('granted', 1));
  assert.equal(beginGrantAcceptance(1), true);
  acceptWriteLease(lease('held', 1));
  acceptWriteLease(lease('releasing', 1));

  assert.equal(isActiveWriter(), true);
  assert.equal(isHeldWriter(), false);
  assert.equal(canWritePersistentState(), true, 'drain flush/audit writes still allowed');
  assert.equal(writerGateDeniedCode(), 'api_draining');
  assert.equal(isWriterGateDraining(), true);

  // Released to free (epoch +1): old API stays on the api_draining path, never api_not_writer.
  acceptWriteLease(lease('free', 2));
  assert.equal(isActiveWriter(), false);
  assert.equal(canWritePersistentState(), false);
  assert.equal(writerGateDeniedCode(), 'api_draining');
  assert.equal(isWriterGateDraining(), true);
  assert.throws(
    () => assertCanWritePersistentState(),
    (error: unknown) => error instanceof WriterGateError && error.code === 'api_draining',
  );

  // A later lease granted to another holder does not turn the old API into a trial.
  acceptWriteLease(lease('granted', 3, OTHER));
  acceptWriteLease(lease('held', 3, OTHER));
  assert.equal(writerGateDeniedCode(), 'api_draining');
  assert.equal(canWritePersistentState(), false);
  assert.equal(isWriterGateDraining(), true);
});

test('revoked holder (held -> free without releasing) maps to api_draining after having held', () => {
  installWriterGate(ME);
  acceptWriteLease(lease('granted', 1));
  acceptWriteLease(lease('held', 1));
  acceptWriteLease(lease('free', 2));
  assert.equal(canWritePersistentState(), false);
  assert.equal(writerGateDeniedCode(), 'api_draining');
  assert.equal(isWriterGateDraining(), true);
});

test('older epochs are ignored and mismatched holders clear the grant window', () => {
  installWriterGate(ME);
  acceptWriteLease(lease('granted', 5));
  assert.equal(beginGrantAcceptance(5), true);
  assert.equal(canWritePersistentState(), true);
  assert.equal(acceptWriteLease(lease('free', 4)).epoch, 5, 'stale epoch push ignored');
  assert.equal(canWritePersistentState(), true);
  acceptWriteLease(lease('granted', 6, OTHER));
  assert.equal(canWritePersistentState(), false);
  assert.equal(beginGrantAcceptance(5), false);
});

test('markWriterDraining forces drain responses even before held', () => {
  installWriterGate(ME);
  markWriterDraining();
  assert.equal(isWriterGateDraining(), true);
  assert.equal(writerGateDeniedCode(), 'api_draining');
});

test('old API cannot write runner-outbox-ack.json after losing the write lease', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-gate-outbox-'));
  process.env.HERMIT_STATE_DIR = dir;
  process.env.HERMIT_DATA_DIR = dir;
  process.env.HERMIT_CONFIG_FILE = path.join(dir, 'config.json');
  try {
    const { OutboxConsumer } = await import('../runner/applier.js');
    const { RunnerOutbox } = await import('../runner/outbox.js');
    const outboxFile = path.join(dir, 'outbox.jsonl');
    const metaFile = path.join(dir, 'outbox.meta.json');
    const ackFile = path.join(dir, 'runner-outbox-ack.json');
    const outbox = new RunnerOutbox({ generation: 1, outboxFile, metaFile });
    outbox.publish({ type: 'a', critical: true, payload: {} });
    const initialAck = `${JSON.stringify({ version: 1, generations: {} })}\n`;
    fs.writeFileSync(ackFile, initialAck);

    installWriterGate(ME);
    acceptWriteLease(lease('granted', 1));
    assert.equal(beginGrantAcceptance(1), true);
    acceptWriteLease(lease('held', 1));
    acceptWriteLease(lease('free', 2));
    assert.equal(writerGateDeniedCode(), 'api_draining');
    assert.equal(canWritePersistentState(), false);

    let handlerCalled = false;
    const consumer = new OutboxConsumer({
      generation: 1,
      outboxFile,
      metaFile,
      ackFile,
      handlers: {
        a: () => {
          handlerCalled = true;
        },
      },
    });
    const summary = await consumer.drain();
    assert.equal(handlerCalled, false, 'events must not apply while non-writer');
    assert.equal(summary.applied, 0);
    assert.equal(summary.appliedSeq, 0);
    assert.equal(fs.readFileSync(ackFile, 'utf8'), initialAck, 'ack file must not be written');
    assert.equal(fs.readFileSync(outboxFile, 'utf8').trim().split('\n').length, 1, 'outbox not compacted');
  } finally {
    resetWriterGateForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-1 sticky draining: reclaiming the lease in the same process resets draining and denial code', () => {
  installWriterGate(ME);
  acceptWriteLease(lease('granted', 1));
  assert.equal(beginGrantAcceptance(1), true);
  acceptWriteLease(lease('held', 1));
  acceptWriteLease(lease('releasing', 1));
  assert.equal(writerGateDeniedCode(), 'api_draining');
  acceptWriteLease(lease('free', 2));
  assert.equal(writerGateDeniedCode(), 'api_draining');

  // New grant to this process: not draining anymore, but HTTP stays refused
  // until activation (api_not_writer, not the stale api_draining path).
  acceptWriteLease(lease('granted', 3));
  assert.equal(isWriterGateDraining(), false);
  assert.equal(writerGateDeniedCode(), 'api_not_writer');
  assert.equal(beginGrantAcceptance(3), true);
  acceptWriteLease(lease('held', 3));
  assert.equal(isWriterGateDraining(), false);
  assert.equal(writerGateDeniedCode(), null);
  assert.equal(canWritePersistentState(), true);
  assertCanWritePersistentState();

  // keep_held reconnect: a repeated held push for the current holder clears a
  // locally marked draining state.
  markWriterDraining();
  assert.equal(writerGateDeniedCode(), 'api_draining');
  acceptWriteLease(lease('held', 3));
  assert.equal(isWriterGateDraining(), false);
  assert.equal(writerGateDeniedCode(), null);
  assert.equal(canWritePersistentState(), true);
});
