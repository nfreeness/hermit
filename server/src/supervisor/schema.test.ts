import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SUPERVISOR_STATE_VERSION,
  parseRollbackTarget,
  parseSupervisorState,
  type RollbackTarget,
  type SupervisorState,
} from './schema.js';

const BUILD_ID = 'desktop@0.2.4';
const PLATFORM = 'darwin';
const ARCH = 'arm64';
const RELEASE_KEY = 'relkey0123456789abcdef';
const API_KEY = 'apikey0123456789abcdef';
const WEB_KEY = 'webkey0123456789abcdef';
const ANCHOR_SEG = `${BUILD_ID.replace(/[^A-Za-z0-9._@-]+/g, '_')}-${PLATFORM}-${ARCH}-${RELEASE_KEY}`;
const API_SEG = `${BUILD_ID.replace(/[^A-Za-z0-9._@-]+/g, '_')}-${PLATFORM}-${ARCH}-${API_KEY}-${RELEASE_KEY}`;

const VALID_TARGET: RollbackTarget = {
  releaseAnchor: `runtime/${ANCHOR_SEG}`,
  releaseBuildKey: RELEASE_KEY,
  buildId: BUILD_ID,
  apiDir: `runtime/api/${API_SEG}`,
  webDir: `runtime/web/${WEB_KEY}`,
};

const LEGACY_TARGET: RollbackTarget = {
  releaseAnchor: `runtime/${ANCHOR_SEG}`,
  releaseBuildKey: RELEASE_KEY,
  buildId: BUILD_ID,
  apiDir: `runtime/${ANCHOR_SEG}`,
  webDir: `runtime/${ANCHOR_SEG}/web/dist`,
};

function makeState(rollbackTarget: RollbackTarget | null): SupervisorState {
  return {
    version: 1,
    owner: { pid: 1234, bootId: 'sup-boot', startedAt: '2026-01-01T00:00:00.000Z' },
    supervisorBuildKey: 'supersupersuper',
    activeRelease: {
      releaseAnchor: `/state/runtime/${ANCHOR_SEG}`,
      releaseBuildKey: RELEASE_KEY,
      buildId: BUILD_ID,
      version: '0.2.4',
      apiDir: `/state/runtime/api/${API_SEG}`,
      webDir: `/state/runtime/web/${WEB_KEY}`,
      runtimeBuildKey: RELEASE_KEY,
    },
    api: {
      apiBootId: 'api-boot',
      pid: 4321,
      buildKey: API_KEY,
      state: 'ready',
      rollbackTarget,
    },
    runners: [],
    nextGeneration: 1,
    writeLease: { epoch: 1, state: 'free', holder: null },
    attempt: null,
    trial: null,
    handoff: { state: 'stable' },
    lastRollback: null,
    ipcSocketPath: 'run/ipc-abc.sock',
    apiSocketPath: null,
    outboxPendingReplay: [],
    activeExports: [],
    activeExportsVersion: 0,
    activeExportsUnknown: false,
  };
}

test('rollbackTarget accepts a complete role-layout pairing and legacy compatible pairing', () => {
  assert.deepEqual(parseRollbackTarget(VALID_TARGET), VALID_TARGET);
  assert.deepEqual(parseRollbackTarget(LEGACY_TARGET), LEGACY_TARGET);
  // Bare releaseAnchor segment is normalized to runtime/<anchor>.
  assert.deepEqual(parseRollbackTarget({ ...VALID_TARGET, releaseAnchor: ANCHOR_SEG }), VALID_TARGET);
  assert.equal(
    parseSupervisorState(makeState(VALID_TARGET))?.api?.rollbackTarget?.releaseAnchor,
    VALID_TARGET.releaseAnchor,
  );
  assert.equal(parseSupervisorState(makeState(null))?.api?.rollbackTarget, null);
  assert.equal(parseSupervisorState(makeState(LEGACY_TARGET))?.version, SUPERVISOR_STATE_VERSION);
});

test('rollbackTarget rejects missing, absolute, traversal and mismatched directory names', () => {
  const base = VALID_TARGET;
  const invalid: Array<[string, unknown]> = [
    ['null', null],
    ['array', []],
    [
      'missing field',
      {
        releaseAnchor: base.releaseAnchor,
        releaseBuildKey: base.releaseBuildKey,
        buildId: base.buildId,
        apiDir: base.apiDir,
      },
    ],
    ['absolute releaseAnchor', { ...base, releaseAnchor: `/state/runtime/${ANCHOR_SEG}` }],
    ['absolute apiDir', { ...base, apiDir: `/state/runtime/api/${API_SEG}` }],
    ['absolute webDir', { ...base, webDir: `/state/runtime/web/${WEB_KEY}` }],
    ['dotdot releaseAnchor', { ...base, releaseAnchor: `runtime/../${ANCHOR_SEG}` }],
    ['dotdot apiDir', { ...base, apiDir: `runtime/api/../web/${WEB_KEY}` }],
    ['dotdot webDir', { ...base, webDir: `runtime/web/../api/${API_SEG}` }],
    ['backslash', { ...base, apiDir: `runtime\\api\\${API_SEG}` }],
    ['anchor without runtime prefix', { ...base, releaseAnchor: `other/${ANCHOR_SEG}` }],
    ['anchor buildId mismatch', { ...base, releaseAnchor: `runtime/desktop-0.2.5-${PLATFORM}-${ARCH}-${RELEASE_KEY}` }],
    [
      'anchor key mismatch',
      { ...base, releaseAnchor: `runtime/${BUILD_ID.replace('@', '-')}-${PLATFORM}-${ARCH}-otherkey0123456789` },
    ],
    [
      'anchor missing arch',
      { ...base, releaseAnchor: `runtime/${BUILD_ID.replace('@', '-')}-${PLATFORM}-${RELEASE_KEY}` },
    ],
    ['api root prefix mismatch', { ...base, apiDir: `runtime/apis/${API_SEG}` }],
    ['api dir depth mismatch', { ...base, apiDir: `runtime/api/${API_SEG}/extra` }],
    [
      'api dir release key mismatch',
      { ...base, apiDir: `runtime/api/${API_SEG.replace(RELEASE_KEY, 'otherkey0123456789')}` },
    ],
    [
      'api dir buildId mismatch',
      { ...base, apiDir: `runtime/api/desktop-0.2.5-${PLATFORM}-${ARCH}-${API_KEY}-${RELEASE_KEY}` },
    ],
    ['web root prefix mismatch', { ...base, webDir: `runtime/webs/${WEB_KEY}` }],
    ['web dir depth mismatch', { ...base, webDir: `runtime/web/${WEB_KEY}/dist` }],
    ['empty web segment', { ...base, webDir: 'runtime/web/' }],
    ['role api with legacy web', { ...base, webDir: `runtime/${ANCHOR_SEG}/web/dist` }],
    ['legacy api with role web', { ...LEGACY_TARGET, webDir: base.webDir }],
    [
      'legacy web wrong anchor',
      { ...LEGACY_TARGET, webDir: `runtime/other-${PLATFORM}-${ARCH}-${RELEASE_KEY}/web/dist` },
    ],
    ['legacy web missing dist', { ...LEGACY_TARGET, webDir: `runtime/${ANCHOR_SEG}/web` }],
    ['empty releaseBuildKey', { ...base, releaseBuildKey: '' }],
    ['releaseBuildKey with slash', { ...base, releaseBuildKey: `bad/${RELEASE_KEY}` }],
    ['buildId with slash', { ...base, buildId: 'desktop/0.2.4' }],
  ];
  for (const [label, value] of invalid) {
    assert.equal(parseRollbackTarget(value), null, `${label} must be rejected`);
  }
});

test('invalid rollbackTarget makes the whole supervisor state invalid (conservative init)', () => {
  const state = makeState(VALID_TARGET);
  const raw = JSON.parse(JSON.stringify(state)) as Record<string, unknown>;
  const api = raw.api as Record<string, unknown>;
  api.rollbackTarget = { ...VALID_TARGET, apiDir: '/abs/api' };
  assert.equal(parseSupervisorState(raw), null);

  const missing = makeState(null) as unknown as Record<string, unknown>;
  (missing.api as Record<string, unknown>).rollbackTarget = undefined;
  assert.equal(parseSupervisorState(missing), null);

  // Schema version stays 1 with the widened rollbackTarget type.
  assert.equal(SUPERVISOR_STATE_VERSION, 1);
  const wrongVersion = { ...(makeState(VALID_TARGET) as unknown as Record<string, unknown>), version: 2 };
  assert.equal(parseSupervisorState(wrongVersion), null);
});
