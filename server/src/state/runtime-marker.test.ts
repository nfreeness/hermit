import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  RUNTIME_MARKER_FILE,
  parseRuntimeMarker,
  readEntryRuntimeMarker,
  readRoleRuntimeMarker,
  readRuntimeMarkerForEntry,
  resolveServerRuntimeIdentity,
} from './runtime-marker.js';

const root = mkdtempSync(path.join(os.tmpdir(), 'hermit-runtime-marker-'));

test.after(() => {
  rmSync(root, { recursive: true, force: true });
});

function layout(name: string, marker?: unknown): { buildDir: string; entryPath: string } {
  const buildDir = path.join(root, name);
  mkdirSync(path.join(buildDir, 'server', 'src'), { recursive: true });
  if (marker !== undefined) {
    writeFileSync(
      path.join(buildDir, RUNTIME_MARKER_FILE),
      typeof marker === 'string' ? marker : JSON.stringify(marker),
    );
  }
  return { buildDir, entryPath: path.join(buildDir, 'server', 'src', 'index.ts') };
}

test('parse accepts a valid marker and rejects malformed values', () => {
  assert.deepEqual(parseRuntimeMarker({ format: 1, buildKey: 'abcdefgh1234' }), {
    format: 1,
    buildKey: 'abcdefgh1234',
  });
  assert.deepEqual(parseRuntimeMarker({ format: 1, buildKey: 'abcdefgh1234', builtAt: '2026-12-20T00:00:00.000Z' }), {
    format: 1,
    buildKey: 'abcdefgh1234',
    builtAt: '2026-12-20T00:00:00.000Z',
  });
  assert.equal(parseRuntimeMarker({ format: 2, buildKey: 'abcdefgh1234' }), null);
  assert.equal(parseRuntimeMarker({ format: 1, buildKey: 'short' }), null);
  assert.equal(parseRuntimeMarker({ format: 1, buildKey: 'bad key!' }), null);
  assert.equal(parseRuntimeMarker({ format: 1, buildKey: 'abcdefgh1234', builtAt: 'nope' }), null);
  assert.equal(parseRuntimeMarker(null), null);
  // Unknown extra fields are ignored and never surfaced.
  assert.deepEqual(parseRuntimeMarker({ format: 1, buildKey: 'abcdefgh1234', token: 'secret' }), {
    format: 1,
    buildKey: 'abcdefgh1234',
  });
});

test('marker beside the runtime build wins over inherited environment values', () => {
  const withBuiltAt = layout('with-built-at', {
    format: 1,
    buildKey: 'markerbuildkey1',
    builtAt: '2026-12-20T00:00:00.000Z',
  });
  assert.deepEqual(
    resolveServerRuntimeIdentity({
      entryPath: withBuiltAt.entryPath,
      env: { HERMIT_RUNTIME_BUILD_KEY: 'envbuildkey123', HERMIT_RUNTIME_BUILT_AT: '2026-01-01T00:00:00.000Z' },
    }),
    { runtimeBuildKey: 'markerbuildkey1', runtimeBuiltAt: '2026-12-20T00:00:00.000Z' },
  );

  // A marker that predates builtAt still wins wholesale: inherited env must not
  // attach a different build's timestamp to it.
  const markerOnly = layout('marker-only', { format: 1, buildKey: 'markerbuildkey2' });
  assert.deepEqual(
    resolveServerRuntimeIdentity({
      entryPath: markerOnly.entryPath,
      env: { HERMIT_RUNTIME_BUILD_KEY: 'envbuildkey123', HERMIT_RUNTIME_BUILT_AT: '2026-01-01T00:00:00.000Z' },
    }),
    { runtimeBuildKey: 'markerbuildkey2' },
  );
  assert.equal(readRuntimeMarkerForEntry(markerOnly.entryPath)?.buildKey, 'markerbuildkey2');
});

test('missing or corrupt marker falls back to valid env values only', () => {
  const plain = layout('plain');
  assert.deepEqual(resolveServerRuntimeIdentity({ entryPath: plain.entryPath, env: {} }), {});
  assert.deepEqual(
    resolveServerRuntimeIdentity({
      entryPath: plain.entryPath,
      env: { HERMIT_RUNTIME_BUILD_KEY: 'envbuildkey123', HERMIT_RUNTIME_BUILT_AT: '2026-01-01T00:00:00.000Z' },
    }),
    { runtimeBuildKey: 'envbuildkey123', runtimeBuiltAt: '2026-01-01T00:00:00.000Z' },
  );
  assert.deepEqual(
    resolveServerRuntimeIdentity({
      entryPath: plain.entryPath,
      env: { HERMIT_RUNTIME_BUILD_KEY: 'short', HERMIT_RUNTIME_BUILT_AT: 'not-a-date' },
    }),
    {},
  );

  const corrupt = layout('corrupt', '{not json');
  assert.deepEqual(resolveServerRuntimeIdentity({ entryPath: corrupt.entryPath, env: {} }), {});
  assert.equal(readRuntimeMarkerForEntry(corrupt.entryPath), null);

  const invalid = layout('invalid', { format: 1, buildKey: 'ok', builtAt: 'bad' });
  assert.deepEqual(resolveServerRuntimeIdentity({ entryPath: invalid.entryPath, env: {} }), {});
});

test('parse accepts additive identity fields and rejects malformed optional fields', () => {
  const full = {
    format: 1,
    buildKey: 'abcdefgh1234',
    builtAt: '2026-12-20T00:00:00.000Z',
    buildId: 'desktop@1.2.3',
    platform: 'darwin',
    arch: 'arm64',
    launcher: 'node',
    nodeKey: 'nodekey-12345678',
    nodeVersion: 'v26.13.0',
    futureField: { ignored: true },
  };
  assert.deepEqual(parseRuntimeMarker(full), {
    format: 1,
    buildKey: 'abcdefgh1234',
    builtAt: '2026-12-20T00:00:00.000Z',
    buildId: 'desktop@1.2.3',
    platform: 'darwin',
    arch: 'arm64',
    launcher: 'node',
    nodeKey: 'nodekey-12345678',
    nodeVersion: 'v26.13.0',
  });
  assert.equal(parseRuntimeMarker({ ...full, launcher: 'electron' })?.launcher, 'electron');
  assert.equal(parseRuntimeMarker({ ...full, launcher: 'bun' }), null);
  for (const field of ['buildId', 'platform', 'arch', 'nodeKey', 'nodeVersion'] as const) {
    assert.equal(parseRuntimeMarker({ ...full, [field]: '' }), null, `${field}=empty must reject`);
    assert.equal(parseRuntimeMarker({ ...full, [field]: 42 }), null, `${field}=number must reject`);
  }
});

test('resolveServerRuntimeIdentity adds marker fields and falls back to HERMIT_BUILD_ID', () => {
  const withAll = layout('all-fields', {
    format: 1,
    buildKey: 'markerallfields1',
    builtAt: '2026-12-20T03:04:05.000Z',
    buildId: 'desktop@2.0.0',
    platform: 'darwin',
    arch: 'arm64',
    launcher: 'node',
    nodeKey: 'nodekey-12345678',
    nodeVersion: 'v26.13.0',
  });
  assert.deepEqual(
    resolveServerRuntimeIdentity({
      entryPath: withAll.entryPath,
      env: { HERMIT_BUILD_ID: 'env-build', HERMIT_RUNTIME_BUILD_KEY: 'envbuildkey123' },
    }),
    {
      runtimeBuildKey: 'markerallfields1',
      runtimeBuiltAt: '2026-12-20T03:04:05.000Z',
      buildId: 'desktop@2.0.0',
      runtimePlatform: 'darwin',
      runtimeArch: 'arm64',
      runtimeLauncher: 'node',
      runtimeNodeKey: 'nodekey-12345678',
      runtimeNodeVersion: 'v26.13.0',
    },
  );

  // A marker without buildId keeps its own fields and borrows only HERMIT_BUILD_ID.
  const noBuildId = layout('marker-no-buildid', {
    format: 1,
    buildKey: 'markernobuildid',
    platform: 'linux',
    launcher: 'electron',
  });
  assert.deepEqual(
    resolveServerRuntimeIdentity({
      entryPath: noBuildId.entryPath,
      env: { HERMIT_BUILD_ID: 'env-build', HERMIT_RUNTIME_BUILD_KEY: 'envbuildkey123' },
    }),
    {
      runtimeBuildKey: 'markernobuildid',
      buildId: 'env-build',
      runtimePlatform: 'linux',
      runtimeLauncher: 'electron',
    },
  );

  // Without a marker the environment fallback still works, including buildId.
  const plain = layout('plain-buildid');
  assert.deepEqual(
    resolveServerRuntimeIdentity({
      entryPath: plain.entryPath,
      env: {
        HERMIT_BUILD_ID: 'env-build',
        HERMIT_RUNTIME_BUILD_KEY: 'envbuildkey123',
        HERMIT_RUNTIME_BUILT_AT: '2026-01-01T00:00:00.000Z',
      },
    }),
    {
      runtimeBuildKey: 'envbuildkey123',
      runtimeBuiltAt: '2026-01-01T00:00:00.000Z',
      buildId: 'env-build',
    },
  );

  // A malformed optional marker field invalidates the whole marker.
  const malformed = layout('malformed-optional', { format: 1, buildKey: 'okbuildkey01', launcher: 'bun' });
  assert.deepEqual(
    resolveServerRuntimeIdentity({
      entryPath: malformed.entryPath,
      env: { HERMIT_RUNTIME_BUILD_KEY: 'envbuildkey123' },
    }),
    { runtimeBuildKey: 'envbuildkey123' },
  );
});

function roleLayoutMarker(
  name: string,
  marker?: unknown,
): { roleDir: string; roleEntry: string; legacyStyleEntry: string } {
  const roleDir = path.join(root, name);
  mkdirSync(path.join(roleDir, 'server', 'src', 'roles'), { recursive: true });
  if (marker !== undefined) {
    writeFileSync(
      path.join(roleDir, RUNTIME_MARKER_FILE),
      typeof marker === 'string' ? marker : JSON.stringify(marker),
    );
  }
  return {
    roleDir,
    roleEntry: path.join(roleDir, 'server', 'src', 'roles', 'api-main.ts'),
    legacyStyleEntry: path.join(roleDir, 'server', 'src', 'index.ts'),
  };
}

const ROLE_MARKER = {
  format: 1,
  role: 'api',
  apiBuildKey: 'apiBuildKey000000000001',
  depsKey: 'depsKey000000000000001',
  nodeKey: 'node-v26.13.0-darwin-arm64',
  buildId: 'desktop@0.2.4',
  appVersion: '0.2.4',
  builtAt: '2026-01-02T00:00:00.000Z',
  releaseBuildKey: 'releaseBuildKey0000001',
  platform: 'darwin',
  arch: 'arm64',
};

test('role entries resolve the role marker three levels up and map runtimeBuildKey to releaseBuildKey', () => {
  const role = roleLayoutMarker('role-api', ROLE_MARKER);
  assert.deepEqual(readRoleRuntimeMarker(role.roleDir), ROLE_MARKER);
  assert.equal(readRoleRuntimeMarker(role.roleDir, 'runner'), null);
  assert.equal(readEntryRuntimeMarker(role.roleEntry)?.kind, 'role');
  assert.equal(readRuntimeMarkerForEntry(role.roleEntry), null, 'legacy-only reader ignores role markers');

  const expectedIdentity = {
    runtimeBuildKey: 'releaseBuildKey0000001',
    runtimeBuiltAt: '2026-01-02T00:00:00.000Z',
    buildId: 'desktop@0.2.4',
    runtimePlatform: 'darwin',
    runtimeArch: 'arm64',
    runtimeNodeKey: 'node-v26.13.0-darwin-arm64',
  };
  for (const entryPath of [role.roleEntry, role.legacyStyleEntry]) {
    const identity = resolveServerRuntimeIdentity({
      entryPath,
      env: { HERMIT_RUNTIME_BUILD_KEY: 'envbuildkey123', HERMIT_BUILD_ID: 'env-build' },
    });
    assert.deepEqual(identity, expectedIdentity);
    assert.notEqual(identity.runtimeBuildKey, ROLE_MARKER.apiBuildKey, 'apiBuildKey is never the runtime key');
  }
});

test('corrupt or mismatched role markers are rejected and legacy markers beside role entries still resolve', () => {
  const corrupt = roleLayoutMarker('role-corrupt', '{not json');
  assert.equal(readRoleRuntimeMarker(corrupt.roleDir), null);
  assert.equal(readEntryRuntimeMarker(corrupt.roleEntry), null);
  assert.deepEqual(
    resolveServerRuntimeIdentity({ entryPath: corrupt.roleEntry, env: { HERMIT_RUNTIME_BUILD_KEY: 'envbuildkey123' } }),
    { runtimeBuildKey: 'envbuildkey123' },
  );

  const webRole = roleLayoutMarker('role-web-marker', {
    ...ROLE_MARKER,
    role: 'web',
    webBuildKey: 'webBuildKey000000000001',
  });
  assert.equal(readRoleRuntimeMarker(webRole.roleDir, 'api'), null);

  const legacyRoleDir = roleLayoutMarker('role-legacy-marker', {
    format: 1,
    buildKey: 'legacymarkerkey1',
    builtAt: '2026-12-20T00:00:00.000Z',
  });
  assert.equal(readEntryRuntimeMarker(legacyRoleDir.roleEntry)?.kind, 'legacy');
  assert.equal(readRuntimeMarkerForEntry(legacyRoleDir.roleEntry)?.buildKey, 'legacymarkerkey1');
  assert.deepEqual(resolveServerRuntimeIdentity({ entryPath: legacyRoleDir.roleEntry, env: {} }), {
    runtimeBuildKey: 'legacymarkerkey1',
    runtimeBuiltAt: '2026-12-20T00:00:00.000Z',
  });
});
