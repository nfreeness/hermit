import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-pairing-test-'));
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_CONFIG_FILE = path.join(stateDir, 'config.json');

const {
  clearPairingCode,
  consumePairingCode,
  createPairingCode,
  formatPairingCode,
  pairingRequiresSecret,
  verifyPairingCode,
} = await import('./pairing.js');
const { applyPublicState, resetPublicStateForTests } = await import('./public-access.js');

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

test.beforeEach(() => clearPairingCode());
test.afterEach(() => resetPublicStateForTests());

/** Public mode on, as if a Funnel entry had just been probed. */
function publicEntry(): void {
  applyPublicState({
    funnelOrigins: ['https://box.tail0.ts.net'],
    envOrigins: [],
    probeOk: true,
    tailnetHttpsHosts: ['box.tail0.ts.net'],
  });
}

/** No public entry: the old six-digit flow. */
function privateEntry(): void {
  applyPublicState({
    funnelOrigins: [],
    envOrigins: [],
    probeOk: true,
    tailnetHttpsHosts: [],
  });
}

test('a code is six digits and readable in groups', () => {
  const { code } = createPairingCode();
  assert.match(code, /^\d{6}$/);
  assert.equal(formatPairingCode(code), `${code.slice(0, 3)} ${code.slice(3)}`);
});

test('a correct code works once, then never again', () => {
  const { code } = createPairingCode();
  assert.deepEqual(verifyPairingCode(code, '10.0.0.1'), { ok: true });
  assert.deepEqual(verifyPairingCode(code, '10.0.0.1'), { ok: false, reason: 'invalid' });
});

test('a checked-but-unconsumed code survives a failed device write', () => {
  const { code } = createPairingCode();
  // The route checks first, then saves the device: if the save fails, the
  // phone must be able to retry the same code.
  assert.deepEqual(verifyPairingCode(code, '10.0.0.1', { consume: false }), { ok: true });
  assert.deepEqual(verifyPairingCode(code, '10.0.0.1', { consume: false }), { ok: true });
  consumePairingCode();
  assert.deepEqual(verifyPairingCode(code, '10.0.0.1'), { ok: false, reason: 'invalid' });
});

test('a new code replaces the previous one', () => {
  const first = createPairingCode();
  const second = createPairingCode();
  assert.deepEqual(verifyPairingCode(first.code, '10.0.0.2'), { ok: false, reason: 'invalid' });
  assert.deepEqual(verifyPairingCode(second.code, '10.0.0.2'), { ok: true });
});

test('spaces and non-digits are handled without throwing', () => {
  const { code } = createPairingCode();
  const spaced = `${code.slice(0, 3)} ${code.slice(3)}`;
  assert.deepEqual(verifyPairingCode(spaced, '10.0.0.3'), { ok: true });

  const next = createPairingCode();
  assert.deepEqual(verifyPairingCode('abcdef', '10.0.0.4'), { ok: false, reason: 'invalid' });
  assert.deepEqual(verifyPairingCode(null, '10.0.0.4'), { ok: false, reason: 'invalid' });
  assert.deepEqual(verifyPairingCode(next.code, '10.0.0.4'), { ok: true });
});

test('malformed input cannot burn the live code', () => {
  const { code } = createPairingCode();
  for (let index = 0; index < 12; index += 1) {
    // A different source each time, so the per-source throttle is not what
    // saves the code — this is about the attempt counter.
    assert.deepEqual(verifyPairingCode(`junk-${index}`, `10.5.0.${index}`), {
      ok: false,
      reason: 'invalid',
    });
  }
  assert.deepEqual(verifyPairingCode(code, '10.5.0.99'), { ok: true });
});

test('ten wrong guesses kill the code', () => {
  const { code } = createPairingCode();
  const wrong = code === '000000' ? '000001' : '000000';
  for (let index = 0; index < 10; index += 1) {
    assert.deepEqual(verifyPairingCode(wrong, `10.1.0.${index}`), {
      ok: false,
      reason: 'invalid',
    });
  }
  // Even the right code is gone.
  assert.deepEqual(verifyPairingCode(code, '10.1.0.99'), { ok: false, reason: 'invalid' });
});

test('one source cannot try more than ten times a minute', () => {
  const { code } = createPairingCode();
  const wrong = code === '000000' ? '000001' : '000000';
  for (let index = 0; index < 10; index += 1) {
    verifyPairingCode(wrong, '10.2.0.1');
  }
  // Those ten guesses killed that code; a fresh code does not hand the same
  // source a fresh minute.
  const { code: next } = createPairingCode();
  assert.deepEqual(verifyPairingCode(next, '10.2.0.1'), { ok: false, reason: 'throttled' });
});

test('junk from one source does not spend its budget', () => {
  const { code } = createPairingCode();
  // A stranger sharing the address (or an owner fat-fingering) must not be
  // able to lock the real code out: malformed input cannot brute-force
  // anything, so it is not charged to the source's window.
  for (let index = 0; index < 20; index += 1) {
    assert.deepEqual(verifyPairingCode('12345', '10.6.0.1'), {
      ok: false,
      reason: 'invalid',
    });
  }
  assert.deepEqual(verifyPairingCode(code, '10.6.0.1'), { ok: true });
});

test('a code expires after five minutes', (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const { code } = createPairingCode();
  t.mock.timers.tick(5 * 60 * 1000 + 1);
  assert.deepEqual(verifyPairingCode(code, '10.3.0.1'), { ok: false, reason: 'invalid' });
  t.mock.timers.reset();
});

test('clearing makes the code invalid immediately', () => {
  const { code } = createPairingCode();
  clearPairingCode();
  assert.deepEqual(verifyPairingCode(code, '10.4.0.1'), { ok: false, reason: 'invalid' });
});

test('a code carries a 128-bit URL-safe secret', () => {
  const { secret, formatted } = createPairingCode();
  assert.match(secret, /^[A-Za-z0-9_-]{22}$/);
  assert.match(formatted, /^\d{3} \d{3}$/);
  // A new code is a new secret: the QR code from the previous one is dead.
  assert.notEqual(createPairingCode().secret, secret);
});

test('the secret is required exactly when the public entry is on', () => {
  privateEntry();
  assert.equal(pairingRequiresSecret(), false);
  publicEntry();
  assert.equal(pairingRequiresSecret(), true);
});

test('a missing or wrong secret never spends the code', () => {
  publicEntry();
  const { code, secret } = createPairingCode();
  assert.deepEqual(verifyPairingCode(code, '10.7.0.1', { requireSecret: true }), {
    ok: false,
    reason: 'invalid',
  });
  // Twenty wrong guesses: enough to kill the code if the secret were charged
  // like a code guess, and exactly what an internet stranger could send.
  for (let index = 0; index < 20; index += 1) {
    assert.deepEqual(
      verifyPairingCode(code, '10.7.0.1', {
        requireSecret: true,
        secret: `wrong-secret-${index}`,
      }),
      { ok: false, reason: 'invalid' },
    );
  }
  assert.deepEqual(verifyPairingCode(code, '10.7.0.1', { requireSecret: true, secret }), {
    ok: true,
  });
});

test('a malformed secret is not a guess either', () => {
  publicEntry();
  const { code, secret } = createPairingCode();
  for (const value of ['', 'short', 'has spaces in it', '*'.repeat(32), null, 42]) {
    assert.deepEqual(verifyPairingCode(code, '10.8.0.1', { requireSecret: true, secret: value }), {
      ok: false,
      reason: 'invalid',
    });
  }
  assert.deepEqual(verifyPairingCode(code, '10.8.0.1', { requireSecret: true, secret }), {
    ok: true,
  });
});

test('a correct secret but a wrong code still burns attempts', () => {
  publicEntry();
  const { code, secret } = createPairingCode();
  const wrong = code === '000000' ? '000001' : '000000';
  for (let index = 0; index < 10; index += 1) {
    assert.deepEqual(verifyPairingCode(wrong, `10.9.0.${index}`, { requireSecret: true, secret }), {
      ok: false,
      reason: 'invalid',
    });
  }
  assert.deepEqual(verifyPairingCode(code, '10.9.0.99', { requireSecret: true, secret }), {
    ok: false,
    reason: 'invalid',
  });
});

test('without public mode an old secret is ignored', () => {
  privateEntry();
  const { code, secret } = createPairingCode();
  // A `k` still in a bookmarked URL must not make the code unusable.
  assert.deepEqual(verifyPairingCode(code, '10.10.0.1', { secret: 'stale-secret-value' }), {
    ok: true,
  });
  const next = createPairingCode();
  assert.deepEqual(verifyPairingCode(next.code, '10.10.0.2', { secret }), { ok: true });
});

test('the secret dies with the code', () => {
  publicEntry();
  const { code, secret } = createPairingCode();
  clearPairingCode();
  assert.deepEqual(verifyPairingCode(code, '10.11.0.1', { requireSecret: true, secret }), {
    ok: false,
    reason: 'invalid',
  });
});

test('an expired code rejects a correct secret', (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  publicEntry();
  const { code, secret } = createPairingCode();
  t.mock.timers.tick(5 * 60 * 1000 + 1);
  assert.deepEqual(verifyPairingCode(code, '10.12.0.1', { requireSecret: true, secret }), {
    ok: false,
    reason: 'invalid',
  });
  t.mock.timers.reset();
});
