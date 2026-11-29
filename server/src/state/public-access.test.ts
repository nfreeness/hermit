import assert from 'node:assert/strict';
import test from 'node:test';

const {
  applyPublicState,
  getPublicOrigins,
  hostnameOf,
  isLoopbackHost,
  isPublicHost,
  markProbeFailed,
  parsePublicOrigins,
  probeOk,
  publicMode,
  resetPublicStateForTests,
} = await import('./public-access.js');

test.afterEach(() => resetPublicStateForTests());

const EMPTY = { funnelOrigins: [], envOrigins: [], probeOk: true, tailnetHttpsHosts: [] };

test('only clean https origins survive parsing', () => {
  assert.deepEqual(
    parsePublicOrigins('https://box.tail0.ts.net, https://Box.Tail0.ts.net/, https://box.tail0.ts.net:8443'),
    ['https://box.tail0.ts.net', 'https://box.tail0.ts.net:8443'],
  );
  // A plain-HTTP public entry would expose the pairing secret in transit.
  assert.deepEqual(parsePublicOrigins('http://box.tail0.ts.net'), []);
  assert.deepEqual(parsePublicOrigins('https://user:pw@box.tail0.ts.net'), []);
  assert.deepEqual(parsePublicOrigins('https://box.tail0.ts.net/pair'), []);
  assert.deepEqual(parsePublicOrigins('https://box.tail0.ts.net?x=1'), []);
  assert.deepEqual(parsePublicOrigins('not a url'), []);
  assert.deepEqual(parsePublicOrigins(undefined), []);
  // A trailing dot is the same DNS name (and Shape of `Self.DNSName`); the
  // stored origin and the public Host set must both drop it.
  assert.deepEqual(parsePublicOrigins('https://box.tail0.ts.net.'), ['https://box.tail0.ts.net']);
});

test('host headers normalize the ways a Host can be spelled', () => {
  assert.equal(hostnameOf('Box.Tail0.ts.net:443'), 'box.tail0.ts.net');
  assert.equal(hostnameOf('box.tail0.ts.net.'), 'box.tail0.ts.net');
  assert.equal(hostnameOf('[::1]:8787'), '::1');
  assert.equal(hostnameOf('[::ffff:127.0.0.1]:8787'), '::ffff:7f00:1');
  assert.equal(hostnameOf(''), null);
  assert.equal(hostnameOf(undefined), null);
});

test('only real loopback counts as a local host', () => {
  assert.equal(isLoopbackHost('localhost'), true);
  assert.equal(isLoopbackHost('localhost:8787'), true);
  assert.equal(isLoopbackHost('localhost.'), true);
  assert.equal(isLoopbackHost('127.0.0.1:8787'), true);
  assert.equal(isLoopbackHost('127.0.0.53'), true);
  assert.equal(isLoopbackHost('::1'), true);
  assert.equal(isLoopbackHost('[::1]:8787'), true);
  assert.equal(isLoopbackHost('::ffff:127.0.0.1'), true);
  // This machine's other addresses are still not loopback.
  assert.equal(isLoopbackHost('192.168.3.20:8787'), false);
  assert.equal(isLoopbackHost('100.64.0.10:8787'), false);
  assert.equal(isLoopbackHost('box.tail0.ts.net'), false);
  assert.equal(isLoopbackHost(undefined), false);
});

test('a successful probe with no Funnel leaves the gate open', () => {
  applyPublicState(EMPTY);
  assert.equal(publicMode(), false);
  assert.equal(probeOk(), true);
  assert.deepEqual(getPublicOrigins(), []);
  assert.equal(isPublicHost('box.tail0.ts.net'), false);
});

test('Funnel entries enable public mode and name public hosts', () => {
  applyPublicState({
    ...EMPTY,
    funnelOrigins: ['https://box.tail0.ts.net', 'https://box.tail0.ts.net:8443'],
    tailnetHttpsHosts: ['box.tail0.ts.net'],
  });
  assert.equal(publicMode(), true);
  assert.deepEqual(getPublicOrigins(), ['https://box.tail0.ts.net', 'https://box.tail0.ts.net:8443']);
  assert.equal(isPublicHost('box.tail0.ts.net:443'), true);
  assert.equal(isPublicHost('box.tail0.ts.net.'), true);
  assert.equal(isPublicHost('localhost'), false);
});

test('HERMIT_PUBLIC_ORIGINS enables public mode without Funnel', () => {
  applyPublicState({
    ...EMPTY,
    envOrigins: ['https://hermit.example.com'],
    tailnetHttpsHosts: ['box.tail0.ts.net'],
  });
  assert.equal(publicMode(), true);
  assert.deepEqual(getPublicOrigins(), ['https://hermit.example.com']);
  assert.equal(isPublicHost('hermit.example.com'), true);
  // Only the public origin is named when the probe succeeded: the tailnet name
  // is not a public entry on its own.
  assert.equal(isPublicHost('box.tail0.ts.net'), false);
});

test('a failed probe keeps the gate closed and remembers what was public', () => {
  applyPublicState({
    ...EMPTY,
    funnelOrigins: ['https://box.tail0.ts.net'],
    tailnetHttpsHosts: ['box.tail0.ts.net'],
  });
  assert.equal(publicMode(), true);

  applyPublicState({
    funnelOrigins: [],
    envOrigins: [],
    probeOk: false,
    tailnetHttpsHosts: ['box.tail0.ts.net'],
  });
  // No proof that Funnel is gone: fail closed, and the last known entry stays
  // in the origin list so the settings page can still show it.
  assert.equal(publicMode(), true);
  assert.equal(probeOk(), false);
  assert.deepEqual(getPublicOrigins(), ['https://box.tail0.ts.net']);
  assert.equal(isPublicHost('box.tail0.ts.net'), true);
});

test('a failed first probe still treats a tailnet HTTPS host as public', () => {
  resetPublicStateForTests();
  assert.equal(publicMode(), true);
  applyPublicState({
    funnelOrigins: [],
    envOrigins: [],
    probeOk: false,
    tailnetHttpsHosts: ['box.tail0.ts.net'],
  });
  assert.equal(publicMode(), true);
  assert.deepEqual(getPublicOrigins(), []);
  // The serve CLI may be missing while Funnel is still on: the MagicDNS name
  // is the one host that can be the public entry.
  assert.equal(isPublicHost('box.tail0.ts.net'), true);
});

test('markProbeFailed closes the gate without dropping what it knows', () => {
  applyPublicState({
    ...EMPTY,
    funnelOrigins: ['https://box.tail0.ts.net'],
    tailnetHttpsHosts: ['box.tail0.ts.net'],
  });
  // A refresh that timed out never reached `applyPublicState`: the last known
  // public entry must survive while the gate closes.
  markProbeFailed();
  assert.equal(publicMode(), true);
  assert.equal(probeOk(), false);
  assert.deepEqual(getPublicOrigins(), ['https://box.tail0.ts.net']);
  assert.equal(isPublicHost('box.tail0.ts.net'), true);

  // The next successful answer without Funnel opens the gate again.
  applyPublicState(EMPTY);
  assert.equal(publicMode(), false);
  assert.equal(isPublicHost('box.tail0.ts.net'), false);
});
