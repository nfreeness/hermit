import assert from 'node:assert/strict';
import fs from 'node:fs';
import { networkInterfaces } from 'node:os';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { Request } from 'express';

// auth.ts resolves the token at import time, and a refused capability appends
// to the audit log: keep both out of ~/.hermit-ai.
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-auth-test-'));
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_TOKEN = 'auth-test-token';
process.env.HERMIT_WEB_PORT = '5299';

test.after(async () => {
  const { flushAudit } = await import('../state/audit.js');
  await flushAudit();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

const {
  buildSourceList,
  checkHttpAccess,
  checkPairAccess,
  checkUpgrade,
  clientAddress,
  isLocalOwnerHeaderRequest,
  isLocalRequest,
  isLoopback,
  isOwnerRequest,
  isSelfDeviceRequest,
  mayRevokeDevice,
  originAllowed,
  rotateToken,
  setDynamicOrigins,
  setOriginRejectedHandler,
  sourceAllowedByList,
  sourceAllowedForRequest,
} = await import('./auth.js');
const { addDevice, removeDevice } = await import('../state/devices.js');
const { issueWsTicket } = await import('../state/ws-tickets.js');
const { applyPublicState, resetPublicStateForTests } = await import('../state/public-access.js');
const { PORT } = await import('../config.js');

/** No public entry: the behaviour every earlier test was written against. */
function privateEntry(): void {
  applyPublicState({
    funnelOrigins: [],
    envOrigins: [],
    probeOk: true,
    tailnetHttpsHosts: [],
  });
}

/** A public entry on the MagicDNS name, as Funnel 443 looks. */
function publicEntry(): void {
  applyPublicState({
    funnelOrigins: [`https://${TAILNET_HOST}`],
    envOrigins: [],
    probeOk: true,
    tailnetHttpsHosts: [TAILNET_HOST],
  });
}

test.beforeEach(() => {
  privateEntry();
  setDynamicOrigins([]);
});
test.after(() => resetPublicStateForTests());

interface FakeRequest {
  remote?: string;
  origin?: string;
  host?: string;
  authorization?: string;
}

function request({ remote = '127.0.0.1', origin, host = '127.0.0.1:8787', authorization }: FakeRequest): Request {
  return {
    socket: { remoteAddress: remote },
    headers: {
      ...(origin ? { origin } : {}),
      ...(host ? { host } : {}),
      ...(authorization ? { authorization } : {}),
    },
    query: {},
    url: '/api/health',
  } as unknown as Request;
}

function upgradeRequest(ticket: string, remote = '127.0.0.1'): Request {
  return {
    ...request({ remote }),
    url: `/ws?ticket=${encodeURIComponent(ticket)}`,
  } as unknown as Request;
}

const TAILNET_ORIGIN = 'https://box-1.tailnet-example.ts.net';
const TAILNET_HOST = 'box-1.tailnet-example.ts.net';

test('loopback means loopback only, not every local interface', async () => {
  assert.equal(isLoopback('127.0.0.1'), true);
  assert.equal(isLoopback('127.0.0.53'), true);
  assert.equal(isLoopback('::1'), true);
  assert.equal(isLoopback('::ffff:127.0.0.1'), true);
  assert.equal(isLoopback('::FFFF:127.0.0.1'), true);
  // A LAN or Tailscale address is this machine, but still a remote client.
  assert.equal(isLoopback('192.168.1.20'), false);
  assert.equal(isLoopback('100.64.0.10'), false);
  assert.equal(isLoopback('fd7a:115c:a1e0::1'), false);
  assert.equal(isLoopback(undefined), false);
});

test('no token is 401 even from loopback', async () => {
  const access = await checkHttpAccess(request({}));
  assert.equal(access.ok, false);
  assert.equal(access.status, 401);
});

test('the owner token unlocks loopback, and a paired token unlocks remote', async () => {
  assert.equal((await checkHttpAccess(request({ authorization: 'Bearer auth-test-token' }))).status, 200);
  const paired = await addDevice('auth remote device');
  assert.ok(paired);
  assert.equal(
    (await checkHttpAccess(request({ remote: '100.64.0.10', authorization: `Bearer ${paired.token}` }))).status,
    200,
  );
});

test('a wrong token is 401, not a loopback pass', async () => {
  const access = await checkHttpAccess(request({ authorization: 'Bearer nope' }));
  assert.equal(access.status, 401);
});

test('a discovered tailnet origin is accepted', async () => {
  setDynamicOrigins([TAILNET_ORIGIN]);
  try {
    assert.equal(originAllowed(TAILNET_ORIGIN, TAILNET_HOST), true);
    const access = await checkHttpAccess(
      request({
        // tailscale serve 把 tailnet 入口代理到本机 loopback。
        remote: '127.0.0.1',
        origin: TAILNET_ORIGIN,
        host: TAILNET_HOST,
        authorization: 'Bearer auth-test-token',
      }),
    );
    assert.equal(access.status, 200);
  } finally {
    setDynamicOrigins([]);
  }
});

test('an unknown origin is 403 even with a valid token', async () => {
  const access = await checkHttpAccess(
    request({
      remote: '100.64.0.10',
      origin: 'https://evil.example',
      host: '127.0.0.1:8787',
      authorization: 'Bearer auth-test-token',
    }),
  );
  assert.equal(access.ok, false);
  assert.equal(access.status, 403);
});

test('a tailnet IP origin on the server port is accepted with the token', async () => {
  setDynamicOrigins(['http://100.64.0.10:8787']);
  try {
    const access = await checkHttpAccess(
      request({
        // tailscale serve 把 tailnet 入口代理到本机 loopback。
        remote: '127.0.0.1',
        origin: 'http://100.64.0.10:8787',
        host: '100.64.0.10:8787',
        authorization: 'Bearer auth-test-token',
      }),
    );
    assert.equal(access.status, 200);
  } finally {
    setDynamicOrigins([]);
  }
});

test('the dev server port is allowed for the dev origin', async () => {
  assert.equal(originAllowed('http://localhost:5173', 'localhost:5173'), true);
  assert.equal(originAllowed('http://localhost:4173', 'localhost:4173'), true);
  // A dev supervisor can move Vite (`HERMIT_WEB_PORT`); its page origin is
  // still this server, so the custom port must pass the same check.
  assert.equal(originAllowed('http://localhost:5299', 'localhost:5299'), true);
});

test('a Host header outside the allow-list is rejected', async () => {
  assert.equal(originAllowed('http://localhost:5173', 'evil.example:5173'), false);
});

test('a rejected origin asks the remote layer to re-probe, without turning 403 into 500', async () => {
  const seen: string[] = [];
  setOriginRejectedHandler((origin) => {
    seen.push(origin);
    throw new Error('probe failed');
  });
  try {
    const access = await checkHttpAccess(
      request({ origin: 'https://new-name.ts.net', authorization: 'Bearer auth-test-token' }),
    );
    assert.equal(access.status, 403);
    assert.deepEqual(seen, ['https://new-name.ts.net']);
  } finally {
    setOriginRejectedHandler(null);
  }
});

/* --------------------------- source allow-list ---------------------------- */

test('the default sources are this machine plus the tailnet', async () => {
  const list = buildSourceList();
  assert.equal(sourceAllowedByList('127.0.0.1', list), true);
  assert.equal(sourceAllowedByList('::1', list), true);
  assert.equal(sourceAllowedByList('100.64.0.10', list), true);
  assert.equal(sourceAllowedByList('fd7a:115c:a1e0::1', list), true);
  // A dual-stack listener reports the IPv4 peer in mapped form.
  assert.equal(sourceAllowedByList('::ffff:100.64.0.10', list), true);
  // A LAN peer is not trusted just because it can reach the port.
  assert.equal(sourceAllowedByList('192.168.3.20', list), false);
  assert.equal(sourceAllowedByList('2001:db8::1', list), false);
  assert.equal(sourceAllowedByList(undefined, list), false);
});

test('extra sources extend the defaults and bad entries are reported', async () => {
  const invalid: string[] = [];
  const list = buildSourceList('192.168.3.0/24, 10.0.0.0/8, nonsense, 192.168.4.0/99', (value) => invalid.push(value));
  assert.equal(sourceAllowedByList('192.168.3.42', list), true);
  assert.equal(sourceAllowedByList('10.1.2.3', list), true);
  assert.equal(sourceAllowedByList('192.168.4.1', list), false);
  assert.equal(sourceAllowedByList('100.64.0.10', list), true);
  // A typo must not look like it took effect.
  assert.deepEqual(invalid, ['nonsense', '192.168.4.0/99']);
});

test('a missing or non-numeric prefix is rejected, never read as /0', async () => {
  const invalid: string[] = [];
  const list = buildSourceList('192.168.5.0/, 192.168.6.0/ 24, 10.0.0.0/8', (value) => invalid.push(value));
  // `Number('')` is 0: a trailing slash must not widen the list to every host.
  assert.equal(sourceAllowedByList('203.0.113.5', list), false);
  assert.equal(sourceAllowedByList('8.8.8.8', list), false);
  assert.equal(sourceAllowedByList('10.1.2.3', list), true);
  assert.deepEqual(invalid, ['192.168.5.0/', '192.168.6.0/ 24']);
});

test('an IPv4-mapped address is recognized in its hex spelling too', async () => {
  const list = buildSourceList();
  assert.equal(sourceAllowedByList('::ffff:7f00:1', list), true); // 127.0.0.1
  assert.equal(sourceAllowedByList('::ffff:6440:000a', list), true); // 100.64.0.10
  assert.equal(sourceAllowedByList('::ffff:c0a8:0314', list), false); // 192.168.3.20
});

test('a LAN peer is refused before the token is even considered', async () => {
  const withToken = await checkHttpAccess(request({ remote: '192.168.3.20', authorization: 'Bearer auth-test-token' }));
  assert.equal(withToken.status, 403);
  assert.equal((await checkHttpAccess(request({ remote: '192.168.3.20' }))).status, 403);
  assert.equal((await checkUpgrade(request({ remote: '192.168.3.20' }))).status, 403);
});

test('checkUpgrade carries the ticket client descriptor into the handshake identity', async () => {
  const added = await addDevice('ticket client device');
  assert.ok(added);
  const client = { clientId: '0123456789abcdef01', app: 'desktop' as const, appVersion: '1.2.3' };
  const ticket = issueWsTicket({ deviceId: added.device.id, legacy: false, client });
  const decision = await checkUpgrade(upgradeRequest(ticket));
  assert.equal(decision.status, 200);
  if (!decision.ok) return;
  assert.deepEqual(decision.identity, { deviceId: added.device.id, legacy: false, client });

  // A legacy ticket without a descriptor keeps the old shape.
  const legacy = await checkUpgrade(upgradeRequest(issueWsTicket({ deviceId: 'legacy', legacy: true })));
  assert.equal(legacy.status, 200);
  if (!legacy.ok) return;
  assert.deepEqual(legacy.identity, { deviceId: 'legacy', legacy: true });
});

test('a ticket for a device that was revoked in the meantime no longer upgrades', async () => {
  const added = await addDevice('revoked ticket device');
  assert.ok(added);
  const live = issueWsTicket({ deviceId: added.device.id, legacy: false });
  const stale = issueWsTicket({ deviceId: added.device.id, legacy: false });
  assert.equal((await checkUpgrade(upgradeRequest(live))).status, 200);

  await removeDevice(added.device.id);

  // The ticket itself is still unspent and unexpired; the grant behind it is gone.
  assert.equal((await checkUpgrade(upgradeRequest(stale))).status, 401);
});

test('the upgrade check ignores unknown query capabilities for forward compatibility', async () => {
  const added = await addDevice('capability query device');
  assert.ok(added);
  const ticket = issueWsTicket({ deviceId: added.device.id, legacy: false });
  const req = {
    ...request({ remote: '127.0.0.1' }),
    url: `/ws?ticket=${encodeURIComponent(ticket)}&capabilities=frame_chunks`,
  } as unknown as Request;
  try {
    assert.equal((await checkUpgrade(req)).status, 200);
  } finally {
    await removeDevice(added.device.id);
  }
});

test('X-Forwarded-For is only believed from loopback', async () => {
  const proxied = {
    ...request({}),
    headers: { host: '127.0.0.1:8787', 'x-forwarded-for': '203.0.113.7' },
  } as unknown as Request;
  assert.equal(clientAddress(proxied), '203.0.113.7');
  assert.equal(isLocalRequest(proxied), false);

  // A LAN client cannot talk its way into "local" by sending the header.
  const spoofed = {
    ...request({ remote: '192.168.3.20' }),
    headers: { host: '127.0.0.1:8787', 'x-forwarded-for': '127.0.0.1' },
  } as unknown as Request;
  assert.equal(clientAddress(spoofed), '192.168.3.20');
  assert.equal(isLocalRequest(spoofed), false);
});

test('a client cannot smuggle a local address through X-Forwarded-For', async () => {
  // Proxies append; the client's own value stays in front. Only the last entry
  // is the address the proxy actually saw.
  const spoofed = {
    ...request({}),
    headers: {
      host: '127.0.0.1:8787',
      // The client sent the first entry; the proxy appended the second.
      'x-forwarded-for': '127.0.0.1, 203.0.113.7',
    },
  } as unknown as Request;
  assert.equal(clientAddress(spoofed), '203.0.113.7');
  assert.equal(isLocalRequest(spoofed), false);
});

test('two same-host proxies do not turn a remote client into a local one', async () => {
  // tailscale serve → nginx → hermit: the inner proxy appended its own loopback
  // address, so the rightmost entry is this machine, not the client.
  const chained = {
    ...request({}),
    headers: { host: '127.0.0.1:8787', 'x-forwarded-for': '203.0.113.7, 127.0.0.1' },
  } as unknown as Request;
  assert.equal(clientAddress(chained), '203.0.113.7');
  assert.equal(isLocalRequest(chained), false);

  // A spoofed loopback entry stays to the left of what the proxy appended.
  const appended = {
    ...request({}),
    headers: {
      host: '127.0.0.1:8787',
      'x-forwarded-for': '203.0.113.7, 127.0.0.1, 198.51.100.9',
    },
  } as unknown as Request;
  assert.equal(clientAddress(appended), '198.51.100.9');

  // Every hop local means the request really came from this machine.
  const local = {
    ...request({}),
    headers: { host: '127.0.0.1:8787', 'x-forwarded-for': '127.0.0.1, ::1' },
  } as unknown as Request;
  assert.equal(isLocalRequest(local), true);
});

test('this machine is local whichever of its addresses the browser used', async () => {
  const address = Object.values(networkInterfaces())
    .flat()
    .find((net) => net && !net.internal && net.family === 'IPv4')?.address;
  if (!address) return; // CI boxes with no non-loopback IPv4
  // The settings page links to the LAN/tailnet address; opening it on this
  // machine must not turn the owner into a remote client.
  assert.equal(isLocalRequest(request({ remote: address })), true);
  // A neighbour on some other network is still remote.
  assert.equal(isLocalRequest(request({ remote: '192.0.2.10' })), false);
});

test('public mode only trusts a loopback Host for "this machine"', async () => {
  publicEntry();
  // The desktop app and the recommended settings URL still look local.
  assert.equal(isLocalRequest(request({ host: '127.0.0.1:8787' })), true);
  assert.equal(isLocalRequest(request({ host: 'localhost:8787' })), true);
  // Funnel 443 answers on the tailnet name, which is now a public entry.
  assert.equal(isLocalRequest(request({ host: TAILNET_HOST })), false);
  // A public client cannot claim to be local by spoofing X-Forwarded-For.
  const spoofed = {
    ...request({ host: TAILNET_HOST }),
    headers: { host: TAILNET_HOST, 'x-forwarded-for': '127.0.0.1' },
  } as unknown as Request;
  assert.equal(isLocalRequest(spoofed), false);

  // Nor by putting a loopback Host on a connection that is not from here.
  assert.equal(isLocalRequest(request({ remote: '100.64.0.9', host: '127.0.0.1:8787' })), false);
  assert.equal(isLocalRequest(request({ remote: '192.168.3.20', host: 'localhost:8787' })), false);
});

test('a tunnel on loopback is admitted by the public Host, not by XFF', async () => {
  publicEntry();
  // The probe would have added the public origin to the Host allow-list.
  setDynamicOrigins([`https://${TAILNET_HOST}`]);
  const throughFunnel = {
    socket: { remoteAddress: '127.0.0.1' },
    headers: { host: TAILNET_HOST, 'x-forwarded-for': '203.0.113.7' },
    query: {},
    url: '/api/health',
  } as unknown as Request;
  assert.equal(sourceAllowedForRequest(throughFunnel), true);
  // The pairing route is the one that must work without a key.
  assert.equal(checkPairAccess(throughFunnel).ok, true);
  // The owner key is still not a credential on a public entry.
  const owner = {
    ...throughFunnel,
    headers: { ...throughFunnel.headers, authorization: 'Bearer auth-test-token' },
  } as unknown as Request;
  assert.equal((await checkHttpAccess(owner)).status, 401);

  // A LAN client speaking to the LAN port with a borrowed public Host is not
  // the tunnel: the peer is not loopback.
  const direct = {
    socket: { remoteAddress: '192.168.3.20' },
    headers: { host: TAILNET_HOST },
    query: {},
    url: '/api/health',
  } as unknown as Request;
  assert.equal(sourceAllowedForRequest(direct), false);
});

test('the Vite proxy keeps a remote client remote in public mode', async () => {
  publicEntry();
  // Vite forwards the browser's LAN Host and appends X-Forwarded-For; the
  // loopback peer alone must not turn that into a public entry.
  const viaVite = {
    socket: { remoteAddress: '127.0.0.1' },
    headers: { host: '192.168.3.20:5173', 'x-forwarded-for': '192.168.3.20' },
    query: {},
    url: '/api/health',
  } as unknown as Request;
  assert.equal(sourceAllowedForRequest(viaVite), false);
  assert.equal(isLocalRequest(viaVite), false);
});

test('loopback without a public Host keeps the source allow-list', async () => {
  publicEntry();
  const local = {
    socket: { remoteAddress: '127.0.0.1' },
    headers: { host: '127.0.0.1:8787' },
    query: {},
    url: '/api/health',
  } as unknown as Request;
  assert.equal(sourceAllowedForRequest(local), true);
  // A tailnet peer does not need the public-host rule at all.
  assert.equal(sourceAllowedForRequest(request({ remote: '100.64.0.10' })), true);
  assert.equal(sourceAllowedForRequest(request({ remote: '203.0.113.7' })), false);
});

test('only the owner key on this machine is the owner', async () => {
  const owner = `Bearer ${process.env.HERMIT_TOKEN}`;
  assert.equal(isOwnerRequest(request({ authorization: owner })), true);
  // No key: local is not a credential.
  assert.equal(isOwnerRequest(request({})), false);
  // The owner key from another machine is remote, whatever it can do there.
  assert.equal(isOwnerRequest(request({ remote: '100.64.0.9', authorization: owner })), false);
  // A paired key is not the owner even when it reaches us over loopback.
  const added = await addDevice('auth test device');
  assert.ok(added);
  assert.equal(isOwnerRequest(request({ authorization: `Bearer ${added.token}` })), false);
});

test('stopping the service accepts only the local owner token as a Bearer header', async () => {
  const token = process.env.HERMIT_TOKEN;
  assert.ok(token);
  assert.equal(isLocalOwnerHeaderRequest(request({ authorization: `Bearer ${token}` })), true);
  assert.equal(isLocalOwnerHeaderRequest(request({})), false);
  assert.equal(isLocalOwnerHeaderRequest(request({ authorization: 'Bearer wrong' })), false);
  assert.equal(isLocalOwnerHeaderRequest(request({ authorization: `Basic ${token}` })), false);
  // A query token passes isOwnerRequest / the HTTP gate but must not stop.
  const query = { ...request({}), url: `/api/server/stop?token=${token}` } as Request;
  assert.equal(isOwnerRequest(query), true);
  assert.equal(isLocalOwnerHeaderRequest(query), false);
  assert.equal(isLocalOwnerHeaderRequest(request({ remote: '100.64.0.9', authorization: `Bearer ${token}` })), false);
  const added = await addDevice('stop auth device');
  assert.ok(added);
  assert.equal(isLocalOwnerHeaderRequest(request({ authorization: `Bearer ${added.token}` })), false);
});

test('a paired key may revoke only itself', async () => {
  const first = await addDevice('auth self-revoke');
  const second = await addDevice('auth other device');
  assert.ok(first);
  assert.ok(second);
  const asFirst = request({ authorization: `Bearer ${first.token}` });
  assert.equal(await isSelfDeviceRequest(asFirst, first.device.id), true);
  assert.equal(await isSelfDeviceRequest(asFirst, second.device.id), false);
  // The owner key is not a paired device; its authority is isOwnerRequest.
  assert.equal(
    await isSelfDeviceRequest(request({ authorization: `Bearer ${process.env.HERMIT_TOKEN}` }), first.device.id),
    false,
  );
  assert.equal(await isSelfDeviceRequest(request({}), first.device.id), false);

  // What the route actually calls: the owner may remove any row, a paired key
  // only its own. Pinning the combination keeps `DELETE /devices/:id` from
  // drifting back to owner-only without a failing test.
  const owner = request({ authorization: `Bearer ${process.env.HERMIT_TOKEN}` });
  assert.equal(await mayRevokeDevice(owner, first.device.id), true);
  assert.equal(await mayRevokeDevice(owner, second.device.id), true);
  assert.equal(await mayRevokeDevice(asFirst, first.device.id), true);
  assert.equal(await mayRevokeDevice(asFirst, second.device.id), false);
  assert.equal(await mayRevokeDevice(request({}), first.device.id), false);
  // The phone reaches the server over the tailnet, not loopback; the source
  // address must not matter to a paired key removing itself.
  assert.equal(
    await mayRevokeDevice(request({ remote: '100.64.0.9', authorization: `Bearer ${first.token}` }), first.device.id),
    true,
  );
});

test('pairing needs an allowed Host and never a public Origin', async () => {
  // The owner's machine, no Origin (a native client or same-origin form).
  assert.equal(checkPairAccess(request({})).ok, true);
  // DNS rebinding: the attacker's page sends its own Host.
  assert.equal(checkPairAccess(request({ host: 'evil.example:8787' })).ok, false);
  // A public Origin is refused even from this machine.
  assert.equal(checkPairAccess(request({ origin: 'https://evil.example' })).ok, false);
  // A blocked source never reaches the route.
  assert.equal(checkPairAccess(request({ remote: '203.0.113.7' })).ok, false);
});

test('a token supplied by the environment cannot be rotated', async () => {
  // auth.test.ts sets HERMIT_TOKEN, which is exactly the managed case.
  assert.throws(() => rotateToken(), /HERMIT_TOKEN/);
});

test('current local addresses are allowed without a restart', async () => {
  const address = Object.values(networkInterfaces())
    .flat()
    .find((net) => net && !net.internal && net.family === 'IPv4')?.address;
  if (!address) return; // CI boxes with no non-loopback IPv4
  // The allowed port set follows the running config (a dev instance is 8788),
  // so the test must ask for the port the server actually serves.
  assert.equal(originAllowed(`http://${address}:${PORT}`, `${address}:${PORT}`), true);
});

test('a signed plugin icon is readable without a header', async () => {
  const { extensionIconUrl } = await import('../extensions/icons.js');
  const home = fs.mkdtempSync(path.join(stateDir, 'icon-'));
  const file = path.join(home, 'logo.png');
  fs.writeFileSync(file, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const url = extensionIconUrl(file, home);
  assert.ok(url);
  const query = Object.fromEntries(new URL(url, 'http://localhost').searchParams);
  const access = await checkHttpAccess({
    ...request({}),
    method: 'GET',
    path: '/extensions/icon',
    query,
  } as unknown as Request);
  assert.equal(access.ok, true);
});

test('a forged plugin icon query is refused', async () => {
  const access = await checkHttpAccess({
    ...request({}),
    method: 'GET',
    path: '/extensions/icon',
    query: { p: 'L2V0Yy9wYXNzd2Q', s: '3', m: '0', sig: 'A'.repeat(43) },
  } as unknown as Request);
  assert.equal(access.ok, false);
  assert.equal(access.status, 401);
});

test('a signed file preview image is readable without a header', async () => {
  const { fileImageUrl } = await import('./file-image-url.js');
  const home = fs.mkdtempSync(path.join(stateDir, 'image-'));
  const file = path.join(home, 'shot.png');
  fs.writeFileSync(file, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const url = fileImageUrl(file);
  assert.ok(url);
  const query = Object.fromEntries(new URL(url, 'http://localhost').searchParams);
  const access = await checkHttpAccess({
    ...request({}),
    method: 'GET',
    path: '/files/image',
    query,
  } as unknown as Request);
  assert.equal(access.ok, true);

  fs.writeFileSync(file, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]));
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(file, future, future);
  const changed = await checkHttpAccess({
    ...request({}),
    method: 'GET',
    path: '/files/image',
    query,
  } as unknown as Request);
  assert.equal(changed.ok, false);
  assert.equal(changed.status, 401);

  fs.rmSync(file);
  const deleted = await checkHttpAccess({
    ...request({}),
    method: 'GET',
    path: '/files/image',
    query,
  } as unknown as Request);
  assert.equal(deleted.ok, false);
  assert.equal(deleted.status, 401);
});

test('a forged file preview image query is refused', async () => {
  const access = await checkHttpAccess({
    ...request({}),
    method: 'GET',
    path: '/files/image',
    query: { p: 'L2V0Yy9wYXNzd2Q', s: '3', m: '0', sig: 'A'.repeat(43) },
  } as unknown as Request);
  assert.equal(access.ok, false);
  assert.equal(access.status, 401);
});

test('a transiently unreadable device store answers 503 for paired keys and fails closed on upgrade', async () => {
  const added = await addDevice('unreadable store device');
  assert.ok(added);
  const file = path.join(stateDir, 'devices.json');
  fs.chmodSync(file, 0o000);
  const later = new Date(Date.now() + 5_000);
  try {
    fs.utimesSync(file, later, later);
    assert.equal(
      (await checkHttpAccess(request({ remote: '100.64.0.10', authorization: `Bearer ${added.token}` }))).status,
      503,
    );
    // An unknown paired key gets the same 503, not 401: the web client deletes
    // its key on 401 and would lose a valid pairing to a transient read error.
    assert.equal(
      (await checkHttpAccess(request({ remote: '100.64.0.10', authorization: 'Bearer unknown-token' }))).status,
      503,
    );
    // The owner key does not need the device table and still works.
    assert.equal((await checkHttpAccess(request({ authorization: 'Bearer auth-test-token' }))).status, 200);
    // The WebSocket handshake refuses both header and ticket paths.
    assert.equal(
      (await checkUpgrade(request({ remote: '100.64.0.10', authorization: `Bearer ${added.token}` }))).status,
      503,
    );
    const ticket = issueWsTicket({ deviceId: added.device.id, legacy: false });
    assert.equal((await checkUpgrade(upgradeRequest(ticket, '100.64.0.10'))).status, 401);
  } finally {
    fs.chmodSync(file, 0o600);
  }
  // Once readable again the same key is accepted without a restart.
  assert.equal(
    (await checkHttpAccess(request({ remote: '100.64.0.10', authorization: `Bearer ${added.token}` }))).status,
    200,
  );
  await removeDevice(added.device.id);
});

test('an external rewrite of the device file is noticed without a restart', async () => {
  const added = await addDevice('external rewrite device');
  assert.ok(added);
  const token = added.token;
  assert.equal((await checkHttpAccess(request({ authorization: `Bearer ${token}` }))).status, 200);

  // Another process revokes the key by rewriting the file.
  const file = path.join(stateDir, 'devices.json');
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { devices: Array<{ id: string }> };
  parsed.devices = parsed.devices.filter((device) => device.id !== added.device.id);
  fs.writeFileSync(file, JSON.stringify(parsed));
  const later = new Date(Date.now() + 5_000);
  fs.utimesSync(file, later, later);

  assert.equal((await checkHttpAccess(request({ authorization: `Bearer ${token}` }))).status, 401);
  const ticket = issueWsTicket({ deviceId: added.device.id, legacy: false });
  assert.equal((await checkUpgrade(upgradeRequest(ticket))).status, 401);
});
