import assert from 'node:assert/strict';
import test from 'node:test';
import {
  describeReachability,
  funnelCommand,
  isReachable,
  onlineCount,
  originOf,
  serveCommand,
  sortDevices,
} from '../../web/src/components/remote/connection-state.ts';
import type { DeviceInfo, RemoteStatus } from '../../web/src/api.ts';
import type { Reachability } from '../../web/src/components/remote/connection-state.ts';

function build(
  overrides: {
    tailscale?: Partial<RemoteStatus['tailscale']>;
    https?: Partial<RemoteStatus['https']>;
    http?: Partial<RemoteStatus['http']>;
    funnel?: Partial<RemoteStatus['funnel']>;
    loopbackOnly?: boolean;
  } = {},
): RemoteStatus {
  const funnel = { enabled: false, probeOk: true, ...overrides.funnel };
  return {
    owner: 'owner',
    port: 8787,
    loopbackOnly: overrides.loopbackOnly ?? false,
    tailscale: {
      installed: true,
      online: true,
      dnsName: 'box.tailnet-example.ts.net',
      ip4: '100.64.0.10',
      ...overrides.tailscale,
    },
    https: { available: false, ...overrides.https },
    http: { available: false, ...overrides.http },
    funnel,
    pairing: { secretRequired: funnel.enabled },
  };
}

/** Assert the status is blocked and hand back the narrowed variant. */
function blocked(status: RemoteStatus): Extract<Reachability, { kind: 'blocked' }> {
  const reach = describeReachability(status, null);
  assert.equal(reach.kind, 'blocked');
  if (reach.kind !== 'blocked') throw new Error('expected a blocked reachability');
  return reach;
}

test('no answer is loading; a failure without an answer is an error', () => {
  assert.deepEqual(describeReachability(null, null), { kind: 'loading' });
  assert.deepEqual(describeReachability(null, 'probe failed'), {
    kind: 'error',
    message: 'probe failed',
  });
});

test('a failed retry keeps the last proven state', () => {
  const reach = describeReachability(
    build({ https: { available: true, origin: 'https://box.tailnet-example.ts.net' } }),
    'probe failed',
  );
  assert.deepEqual(reach, { kind: 'secure', origin: 'https://box.tailnet-example.ts.net' });
});

test('a proven HTTPS origin is the secure state', () => {
  const reach = describeReachability(
    build({ https: { available: true, origin: 'https://box.tailnet-example.ts.net' } }),
    null,
  );
  assert.deepEqual(reach, { kind: 'secure', origin: 'https://box.tailnet-example.ts.net' });
  assert.equal(originOf(reach), 'https://box.tailnet-example.ts.net');
});

test('a direct HTTP origin is reachable but insecure', () => {
  const reach = describeReachability(build({ http: { available: true, origin: 'http://100.64.0.10:8787' } }), null);
  assert.deepEqual(reach, { kind: 'insecure', origin: 'http://100.64.0.10:8787' });
  assert.equal(originOf(reach), 'http://100.64.0.10:8787');
});

test('an HTTP origin still carries the stale serve host', () => {
  const reach = describeReachability(
    build({
      https: { staleHost: 'old.tailnet-example.ts.net' },
      http: { available: true, origin: 'http://100.64.0.10:8787' },
    }),
    null,
  );
  assert.deepEqual(reach, {
    kind: 'insecure',
    origin: 'http://100.64.0.10:8787',
    staleHost: 'old.tailnet-example.ts.net',
  });
});

test('HTTPS wins over an HTTP origin when both exist', () => {
  const reach = describeReachability(
    build({
      https: { available: true, origin: 'https://box.tailnet-example.ts.net' },
      http: { available: true, origin: 'http://100.64.0.10:8787' },
    }),
    null,
  );
  assert.equal(reach.kind, 'secure');
});

test('a public entry is its own state, and it is reachable', () => {
  const reach = describeReachability(
    build({
      funnel: { enabled: true, origin: 'https://box.tailnet-example.ts.net:8443' },
      http: { available: true, origin: 'http://100.64.0.10:8787' },
    }),
    null,
  );
  assert.deepEqual(reach, {
    kind: 'public',
    origin: 'https://box.tailnet-example.ts.net:8443',
    probeOk: true,
  });
  assert.equal(originOf(reach), 'https://box.tailnet-example.ts.net:8443');
});

test('a failed probe keeps the public address but does not claim it is live', () => {
  const reach = describeReachability(
    build({
      funnel: {
        enabled: true,
        origin: 'https://box.tailnet-example.ts.net:8443',
        probeOk: false,
      },
      http: { available: true, origin: 'http://100.64.0.10:8787' },
    }),
    'probe failed',
  );
  assert.deepEqual(reach, {
    kind: 'public',
    origin: 'https://box.tailnet-example.ts.net:8443',
    probeOk: false,
  });
  // Pairing stays possible while the entry is unconfirmed; only the copy
  // changes from "configured" to "cannot confirm".
  assert.equal(isReachable(reach), true);
});

test('a proven tailnet HTTPS origin still outranks the public entry', () => {
  const reach = describeReachability(
    build({
      https: { available: true, origin: 'https://box.tailnet-example.ts.net' },
      funnel: { enabled: true, origin: 'https://box.tailnet-example.ts.net:8443' },
    }),
    null,
  );
  assert.equal(reach.kind, 'secure');
});

test('a public entry that could not be probed blocks with the serve command', () => {
  const reach = describeReachability(build({ funnel: { enabled: true, probeOk: false } }), null);
  assert.equal(reach.kind, 'blocked');
  if (reach.kind !== 'blocked') return;
  assert.equal(reach.reason, 'funnel-unprobed');
  assert.equal(reach.fix, 'serve');
  assert.equal(funnelCommand(8787), 'tailscale funnel --bg --https=443 http://127.0.0.1:8787');
});

test('each blocked reason names its own single fix', () => {
  assert.deepEqual(describeReachability(build({ tailscale: { installed: false } }), null), {
    kind: 'blocked',
    reason: 'no-tailscale',
    title: '其他设备暂时无法访问',
    detail: '未安装 Tailscale',
    fix: 'install',
  });
  assert.equal(blocked(build({ tailscale: { online: false } })).fix, 'open');
  assert.equal(blocked(build({ https: { staleHost: 'old.tailnet-example.ts.net' } })).reason, 'stale-serve');
  assert.equal(blocked(build({ loopbackOnly: true })).reason, 'loopback');
  assert.equal(blocked(build({ http: { reason: 'bound' } })).reason, 'bound');
  assert.equal(blocked(build({ http: { reason: 'not-allowed' } })).reason, 'not-allowed');
});

test('a blocked but otherwise healthy tailnet still offers the serve command', () => {
  const reach = describeReachability(build({ loopbackOnly: true }), null);
  assert.equal(reach.kind, 'blocked');
  if (reach.kind !== 'blocked') return;
  assert.equal(reach.fix, 'serve');
  assert.equal(serveCommand(8787), 'tailscale serve --bg --https=443 http://127.0.0.1:8787');
});

function device(overrides: Partial<DeviceInfo> & Pick<DeviceInfo, 'id' | 'label'>): DeviceInfo {
  return {
    createdAt: '2026-11-01T00:00:00.000Z',
    lastSeenAt: null,
    online: false,
    visible: false,
    address: null,
    local: false,
    platform: null,
    browser: null,
    host: null,
    os: null,
    connections: 0,
    ...overrides,
  };
}

test('devices sort online first, then most recently seen, local last', () => {
  const rows = sortDevices([
    device({ id: 'old', label: 'Old', lastSeenAt: '2026-11-01T00:00:00.000Z' }),
    device({ id: 'local', label: 'Local', local: true, online: true }),
    device({ id: 'background', label: 'Background', online: true }),
    device({ id: 'front', label: 'Front', online: true, visible: true }),
    device({ id: 'new', label: 'New', lastSeenAt: '2026-11-08T00:00:00.000Z' }),
  ]);
  assert.deepEqual(
    rows.map((row) => row.id),
    ['front', 'background', 'new', 'old', 'local'],
  );
  assert.equal(onlineCount(rows), 3);
});
