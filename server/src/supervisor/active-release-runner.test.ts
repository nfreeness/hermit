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
  runnerDirName,
  webDirName,
  type ReleaseManifest,
} from '@hermit/runtime/manifest';
import { resolveActiveRelease } from './active-release.js';
import type { ActiveRelease, SupervisorState } from './schema.js';

const ROLE_KEYS = {
  supervisorBuildKey: 'supervisorKey0000000001',
  apiBuildKey: 'apiBuildKey000000000001',
  webBuildKey: 'webBuildKey000000000001',
  runnerBuildKey: 'runnerBuildKey000000001',
  releaseBuildKey: 'releaseBuildKey0000001',
};
const BUILD_ID = 'desktop@0.2.4';
const PLATFORM = 'darwin';
const ARCH = 'arm64';
const ANCHOR_NAME = releaseDirName(BUILD_ID, PLATFORM, ARCH, ROLE_KEYS.releaseBuildKey);
const API_NAME = apiDirName(BUILD_ID, PLATFORM, ARCH, ROLE_KEYS.apiBuildKey, ROLE_KEYS.releaseBuildKey);
const WEB_NAME = webDirName(ROLE_KEYS.webBuildKey);
const RUNNER_NAME = runnerDirName(BUILD_ID, PLATFORM, ARCH, ROLE_KEYS.runnerBuildKey);

function manifest(runnerPresent: boolean): ReleaseManifest {
  const value = createReleaseManifest({
    buildId: BUILD_ID,
    appVersion: '0.2.4',
    builtAt: '2026-01-02T00:00:00.000Z',
    platform: PLATFORM,
    arch: ARCH,
    roleKeys: ROLE_KEYS,
    depsKey: 'depsKey000000000000001',
    nodeKey: nodeKeyFor('v26.13.0', PLATFORM, ARCH),
    runnerPresent,
  });
  assert.ok(value);
  return value;
}

function makeRoleAnchor(base: string, runnerPresent: boolean): { anchorDir: string; runtimeRoot: string } {
  const runtimeRoot = path.join(base, 'runtime');
  const anchorDir = path.join(runtimeRoot, ANCHOR_NAME);
  fs.mkdirSync(path.join(anchorDir, 'server', 'src', 'roles'), { recursive: true });
  fs.writeFileSync(path.join(anchorDir, 'server', 'src', 'roles', 'api-main.ts'), '// api entry\n');
  fs.writeFileSync(path.join(anchorDir, RELEASE_MARKER_FILE), JSON.stringify(manifest(runnerPresent)), {
    mode: 0o600,
  });
  fs.mkdirSync(path.join(runtimeRoot, 'api', API_NAME, 'server', 'src', 'roles'), { recursive: true });
  fs.writeFileSync(path.join(runtimeRoot, 'api', API_NAME, 'server', 'src', 'roles', 'api-main.ts'), '// api\n');
  fs.mkdirSync(path.join(runtimeRoot, 'web', WEB_NAME, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(runtimeRoot, 'web', WEB_NAME, 'index.html'), '<html></html>');
  if (runnerPresent) {
    fs.mkdirSync(path.join(runtimeRoot, 'runner', RUNNER_NAME, 'server', 'src', 'roles'), { recursive: true });
    fs.writeFileSync(
      path.join(runtimeRoot, 'runner', RUNNER_NAME, 'server', 'src', 'roles', 'runner-main.ts'),
      '// runner\n',
    );
  }
  return { anchorDir, runtimeRoot };
}

function input(anchorDir: string, extra: Partial<Parameters<typeof resolveActiveRelease>[0]> = {}) {
  return {
    anchorDir,
    version: '0.2.4',
    buildId: BUILD_ID,
    runtimeIdentity: { runtimeBuildKey: ROLE_KEYS.releaseBuildKey, runtimePlatform: PLATFORM, runtimeArch: ARCH },
    previous: null,
    takeoverLiveApi: false,
    handoffRecovery: false,
    ...extra,
  };
}

function previousWith(release: ActiveRelease): SupervisorState {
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
    handoff: { state: 'stable' },
    lastRollback: null,
    ipcSocketPath: 'run/ipc-old.sock',
    apiSocketPath: null,
    outboxPendingReplay: [],
    activeExports: [],
    activeExportsVersion: 0,
    activeExportsUnknown: false,
  };
}

test('role layout resolves runnerDir from .hermit-release.json dirs.runner; runnerless and legacy are null', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-release-runner-'));
  try {
    const withRunner = makeRoleAnchor(path.join(base, 'with'), true);
    const resolved = await resolveActiveRelease(input(withRunner.anchorDir, { roleLayout: true }));
    assert.equal(resolved.activeReleasePath, 'b_release');
    assert.equal(resolved.runnerDir, path.join(withRunner.runtimeRoot, 'runner', RUNNER_NAME));
    assert.equal(resolved.layout, 'role');

    const anchorWithout = makeRoleAnchor(path.join(base, 'without'), false);
    const resolvedWithout = await resolveActiveRelease(input(anchorWithout.anchorDir, { roleLayout: true }));
    assert.equal(resolvedWithout.activeReleasePath, 'b_release');
    assert.equal(resolvedWithout.runnerDir, null);

    // F4a off keeps legacy layout even with a manifest present.
    const legacy = await resolveActiveRelease(input(withRunner.anchorDir, { roleLayout: false }));
    assert.equal(legacy.layout, 'legacy');
    assert.equal(legacy.runnerDir, null);

    // Recorded takeover (path a) also resolves the runner directory from its manifest.
    const previous = previousWith(resolved.activeRelease);
    const recorded = await resolveActiveRelease(
      input(withRunner.anchorDir, { roleLayout: true, previous, takeoverLiveApi: true }),
    );
    assert.equal(recorded.path, 'a');
    assert.equal(recorded.runnerDir, path.join(withRunner.runtimeRoot, 'runner', RUNNER_NAME));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
