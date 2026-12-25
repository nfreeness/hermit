import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { Request } from 'express';

/**
 * Rotation has to write the token file, so this file gets its own state dir
 * and no HERMIT_TOKEN — an env-managed token refuses rotation by design, which
 * is what auth.test.ts covers.
 */
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-rotate-test-'));
process.env.HERMIT_STATE_DIR = stateDir;
delete process.env.HERMIT_TOKEN;

const { authenticate, checkHttpAccess, isRetiredOwnerRequest, rotateToken, rotateTokenUnlessDuplicate } = await import(
  './auth.js'
);

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

function request(authorization?: string): Request {
  return {
    socket: { remoteAddress: '127.0.0.1' },
    headers: {
      host: '127.0.0.1:8787',
      ...(authorization ? { authorization } : {}),
    },
    query: {},
    url: '/api/health',
  } as unknown as Request;
}

/** The token file is the source of truth; `auth` no longer exposes a getter. */
function currentToken(): string {
  return fs.readFileSync(path.join(stateDir, 'token'), 'utf8').trim();
}

/** Whether the gate would accept this request as the owner. */
async function ownerAccepted(req: Request): Promise<boolean> {
  return (await authenticate(req))?.legacy === true;
}

function rotateRequest(authorization?: string): Request {
  return {
    ...request(authorization),
    method: 'POST',
    path: '/token/rotate',
    url: '/api/token/rotate',
  } as unknown as Request;
}

test('rotation writes the new token and invalidates the old one', async () => {
  const before = currentToken();
  assert.equal(await ownerAccepted(request(`Bearer ${before}`)), true);

  const next = rotateToken();

  assert.notEqual(next, before);
  assert.equal(currentToken(), next);
  assert.equal(await ownerAccepted(request(`Bearer ${before}`)), false);
  assert.equal(await ownerAccepted(request(`Bearer ${next}`)), true);
  assert.equal(fs.readFileSync(path.join(stateDir, 'token'), 'utf8').trim(), next);
});

test('a second click with the retired token gets the current one, not a third token', async () => {
  const before = currentToken();
  const first = rotateTokenUnlessDuplicate(before);
  assert.equal(first.rotated, true);
  assert.equal(currentToken(), first.token);

  // The other tab was authorized before the first rotation landed, so it still
  // presents the retired token: one intent, one rotation.
  const duplicate = rotateTokenUnlessDuplicate(before);
  assert.deepEqual(duplicate, { token: first.token, rotated: false });
  assert.equal(currentToken(), first.token);

  // A request that already carries the new token is a real second rotation.
  const next = rotateTokenUnlessDuplicate(first.token);
  assert.equal(next.rotated, true);
  assert.notEqual(next.token, first.token);
});

test('the HTTP gate admits a retired token only for a duplicate local rotation', async () => {
  const before = rotateToken();
  const first = rotateTokenUnlessDuplicate(before);
  assert.equal(first.rotated, true);

  const retired = `Bearer ${before}`;
  assert.equal(isRetiredOwnerRequest(rotateRequest(retired)), true);
  assert.equal((await checkHttpAccess(rotateRequest(retired))).ok, true);

  // The same retired token is not a credential anywhere else.
  const elsewhere = { ...rotateRequest(retired), path: '/health', url: '/api/health' };
  assert.equal((await checkHttpAccess(elsewhere as Request)).status, 401);

  // Nor from another machine, even on the rotation path.
  const remote = {
    ...rotateRequest(retired),
    socket: { remoteAddress: '100.64.0.9' },
  } as Request;
  assert.equal((await checkHttpAccess(remote)).ok, false);

  // After a second rotation the older token is outside the grace window: a
  // third tab holding it is rejected at the gate, never reaching the handler.
  const second = rotateTokenUnlessDuplicate(first.token);
  assert.equal(second.rotated, true);
  assert.equal((await checkHttpAccess(rotateRequest(retired))).status, 401);
});

test('the token file stays private', async () => {
  if (process.platform === 'win32') return;
  const mode = fs.statSync(path.join(stateDir, 'token')).mode & 0o777;
  assert.equal(mode, 0o600);
});
