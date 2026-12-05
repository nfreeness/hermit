import assert from 'node:assert/strict';
import test from 'node:test';
import { isNoFunnelFailure, parseServeHosts, parseServeInfo, parseTailscaleStatus } from './probe.js';

// The shape `tailscale status --json` actually prints on macOS.
const RUNNING = {
  Version: '1.78.1',
  BackendState: 'Running',
  Self: {
    ID: 'nExampleNode',
    DNSName: 'box-1.tailnet-example.ts.net.',
    TailscaleIPs: ['100.64.0.10', 'fd7a:115c:a1e0::1'],
    Online: true,
  },
};

test('parses a running node into lowercase HTTPS and bracketed IPv6 origins', () => {
  const status = parseTailscaleStatus(RUNNING, 8787);
  assert.equal(status.installed, true);
  assert.equal(status.online, true);
  assert.equal(status.ip4, '100.64.0.10');
  assert.equal(status.ip6, 'fd7a:115c:a1e0::1');
  assert.equal(status.dnsName, 'box-1.tailnet-example.ts.net');
  assert.deepEqual(status.origins, [
    'https://box-1.tailnet-example.ts.net',
    'http://100.64.0.10:8787',
    'http://[fd7a:115c:a1e0::1]:8787',
  ]);
});

test('DNS names are case-insensitive and the trailing dot is dropped', () => {
  const status = parseTailscaleStatus(
    {
      BackendState: 'Running',
      Self: { DNSName: 'BOX-1.TAILNET-EXAMPLE.TS.NET.', TailscaleIPs: [] },
    },
    8787,
  );
  assert.equal(status.dnsName, 'box-1.tailnet-example.ts.net');
  assert.deepEqual(status.origins, ['https://box-1.tailnet-example.ts.net']);
});

test('an offline node keeps its addresses but is reported offline', () => {
  const status = parseTailscaleStatus(
    { ...RUNNING, BackendState: 'Stopped', Self: { ...RUNNING.Self, Online: false } },
    8787,
  );
  assert.equal(status.online, false);
  assert.equal(status.ip4, '100.64.0.10');
  // The addresses are history; nothing is reachable while the backend is down.
  assert.deepEqual(status.origins, []);
});

test('no tailnet addresses produces no origins', () => {
  const status = parseTailscaleStatus({ BackendState: 'NoState', Self: {} }, 8787);
  assert.equal(status.installed, true);
  assert.equal(status.online, false);
  assert.equal(status.ip4, undefined);
  assert.equal(status.ip6, undefined);
  assert.equal(status.dnsName, undefined);
  assert.deepEqual(status.origins, []);
});

test('mapped IPv4 addresses are unwrapped, not treated as IPv6', () => {
  const status = parseTailscaleStatus(
    { BackendState: 'Running', Self: { TailscaleIPs: ['::ffff:100.64.0.10'] } },
    8787,
  );
  assert.equal(status.ip4, '100.64.0.10');
  assert.equal(status.ip6, undefined);
  assert.deepEqual(status.origins, ['http://100.64.0.10:8787']);
});

test('peer names are available for labelling paired devices', () => {
  const status = parseTailscaleStatus(
    {
      BackendState: 'Running',
      Self: { TailscaleIPs: ['100.64.0.10'] },
      Peer: {
        'nodekey:abc': {
          HostName: 'phone',
          DNSName: 'phone.tailnet-example.ts.net.',
          OS: 'iOS',
          TailscaleIPs: ['100.101.102.103', 'fd7a:115c:a1e0::1'],
          Online: true,
        },
        // A peer without an address cannot be matched to a source, and one
        // without a host name has nothing to offer the device list.
        'nodekey:def': { HostName: 'laptop', OS: 'macOS', TailscaleIPs: [] },
        // Some devices call themselves "localhost"; that names nothing, and
        // the address is the more useful label.
        'nodekey:ghi': {
          HostName: 'localhost',
          OS: 'iOS',
          TailscaleIPs: ['100.116.50.66'],
          Online: true,
        },
      },
    },
    8787,
  );
  assert.deepEqual(status.peers, [
    {
      hostName: 'phone',
      os: 'iOS',
      online: true,
      addresses: ['100.101.102.103', 'fd7a:115c:a1e0::1'],
    },
    { os: 'iOS', online: true, addresses: ['100.116.50.66'] },
  ]);
});

test('the requested port is used in HTTP origins', () => {
  const status = parseTailscaleStatus(RUNNING, 9123);
  assert.deepEqual(status.origins, [
    'https://box-1.tailnet-example.ts.net',
    'http://100.64.0.10:9123',
    'http://[fd7a:115c:a1e0::1]:9123',
  ]);
});

test('serve hosts are the ones proxying to this instance, whatever the host name', () => {
  const config = {
    Web: {
      'box.tailnet-example.ts.net:443': {
        Handlers: { '/': { Proxy: 'http://127.0.0.1:8788' } },
      },
      'box.tailnet-example.ts.net:8443': {
        Handlers: { '/': { Proxy: 'http://127.0.0.1:8787' } },
      },
      'old-name.tailnet-example.ts.net:443': {
        Handlers: { '/': { Proxy: 'http://localhost:8788' } },
      },
      // A text/file handler is not a proxy, so it says nothing about this port.
      'static.tailnet-example.ts.net:443': {
        Handlers: { '/': { Text: 'hello' } },
      },
    },
  };
  assert.deepEqual(parseServeHosts(config, 8788), ['box.tailnet-example.ts.net', 'old-name.tailnet-example.ts.net']);
});

test('malformed or empty serve configs produce no hosts', () => {
  assert.deepEqual(parseServeHosts(null, 8788), []);
  assert.deepEqual(parseServeHosts({}, 8788), []);
  assert.deepEqual(parseServeHosts({ Web: { 'x:443': {} } }, 8788), []);
  assert.deepEqual(parseServeHosts({ Web: { 'x:443': { Handlers: { '/': { Proxy: 'not a url' } } } } }, 8788), []);
});

test('funnel origins are the enabled entries proxying to this port', () => {
  const config = {
    Web: {
      'box.tailnet-example.ts.net:443': {
        Handlers: { '/': { Proxy: 'http://127.0.0.1:8787' } },
      },
      'box.tailnet-example.ts.net:8443': {
        Handlers: { '/': { Proxy: 'http://127.0.0.1:8787' } },
      },
      'box.tailnet-example.ts.net:10000': {
        Handlers: { '/': { Proxy: 'http://127.0.0.1:8787' } },
      },
      // A Funnel entry for another app on this machine is not this instance.
      'other.tailnet-example.ts.net:443': {
        Handlers: { '/': { Proxy: 'http://127.0.0.1:8788' } },
      },
      // Serve can listen on a non-Funnel port; it is not a public entry.
      'box.tailnet-example.ts.net:9000': {
        Handlers: { '/': { Proxy: 'http://127.0.0.1:8787' } },
      },
    },
    AllowFunnel: {
      'box.tailnet-example.ts.net:443': true,
      'box.tailnet-example.ts.net:8443': true,
      'box.tailnet-example.ts.net:10000': true,
      'box.tailnet-example.ts.net:9000': true,
      'other.tailnet-example.ts.net:443': true,
      // Explicitly disabled: the rule exists but is not public.
      'box.tailnet-example.ts.net:7443': false,
    },
  };
  const info = parseServeInfo(config, 8787);
  assert.equal(info.ok, true);
  // Hosts are independent of Funnel: this is what detects a renamed node.
  assert.deepEqual(info.hosts, ['box.tailnet-example.ts.net']);
  assert.deepEqual(info.funnelOrigins, [
    'https://box.tailnet-example.ts.net',
    'https://box.tailnet-example.ts.net:8443',
    'https://box.tailnet-example.ts.net:10000',
  ]);
});

test('an IPv6 Funnel entry keeps its brackets in the origin', () => {
  const config = {
    Web: {
      '[fd7a:115c:a1e0::1]:443': {
        Handlers: { '/': { Proxy: 'http://127.0.0.1:8787' } },
      },
    },
    AllowFunnel: {
      '[fd7a:115c:a1e0::1]:443': true,
    },
  };
  const info = parseServeInfo(config, 8787);
  // `hosts` is what compares against the CLI's DNS names, so it stays bare.
  assert.deepEqual(info.hosts, ['fd7a:115c:a1e0::1']);
  // The public origin is a URL and must be loadable by a browser.
  assert.deepEqual(info.funnelOrigins, ['https://[fd7a:115c:a1e0::1]']);
});

test('a Funnel entry without a matching Web handler is not public', () => {
  const info = parseServeInfo(
    {
      Web: {
        'box.tailnet-example.ts.net:443': {
          Handlers: { '/': { Proxy: 'http://127.0.0.1:8788' } },
        },
      },
      AllowFunnel: { 'box.tailnet-example.ts.net:443': true },
    },
    8787,
  );
  assert.deepEqual(info.hosts, []);
  assert.deepEqual(info.funnelOrigins, []);
});

test('serve config without AllowFunnel has no public entry', () => {
  // What Tailscale 1.104.5 prints while Funnel is off: exit 0, Web present,
  // AllowFunnel absent. This is the answer that closes the public gate.
  const info = parseServeInfo(
    {
      TCP: { '443': { TCPForward: '127.0.0.1:8787' } },
      Web: {
        'box.tailnet-example.ts.net:443': {
          Handlers: { '/': { Proxy: 'http://127.0.0.1:8787' } },
        },
      },
    },
    8787,
  );
  assert.equal(info.ok, true);
  assert.deepEqual(info.hosts, ['box.tailnet-example.ts.net']);
  assert.deepEqual(info.funnelOrigins, []);
});

test('no serve config is a successful answer even on a live tailnet', () => {
  const error = new Error('no serve config');
  assert.equal(isNoFunnelFailure(error, true), true);
  assert.equal(isNoFunnelFailure(error, false), true);
});

test('an unreachable daemon closes the gate only once the tailnet is gone', () => {
  // What the CLI prints when the daemon is not running at its socket.
  const error = Object.assign(
    new Error(
      'getting serve config: Failed to connect to local Tailscale daemon for /localapi/v0/serve-config; not running? Error: dial unix /var/run/tailscaled.socket: connect: no such file or directory',
    ),
    { stderr: '' },
  );
  // No interface left: no daemon can be serving Funnel, so this is a real
  // "off" answer instead of latching public mode on forever.
  assert.equal(isNoFunnelFailure(error, false), true);
  // A live tailnet may still be served by a daemon the CLI cannot reach
  // (desktop app vs Homebrew socket); stay fail-closed.
  assert.equal(isNoFunnelFailure(error, true), false);
});

test('permission and unrelated failures stay unknown', () => {
  assert.equal(
    isNoFunnelFailure(new Error('dial unix /var/run/tailscaled.socket: connect: permission denied'), false),
    false,
  );
  assert.equal(isNoFunnelFailure(new Error('unexpected token in JSON'), false), false);
});
