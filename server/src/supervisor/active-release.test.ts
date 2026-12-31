import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { anchorActiveRelease, isUsableActiveRelease, resolveActiveRelease } from './active-release.js';
import type { ActiveRelease, SupervisorState } from './schema.js';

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
