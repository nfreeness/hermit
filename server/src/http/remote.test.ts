import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// remote.js pulls in auth.js, whose module init reads (and may create) the
// owner token. Keep that out of the developer's real ~/.hermit-ai.
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-remote-test-'));
process.env.HERMIT_STATE_DIR = stateDir;

// The address is a pure function of the tailnet, the port and the listener's
// host, so these tests pass the host explicitly instead of depending on how the
// developer started the server.
const { httpOriginFor, loopbackOnlyListener, staleServeHost } = await import('./remote.js');

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

const tailscale = {
  origins: ['http://100.64.0.10:8787', 'https://box-1.tailnet-example.ts.net'],
};

test('a loopback listener offers no address and says why', () => {
  assert.equal(loopbackOnlyListener('127.0.0.1'), true);
  assert.equal(loopbackOnlyListener('127.0.0.2'), true);
  assert.equal(loopbackOnlyListener('::ffff:127.0.0.1'), true);
  // The hex spelling of the same mapped address: one normalizer decides both.
  assert.equal(loopbackOnlyListener('::ffff:7f00:1'), true);
  assert.equal(loopbackOnlyListener('localhost'), true);
  assert.equal(loopbackOnlyListener('::'), false);
  assert.deepEqual(httpOriginFor(tailscale, 8787, '127.0.0.1'), { reason: 'loopback' });
});

test('a dual-stack listener offers the tailnet address', () => {
  assert.deepEqual(httpOriginFor(tailscale, 8787, '::'), {
    origin: 'http://100.64.0.10:8787',
  });
});

test('a listener bound to one address does not advertise another', () => {
  // The tailnet origin is not on the bound address, so it is not reachable.
  assert.deepEqual(httpOriginFor(tailscale, 8787, '192.168.3.20'), { reason: 'not-allowed' });
  // Bound to the tailnet address itself: the origin is the one to offer.
  assert.deepEqual(httpOriginFor(tailscale, 8787, '100.64.0.10'), {
    origin: 'http://100.64.0.10:8787',
  });
});

test('a listener bound to IPv6 has no IPv4 address to offer', () => {
  assert.deepEqual(httpOriginFor({ origins: [] }, 8787, 'fd7a:115c:a1e0::1'), {
    reason: 'bound',
  });
});

test('an IPv6-bound listener matches its bracketed tailnet origin', () => {
  // URL.hostname keeps the brackets; boundAddress() does not. They must still
  // compare equal, or the settings page hides a working direct address.
  assert.deepEqual(httpOriginFor({ origins: ['http://[fd7a:115c:a1e0::1]:8787'] }, 8787, 'fd7a:115c:a1e0::1'), {
    origin: 'http://[fd7a:115c:a1e0::1]:8787',
  });
});

test('a serve rule that names the old host is reported', () => {
  assert.equal(
    staleServeHost(['box-1.tailnet-example.ts.net'], 'box.tailnet-example.ts.net'),
    'box-1.tailnet-example.ts.net',
  );
});

test('a serve rule for the current host is not stale', () => {
  assert.equal(staleServeHost(['box.tailnet-example.ts.net'], 'box.tailnet-example.ts.net'), undefined);
  assert.equal(staleServeHost(['BOX.tailnet-example.ts.net.'], 'box.tailnet-example.ts.net'), undefined);
});

test('no serve rules or no tailnet name cannot be stale', () => {
  assert.equal(staleServeHost([], 'box.tailnet-example.ts.net'), undefined);
  assert.equal(staleServeHost(['old.tailnet-example.ts.net'], undefined), undefined);
});
