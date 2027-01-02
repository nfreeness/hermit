import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  RELEASE_MARKER_FILE,
  apiDirName,
  createReleaseManifest,
  nodeKeyFor,
  releaseDirName,
  webDirName,
  type ReleaseManifest,
} from '@hermit/runtime/manifest';
import {
  anchorActiveRelease,
  isUsableActiveRelease,
  resolveActiveRelease,
  validateRollbackTarget,
} from './active-release.js';
import { parseRollbackTarget, type ActiveRelease, type RollbackTarget, type SupervisorState } from './schema.js';

function makeRelease(anchor: string, releaseDir: string): ActiveRelease {
  return {
    releaseAnchor: anchor,
    releaseBuildKey: 'recorded-key',
    buildId: 'recorded-build',
    version: '0.2.4',
    apiDir: releaseDir,
    webDir: path.join(releaseDir, 'web', 'dist'),
    runtimeBuildKey: 'recorded-key',
  };
}

function makeUsableRelease(base: string, name: string): { dir: string; release: ActiveRelease; anchor: string } {
  const dir = path.join(base, name);
  fs.mkdirSync(path.join(dir, 'server', 'src', 'roles'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'server', 'src', 'roles', 'api-main.ts'), '// api entry\n');
  fs.mkdirSync(path.join(dir, 'web', 'dist'), { recursive: true });
  const anchor = path.join(base, `${name}-anchor`);
  return { dir, release: makeRelease(anchor, dir), anchor };
}

function previousWith(
  release: ActiveRelease,
  handoff: SupervisorState['handoff'] = { state: 'stable' },
): SupervisorState {
  return {
    version: 1,
    owner: { pid: 1234, bootId: 'old-sup', startedAt: '2026-01-01T00:00:00.000Z' },
    supervisorBuildKey: 'old-key',
    activeRelease: release,
    api: null,
    runners: [],
    nextGeneration: 1,
    writeLease: { epoch: 1, state: 'free', holder: null },
    attempt: null,
    trial: null,
    handoff,
    lastRollback: null,
    ipcSocketPath: 'run/ipc-old.sock',
    apiSocketPath: null,
    outboxPendingReplay: [],
    activeExports: [],
    activeExportsVersion: 0,
    activeExportsUnknown: false,
  };
}

const anchorInput = (anchorDir: string) => ({
  anchorDir,
  version: '0.2.5',
  buildId: 'anchor-build',
  runtimeIdentity: { runtimeBuildKey: 'anchor-key' },
});

test('anchorActiveRelease uses the startup anchor directory', () => {
  const release = anchorActiveRelease(anchorInput('/anchor'));
  assert.equal(release.releaseAnchor, '/anchor');
  assert.equal(release.apiDir, '/anchor');
  assert.equal(release.webDir, '/anchor/web/dist');
  assert.equal(release.releaseBuildKey, 'anchor-key');
  assert.equal(release.version, '0.2.5');
  assert.equal(release.buildId, 'anchor-build');
});

test('cold start always resolves the startup anchor (path b)', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-release-'));
  try {
    const usable = makeUsableRelease(base, 'recorded');
    const previous = previousWith(usable.release);
    const resolved = await resolveActiveRelease({
      ...anchorInput('/new-anchor'),
      previous,
      takeoverLiveApi: false,
      handoffRecovery: false,
    });
    assert.equal(resolved.path, 'b');
    assert.equal(resolved.reason, 'anchor');
    assert.equal(resolved.activeRelease.releaseAnchor, '/new-anchor');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('live API takeover and handoff recovery keep the recorded release when usable (path a)', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-release-'));
  try {
    const usable = makeUsableRelease(base, 'recorded');
    const previous = previousWith(usable.release);
    for (const flags of [
      { takeoverLiveApi: true, handoffRecovery: false },
      { takeoverLiveApi: false, handoffRecovery: true },
      { takeoverLiveApi: true, handoffRecovery: true },
    ]) {
      const resolved = await resolveActiveRelease({
        ...anchorInput('/new-anchor'),
        previous,
        ...flags,
      });
      assert.equal(resolved.path, 'a');
      assert.equal(resolved.reason, 'recorded');
      assert.deepEqual(resolved.activeRelease, usable.release);
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('unusable or missing recorded release falls back to the anchor (path b)', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-release-'));
  try {
    const usable = makeUsableRelease(base, 'recorded');
    const previous = previousWith(usable.release);
    fs.rmSync(path.join(usable.dir, 'web', 'dist'), { recursive: true, force: true });
    assert.equal(await isUsableActiveRelease(usable.release), false);
    const resolved = await resolveActiveRelease({
      ...anchorInput('/new-anchor'),
      previous,
      takeoverLiveApi: true,
      handoffRecovery: true,
    });
    assert.equal(resolved.path, 'b');
    assert.equal(resolved.reason, 'recorded_unusable');
    assert.equal(resolved.activeRelease.apiDir, '/new-anchor');

    // Missing api entry also makes the record unusable.
    fs.mkdirSync(path.join(usable.dir, 'web', 'dist'), { recursive: true });
    fs.rmSync(path.join(usable.dir, 'server', 'src', 'roles', 'api-main.ts'));
    assert.equal(await isUsableActiveRelease(usable.release), false);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

const ROLE_KEYS = {
  supervisorBuildKey: 'supervisorKey0000000001',
  apiBuildKey: 'apiBuildKey000000000001',
  webBuildKey: 'webBuildKey000000000001',
  runnerBuildKey: 'runnerBuildKey000000001',
  releaseBuildKey: 'releaseBuildKey0000001',
};
const MANIFEST_BUILD_ID = 'desktop@0.2.4';
const MANIFEST_PLATFORM = 'darwin';
const MANIFEST_ARCH = 'arm64';
const ANCHOR_NAME = releaseDirName(MANIFEST_BUILD_ID, MANIFEST_PLATFORM, MANIFEST_ARCH, ROLE_KEYS.releaseBuildKey);
const API_NAME = apiDirName(
  MANIFEST_BUILD_ID,
  MANIFEST_PLATFORM,
  MANIFEST_ARCH,
  ROLE_KEYS.apiBuildKey,
  ROLE_KEYS.releaseBuildKey,
);
const WEB_NAME = webDirName(ROLE_KEYS.webBuildKey);

function makeManifest(): ReleaseManifest {
  const manifest = createReleaseManifest({
    buildId: MANIFEST_BUILD_ID,
    appVersion: '0.2.4',
    builtAt: '2026-01-02T00:00:00.000Z',
    platform: MANIFEST_PLATFORM,
    arch: MANIFEST_ARCH,
    roleKeys: ROLE_KEYS,
    depsKey: 'depsKey000000000000001',
    nodeKey: nodeKeyFor('v26.13.0', MANIFEST_PLATFORM, MANIFEST_ARCH),
    runnerPresent: false,
  });
  assert.ok(manifest);
  return manifest;
}

function makeRoleAnchor(
  base: string,
  name = ANCHOR_NAME,
  manifest: ReleaseManifest | string | null = makeManifest(),
): string {
  const anchorDir = path.join(base, 'runtime', name);
  fs.mkdirSync(path.join(anchorDir, 'server', 'src', 'roles'), { recursive: true });
  fs.writeFileSync(path.join(anchorDir, 'server', 'src', 'roles', 'api-main.ts'), '// anchor api entry\n');
  fs.writeFileSync(path.join(anchorDir, 'server', 'src', 'index.ts'), '// anchor supervisor entry\n');
  if (manifest !== null) {
    fs.writeFileSync(
      path.join(anchorDir, RELEASE_MARKER_FILE),
      typeof manifest === 'string' ? manifest : JSON.stringify(manifest),
      { mode: 0o600 },
    );
  }
  const runtimeRoot = path.join(base, 'runtime');
  fs.mkdirSync(path.join(runtimeRoot, 'api', API_NAME, 'server', 'src', 'roles'), { recursive: true });
  fs.writeFileSync(
    path.join(runtimeRoot, 'api', API_NAME, 'server', 'src', 'roles', 'api-main.ts'),
    '// role api entry\n',
  );
  fs.mkdirSync(path.join(runtimeRoot, 'web', WEB_NAME, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(runtimeRoot, 'web', WEB_NAME, 'index.html'), '<html></html>');
  return anchorDir;
}

function makeLegacyAnchor(base: string, name: string): { anchorDir: string; anchorSeg: string } {
  const anchorSeg = name;
  const anchorDir = path.join(base, 'runtime', anchorSeg);
  fs.mkdirSync(path.join(anchorDir, 'server', 'src', 'roles'), { recursive: true });
  fs.writeFileSync(path.join(anchorDir, 'server', 'src', 'roles', 'api-main.ts'), '// legacy api entry\n');
  fs.mkdirSync(path.join(anchorDir, 'web', 'dist'), { recursive: true });
  return { anchorDir, anchorSeg };
}

function manifestAnchorInput(anchorDir: string) {
  return {
    anchorDir,
    version: '0.2.4',
    buildId: MANIFEST_BUILD_ID,
    runtimeIdentity: {
      runtimeBuildKey: ROLE_KEYS.releaseBuildKey,
      runtimeBuiltAt: '2026-01-02T00:00:00.000Z',
      runtimePlatform: MANIFEST_PLATFORM,
      runtimeArch: MANIFEST_ARCH,
      runtimeLauncher: 'node' as const,
    },
    previous: null,
    takeoverLiveApi: false,
    handoffRecovery: false,
  };
}

test('F4a on with a valid anchor release manifest adopts role dirs and manifest identity (b_release)', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-release-role-'));
  try {
    const anchorDir = makeRoleAnchor(base);
    const manifest = makeManifest();
    const resolved = await resolveActiveRelease({ ...manifestAnchorInput(anchorDir), roleLayout: true });
    assert.equal(resolved.path, 'b');
    assert.equal(resolved.activeReleasePath, 'b_release');
    assert.equal(resolved.layout, 'role');
    assert.equal(resolved.reason, 'anchor');
    assert.equal(resolved.supervisorBuildKey, ROLE_KEYS.supervisorBuildKey);
    assert.deepEqual(resolved.roleKeys, ROLE_KEYS);
    assert.deepEqual(resolved.releaseManifest, manifest);
    assert.equal(resolved.activeRelease.releaseAnchor, anchorDir);
    assert.equal(resolved.activeRelease.releaseBuildKey, ROLE_KEYS.releaseBuildKey);
    assert.equal(resolved.activeRelease.buildId, MANIFEST_BUILD_ID);
    assert.equal(resolved.activeRelease.version, '0.2.4');
    assert.equal(resolved.activeRelease.runtimeBuildKey, ROLE_KEYS.releaseBuildKey);
    assert.equal(resolved.activeRelease.runtimeBuiltAt, manifest.builtAt);
    assert.equal(resolved.activeRelease.runtimePlatform, MANIFEST_PLATFORM);
    assert.equal(resolved.activeRelease.runtimeArch, MANIFEST_ARCH);
    assert.equal(resolved.activeRelease.runtimeLauncher, 'node');
    assert.equal(resolved.activeRelease.apiDir, path.join(base, 'runtime', 'api', API_NAME));
    assert.equal(resolved.activeRelease.webDir, path.join(base, 'runtime', 'web', WEB_NAME));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('F4a off ignores an existing manifest/role dirs and keeps the legacy anchor layout', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-release-off-'));
  try {
    const anchorDir = makeRoleAnchor(base);
    const resolved = await resolveActiveRelease({ ...manifestAnchorInput(anchorDir), roleLayout: false });
    assert.equal(resolved.path, 'b');
    assert.equal(resolved.activeReleasePath, 'b_legacy');
    assert.equal(resolved.layout, 'legacy');
    assert.equal(resolved.roleKeys, null);
    assert.equal(resolved.releaseManifest, null);
    assert.equal(resolved.supervisorBuildKey, ROLE_KEYS.releaseBuildKey);
    assert.equal(resolved.activeRelease.apiDir, anchorDir);
    assert.equal(resolved.activeRelease.webDir, path.join(anchorDir, 'web', 'dist'));
    assert.equal(resolved.activeRelease.version, '0.2.4');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('F4a on falls back to b_legacy when the anchor manifest is missing or corrupt', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-release-nomanifest-'));
  try {
    for (const [label, manifest] of [
      ['missing', null],
      ['corrupt', '{not json'],
    ] as Array<[string, string | null]>) {
      const anchorDir = makeRoleAnchor(base, `${ANCHOR_NAME}-${label}`, manifest);
      const resolved = await resolveActiveRelease({
        anchorDir,
        version: '0.2.4',
        buildId: 'anchor-build',
        runtimeIdentity: {},
        previous: null,
        takeoverLiveApi: false,
        handoffRecovery: false,
        roleLayout: true,
      });
      assert.equal(resolved.activeReleasePath, 'b_legacy', label);
      assert.equal(resolved.layout, 'legacy', label);
      assert.equal(resolved.roleKeys, null, label);
      assert.equal(resolved.supervisorBuildKey, 'anchor-build', label);
      assert.equal(resolved.activeRelease.apiDir, anchorDir, label);
      assert.equal(resolved.activeRelease.webDir, path.join(anchorDir, 'web', 'dist'), label);
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('path a keeps the recorded role release and reads role keys from its anchor manifest', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-release-path-a-'));
  try {
    const anchorDir = makeRoleAnchor(base);
    const recorded: ActiveRelease = {
      releaseAnchor: anchorDir,
      releaseBuildKey: ROLE_KEYS.releaseBuildKey,
      buildId: MANIFEST_BUILD_ID,
      version: '0.2.4',
      apiDir: path.join(base, 'runtime', 'api', API_NAME),
      webDir: path.join(base, 'runtime', 'web', WEB_NAME),
      runtimeBuildKey: ROLE_KEYS.releaseBuildKey,
    };
    const resolved = await resolveActiveRelease({
      ...manifestAnchorInput('/other-anchor'),
      previous: previousWith(recorded),
      takeoverLiveApi: true,
      handoffRecovery: false,
      roleLayout: true,
    });
    assert.equal(resolved.path, 'a');
    assert.equal(resolved.activeReleasePath, 'a');
    assert.equal(resolved.layout, 'role');
    assert.equal(resolved.reason, 'recorded');
    assert.equal(resolved.supervisorBuildKey, ROLE_KEYS.supervisorBuildKey);
    assert.deepEqual(resolved.roleKeys, ROLE_KEYS);
    assert.deepEqual(resolved.activeRelease, recorded);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('path a falls back to the anchor when the recorded release disagrees with its manifest', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-release-path-a-mismatch-'));
  try {
    const anchorDir = makeRoleAnchor(base);
    const recorded: ActiveRelease = {
      releaseAnchor: anchorDir,
      releaseBuildKey: ROLE_KEYS.releaseBuildKey,
      buildId: MANIFEST_BUILD_ID,
      version: '0.2.4',
      apiDir: path.join(base, 'runtime', 'api', API_NAME),
      webDir: path.join(base, 'runtime', 'web', WEB_NAME),
      runtimeBuildKey: ROLE_KEYS.releaseBuildKey,
    };
    const mismatched = { ...recorded, buildId: 'desktop@9.9.9' };
    const resolved = await resolveActiveRelease({
      ...manifestAnchorInput(anchorDir),
      previous: previousWith(mismatched),
      takeoverLiveApi: true,
      handoffRecovery: false,
      roleLayout: true,
    });
    assert.equal(resolved.path, 'b');
    assert.equal(resolved.reason, 'recorded_unusable');
    assert.equal(resolved.activeReleasePath, 'b_release');
    assert.equal(resolved.supervisorBuildKey, ROLE_KEYS.supervisorBuildKey);
    assert.equal(resolved.activeRelease.apiDir, path.join(base, 'runtime', 'api', API_NAME));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('path a without a manifest anchor keeps the legacy placeholder keys under F4a', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-release-path-a-legacy-'));
  try {
    const usable = makeUsableRelease(base, 'recorded');
    const resolved = await resolveActiveRelease({
      ...manifestAnchorInput('/other-anchor'),
      previous: previousWith(usable.release),
      takeoverLiveApi: true,
      handoffRecovery: false,
      roleLayout: true,
    });
    assert.equal(resolved.path, 'a');
    assert.equal(resolved.activeReleasePath, 'a');
    assert.equal(resolved.layout, 'legacy');
    assert.equal(resolved.roleKeys, null);
    assert.equal(resolved.supervisorBuildKey, ROLE_KEYS.releaseBuildKey);
    assert.deepEqual(resolved.activeRelease, usable.release);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('validateRollbackTarget accepts valid role and legacy pairings and rejects missing/mismatched/unusable ones', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-rollback-validate-'));
  const legacyName = 'desktop-0.2.4-darwin-arm64-legacyKey00000001';
  try {
    makeRoleAnchor(stateDir);
    const roleTarget = parseRollbackTarget({
      releaseAnchor: `runtime/${ANCHOR_NAME}`,
      releaseBuildKey: ROLE_KEYS.releaseBuildKey,
      buildId: MANIFEST_BUILD_ID,
      apiDir: `runtime/api/${API_NAME}`,
      webDir: `runtime/web/${WEB_NAME}`,
    }) as RollbackTarget;
    assert.ok(roleTarget);
    const roleCheck = await validateRollbackTarget(stateDir, roleTarget);
    assert.equal(roleCheck.ok, true);
    if (roleCheck.ok) {
      assert.equal(roleCheck.layout, 'role');
      assert.equal(roleCheck.releaseManifest?.supervisorBuildKey, ROLE_KEYS.supervisorBuildKey);
    }

    // Role target whose manifest is missing.
    const noManifestTarget: RollbackTarget = {
      ...roleTarget,
      releaseAnchor: `runtime/${legacyName}`,
      releaseBuildKey: 'legacyKey00000001',
      buildId: 'desktop@0.2.4',
      apiDir: `runtime/api/${API_NAME}`,
      webDir: `runtime/web/${WEB_NAME}`,
    };
    fs.mkdirSync(path.join(stateDir, 'runtime', legacyName), { recursive: true });
    assert.deepEqual(await validateRollbackTarget(stateDir, noManifestTarget), {
      ok: false,
      reason: 'rollback_manifest_missing',
    });

    // Corrupt manifest.
    fs.writeFileSync(path.join(stateDir, 'runtime', legacyName, RELEASE_MARKER_FILE), '{not json');
    assert.deepEqual(await validateRollbackTarget(stateDir, noManifestTarget), {
      ok: false,
      reason: 'rollback_manifest_invalid',
    });
    fs.rmSync(path.join(stateDir, 'runtime', legacyName), { recursive: true, force: true });

    // Missing anchor directory.
    assert.deepEqual(
      await validateRollbackTarget(stateDir, {
        ...roleTarget,
        releaseAnchor: 'runtime/desktop-0.2.4-darwin-arm64-missingKey00001',
      }),
      { ok: false, reason: 'rollback_anchor_missing' },
    );

    // Manifest pairing mismatches (buildId / releaseBuildKey / apiDir / webDir).
    for (const broken of [
      { ...roleTarget, buildId: 'desktop@0.2.5' },
      { ...roleTarget, releaseBuildKey: 'otherReleaseKey000001' },
      { ...roleTarget, apiDir: `runtime/api/${legacyName}-other` },
      { ...roleTarget, webDir: 'runtime/web/otherWebKey00000000001' },
    ]) {
      assert.deepEqual(await validateRollbackTarget(stateDir, broken), {
        ok: false,
        reason: 'rollback_target_mismatch',
      });
    }

    // Missing role api entry / web dir → unusable.
    fs.rmSync(path.join(stateDir, 'runtime', 'api', API_NAME), { recursive: true, force: true });
    assert.deepEqual(await validateRollbackTarget(stateDir, roleTarget), {
      ok: false,
      reason: 'rollback_target_unusable',
    });
    fs.rmSync(path.join(stateDir, 'runtime', 'web'), { recursive: true, force: true });
    assert.deepEqual(await validateRollbackTarget(stateDir, roleTarget), {
      ok: false,
      reason: 'rollback_target_unusable',
    });

    // Legacy pairing (no manifest) is accepted when its dirs exist.
    const legacy = makeLegacyAnchor(stateDir, legacyName);
    const legacyTarget: RollbackTarget = {
      releaseAnchor: `runtime/${legacy.anchorSeg}`,
      releaseBuildKey: 'legacyKey00000001',
      buildId: 'desktop@0.2.4',
      apiDir: `runtime/${legacy.anchorSeg}`,
      webDir: `runtime/${legacy.anchorSeg}/web/dist`,
    };
    const legacyCheck = await validateRollbackTarget(stateDir, legacyTarget);
    assert.equal(legacyCheck.ok, true);
    if (legacyCheck.ok) assert.equal(legacyCheck.layout, 'legacy');
    fs.rmSync(path.join(legacy.anchorDir, 'web'), { recursive: true, force: true });
    assert.deepEqual(await validateRollbackTarget(stateDir, legacyTarget), {
      ok: false,
      reason: 'rollback_target_unusable',
    });
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
