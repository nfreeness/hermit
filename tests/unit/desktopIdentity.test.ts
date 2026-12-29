import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  IDENTITY_START_SLACK_MS,
  clearStaleInstanceLock,
  isHermitServerCommand as desktopIsHermitServerCommand,
  parseInstanceLock,
  parseLstart as desktopParseLstart,
  processIdentityOf,
  recordedProcessStatus,
  type ClaimLookup,
  type ProcessIdentity,
} from '../../desktop/electron/processIdentity.ts';
import { isHermitServerCommand as serverIsHermitServerCommand } from '../../server/src/process/command.ts';
import { parseLstart as serverParseLstart } from '../../server/src/process/tree.ts';

const root = mkdtempSync(path.join(os.tmpdir(), 'hermit-desktop-identity-'));

test.after(() => {
  rmSync(root, { recursive: true, force: true });
});

test('command recognition matches the server rule for Hermit and unrelated lines', () => {
  const hermit = [
    'tsx src/index.ts',
    'node --require /repo/node_modules/tsx/dist/preflight.cjs --import file:///repo/node_modules/tsx/dist/loader.mjs src/index.ts',
    'node --import tsx /Users/x/Projects/Hermit/server/src/index.ts',
    'node --import tsx /Applications/Hermit.app/Contents/Resources/stage/server/src/index.ts',
    '/Applications/Hermit.app/Contents/Resources/stage/server/src/index.ts',
    '/opt/hermit/server/src/index.ts',
  ];
  for (const command of hermit) {
    assert.equal(desktopIsHermitServerCommand(command), true, command);
    assert.equal(serverIsHermitServerCommand(command), true, command);
  }
  const unrelated = [
    'node /tmp/index.ts',
    'node /tmp/other/src/index.ts',
    'node /tmp/other/foo/src/index.ts',
    'node /tmp/tsx /tmp/foo/index.ts',
    'vim src/index.ts',
    'node /tmp/server/src/index.ts',
    'python /opt/hermit/script.py',
    'node -e setInterval(()=>{},1000)',
  ];
  for (const command of unrelated) {
    assert.equal(desktopIsHermitServerCommand(command), false, command);
    assert.equal(serverIsHermitServerCommand(command), false, command);
  }
});

test('lstart parsing agrees with the server', () => {
  for (const value of ['Sun Dec 20 15:57:01 2026', 'Fri Oct 30 10:43:16 2026']) {
    assert.equal(desktopParseLstart(value), serverParseLstart(value), value);
  }
  assert.equal(desktopParseLstart('Fri Oct 30 10:43:16 2026'), Date.UTC(2026, 9, 30, 10, 43, 16));
});

function lookupOf(identity: ProcessIdentity | null, alive = true): ClaimLookup {
  return { alive: () => alive, identityOf: () => identity };
}

const HERMIT_IDENTITY: ProcessIdentity = {
  startToken: 'Sun Dec 20 15:57:01 2026',
  command: 'node --import tsx /opt/hermit/server/src/index.ts',
};
const START_MS = desktopParseLstart(HERMIT_IDENTITY.startToken);

test('recorded process identity follows exact start time, legacy tolerance and ps failure', () => {
  const status = (
    record: { pid: number; startedAt?: string; processStart?: string },
    requireHermitCommand: boolean,
    identity: ProcessIdentity | null,
    alive = true,
  ) => recordedProcessStatus(record, { requireHermitCommand }, lookupOf(identity, alive));

  assert.equal(status({ pid: 42, processStart: HERMIT_IDENTITY.startToken }, true, HERMIT_IDENTITY), 'live');
  assert.equal(status({ pid: 42, processStart: 'Fri Dec 19 00:00:00 2025' }, true, HERMIT_IDENTITY), 'stale');
  assert.equal(
    status({ pid: 42, processStart: HERMIT_IDENTITY.startToken }, true, {
      ...HERMIT_IDENTITY,
      command: '/bin/sleep 30',
    }),
    'stale',
    'a server.json claim requires the Hermit command line',
  );
  assert.equal(
    status({ pid: 42, processStart: HERMIT_IDENTITY.startToken }, false, {
      ...HERMIT_IDENTITY,
      command: '/bin/sleep 30',
    }),
    'live',
    'new lock format relies on the exact start identity',
  );

  assert.equal(
    status({ pid: 42, startedAt: new Date(START_MS + IDENTITY_START_SLACK_MS).toISOString() }, true, HERMIT_IDENTITY),
    'live',
  );
  assert.equal(
    status({ pid: 42, startedAt: new Date(START_MS - IDENTITY_START_SLACK_MS).toISOString() }, true, HERMIT_IDENTITY),
    'live',
  );
  assert.equal(
    status(
      { pid: 42, startedAt: new Date(START_MS + IDENTITY_START_SLACK_MS + 1_000).toISOString() },
      true,
      HERMIT_IDENTITY,
    ),
    'stale',
  );
  assert.equal(
    status({ pid: 42, startedAt: new Date(START_MS).toISOString() }, true, {
      ...HERMIT_IDENTITY,
      command: '/bin/sleep 30',
    }),
    'stale',
    'legacy files require the Hermit command line',
  );
  assert.equal(status({ pid: 42 }, true, HERMIT_IDENTITY), 'stale', 'legacy file without startedAt');
  assert.equal(status({ pid: 42, startedAt: new Date(START_MS).toISOString() }, true, null), 'unverifiable');
  assert.equal(status({ pid: 42, processStart: HERMIT_IDENTITY.startToken }, true, null), 'unverifiable');
  assert.equal(status({ pid: 42, processStart: HERMIT_IDENTITY.startToken }, true, null, false), 'stale');
});

test('real process identity distinguishes a recycled record from the live pid', () => {
  const own = processIdentityOf(process.pid);
  assert.ok(own, 'ps should identify the test process');
  assert.equal(
    recordedProcessStatus({ pid: process.pid, processStart: own.startToken }, { requireHermitCommand: false }),
    'live',
  );
  assert.equal(
    recordedProcessStatus(
      { pid: process.pid, processStart: 'Fri Dec 19 00:00:00 2025' },
      { requireHermitCommand: false },
    ),
    'stale',
  );
  assert.equal(
    recordedProcessStatus(
      { pid: process.pid, startedAt: new Date(own.startedAtMs ?? desktopParseLstart(own.startToken)).toISOString() },
      { requireHermitCommand: true },
    ),
    'stale',
    'the test process is not a Hermit server command',
  );
  assert.equal(
    recordedProcessStatus({ pid: 999_999, processStart: own.startToken }, { requireHermitCommand: false }),
    'stale',
  );
  assert.equal(processIdentityOf(999_999), null);
});

test('instance lock parsing rejects malformed records like the server', () => {
  assert.equal(parseInstanceLock(null), null);
  assert.equal(parseInstanceLock({ pid: 0, bootId: 'b', startedAt: '2026-12-20T00:00:00.000Z' }), null);
  assert.equal(parseInstanceLock({ pid: 1, bootId: '', startedAt: '2026-12-20T00:00:00.000Z' }), null);
  assert.equal(parseInstanceLock({ pid: 1, bootId: 'b', startedAt: 'not-a-date' }), null);
  assert.equal(
    parseInstanceLock({ pid: 1, bootId: 'b', startedAt: '2026-12-20T00:00:00.000Z', processStart: '' }),
    null,
  );
  assert.deepEqual(parseInstanceLock({ pid: 1, bootId: 'b', startedAt: '2026-12-20T00:00:00.000Z' }), {
    pid: 1,
    bootId: 'b',
    startedAt: '2026-12-20T00:00:00.000Z',
  });
});

test('clearStaleInstanceLock keeps live matching locks and removes only proven stale ones', () => {
  let counter = 0;
  const writeLock = (value: unknown): string => {
    counter += 1;
    const file = path.join(root, `lock-${counter}.json`);
    writeFileSync(file, typeof value === 'string' ? value : `${JSON.stringify(value)}\n`);
    return file;
  };
  const base = { pid: 42, bootId: 'boot', startedAt: new Date(START_MS).toISOString() };

  const matching = writeLock({ ...base, processStart: HERMIT_IDENTITY.startToken });
  clearStaleInstanceLock(matching, lookupOf(HERMIT_IDENTITY));
  assert.equal(existsSync(matching), true, 'a live lock whose identity matches must not be removed');

  const legacyMatching = writeLock(base);
  clearStaleInstanceLock(legacyMatching, lookupOf(HERMIT_IDENTITY));
  assert.equal(existsSync(legacyMatching), true, 'a legacy live Hermit lock must not be removed');

  const unverifiable = writeLock({ ...base, processStart: HERMIT_IDENTITY.startToken });
  clearStaleInstanceLock(unverifiable, lookupOf(null));
  assert.equal(existsSync(unverifiable), true, 'an unverifiable live lock is left to the server');

  const recycled = writeLock({ ...base, processStart: 'Fri Dec 19 00:00:00 2025' });
  clearStaleInstanceLock(recycled, lookupOf(HERMIT_IDENTITY));
  assert.equal(existsSync(recycled), false, 'a live pid with a different start time is stale');

  const legacyOther = writeLock(base);
  clearStaleInstanceLock(legacyOther, lookupOf({ ...HERMIT_IDENTITY, command: '/bin/sleep 30' }));
  assert.equal(existsSync(legacyOther), false, 'a legacy lock without a Hermit command line is stale');

  const dead = writeLock({ ...base, processStart: HERMIT_IDENTITY.startToken });
  clearStaleInstanceLock(dead, lookupOf(HERMIT_IDENTITY, false));
  assert.equal(existsSync(dead), false, 'a dead pid is stale');

  const malformed = writeLock('not-json\n');
  clearStaleInstanceLock(malformed, lookupOf(HERMIT_IDENTITY));
  assert.equal(existsSync(malformed), false);

  const invalid = writeLock({ pid: -1 });
  clearStaleInstanceLock(invalid, lookupOf(HERMIT_IDENTITY));
  assert.equal(existsSync(invalid), false);

  const missing = path.join(root, 'missing-lock.json');
  clearStaleInstanceLock(missing, lookupOf(HERMIT_IDENTITY));
  assert.equal(existsSync(missing), false);

  const own = processIdentityOf(process.pid);
  assert.ok(own);
  const liveDefault = writeLock({
    pid: process.pid,
    bootId: 'boot-live',
    startedAt: new Date().toISOString(),
    processStart: own.startToken,
  });
  clearStaleInstanceLock(liveDefault);
  assert.equal(existsSync(liveDefault), true);
  const recycledDefault = writeLock({
    pid: process.pid,
    bootId: 'boot-old',
    startedAt: new Date().toISOString(),
    processStart: 'Fri Dec 19 00:00:00 2025',
  });
  clearStaleInstanceLock(recycledDefault);
  assert.equal(existsSync(recycledDefault), false);
});
