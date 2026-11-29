import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { NextFunction, Request, Response } from 'express';

// auth.ts resolves the token and the source list at import time.
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-static-guard-test-'));
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_TOKEN = 'static-guard-token';

const { staticSourceGuard } = await import('./static-guard.js');
const { applyPublicState, resetPublicStateForTests } = await import('../state/public-access.js');

test.after(() => {
  resetPublicStateForTests();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

function run(remote: string, host = '127.0.0.1:8787'): { status?: number; nexted: boolean } {
  const result: { status?: number; nexted: boolean } = { nexted: false };
  const req = {
    socket: { remoteAddress: remote },
    headers: { host },
  } as unknown as Request;
  const res = {
    status(code: number) {
      result.status = code;
      return res;
    },
    type() {
      return res;
    },
    send() {
      return res;
    },
  } as unknown as Response;
  const next: NextFunction = () => {
    result.nexted = true;
  };
  staticSourceGuard(req, res, next);
  return result;
}

test('a refused source gets no app shell either', () => {
  const refused = run('192.168.3.20');
  assert.equal(refused.status, 403);
  assert.equal(refused.nexted, false);
});

test('an allowed source reaches the static handler', () => {
  const loopback = run('127.0.0.1');
  assert.equal(loopback.status, undefined);
  assert.equal(loopback.nexted, true);

  const tailnet = run('100.64.0.10');
  assert.equal(tailnet.status, undefined);
  assert.equal(tailnet.nexted, true);
});

test('a public entry on loopback gets the shell; a direct stranger does not', () => {
  const host = 'box.tail0.ts.net';
  applyPublicState({
    funnelOrigins: [`https://${host}`],
    envOrigins: [],
    probeOk: true,
    tailnetHttpsHosts: [host],
  });
  // Funnel answers over loopback with the public Host: that is the app shell.
  const viaFunnel = run('127.0.0.1', host);
  assert.equal(viaFunnel.status, undefined);
  assert.equal(viaFunnel.nexted, true);

  // The same Host from a LAN peer is not the tunnel.
  const direct = run('192.168.3.20', host);
  assert.equal(direct.status, 403);
  assert.equal(direct.nexted, false);
});
