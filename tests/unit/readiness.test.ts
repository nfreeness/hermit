import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';

/**
 * The e2e suite must not start taking `sessions[0]` while the read model is
 * still building, and the readiness endpoint is authenticated. This exercises
 * the same globalSetup path against a local server: an unauthenticated probe
 * would be rejected, and the wait continues until both passes are done.
 */
test('global setup waits for authenticated read-model readiness', async () => {
  const authorizations: (string | undefined)[] = [];
  let calls = 0;
  const server = http.createServer((request, response) => {
    authorizations.push(request.headers.authorization);
    if (request.headers.authorization !== 'Bearer unit-token') {
      response.writeHead(401).end();
      return;
    }
    calls += 1;
    const status = {
      ready: calls >= 2,
      building: calls < 2,
      textBuilding: false,
      indexed: 0,
      total: 0,
      textIndexed: 0,
      textTotal: 0,
      pending: 0,
      degraded: false,
      builtAt: null,
    };
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(status));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = `http://127.0.0.1:${address.port}`;

  process.env.HERMIT_URL = url;
  process.env.HERMIT_E2E_TOKEN = 'unit-token';

  try {
    const { waitForSandboxIndex } = await import('../../tests/e2e/global-setup.ts');
    await waitForSandboxIndex(url, 5_000);
    assert.ok(calls >= 2, 'readiness was not polled until ready');
    assert.ok(
      authorizations.every((value) => value === 'Bearer unit-token'),
      'readiness probe must always authenticate',
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
