import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as ts from 'typescript';
import * as runtimeManifest from '../../packages/runtime/src/manifest.ts';
import * as runtimeRuntime from '../../packages/runtime/src/runtime.ts';

const BASE_FILES: ReadonlyArray<[string, string]> = [
  ['server/src/index.ts', 'export const index = 1;\n'],
  ['server/src/entry-plan.ts', 'export const entryPlan = 1;\n'],
  ['server/src/server-boot.ts', 'export const boot = 1;\n'],
  ['server/src/config.ts', 'export const config = 1;\n'],
  ['server/src/http/api.ts', 'export const api = 1;\n'],
  ['server/src/supervisor/main.ts', 'export const supervisor = 1;\n'],
  ['server/src/runner/startup.ts', 'export const runner = 1;\n'],
  ['server/src/roles/api-main.ts', 'export const apiMain = 1;\n'],
  ['server/src/roles/runner-main.ts', 'export const runnerMain = 1;\n'],
  ['server/package.json', '{"name":"@hermit/server"}\n'],
  ['server/node_modules/dep/index.js', 'export const dep = 1;\n'],
  ['server/node_modules/@hermit/web-shell/src/index.ts', 'export const shell = 1;\n'],
  ['web/dist/index.html', '<!doctype html><title>Hermit</title>\n'],
  ['VERSION', '0.2.4\n'],
];

const LINK_PATH = 'server/node_modules/link.js';
const LINK_TARGET = 'dep/index.js';
const PLAIN_OPTIONS = {
  targetPlatform: 'darwin',
  targetArch: 'arm64',
  builtAt: '2026-12-20T00:00:00.000Z',
  version: '0.2.4',
} as const;
const NODE_OPTIONS = {
  targetPlatform: 'darwin',
  targetArch: 'arm64',
  version: '0.2.4',
  nodeKey: 'node-26.13.0-darwin-arm64',
  nodeVersion: '26.13.0',
} as const;

const GOLDEN_PLAIN_JSON =
  '{"format":1,"depsKey":"ca7f270982f922b1a013d06e","buildKey":"5bb6ca40dc825d0c75c7ccb6","builtAt":"2026-12-20T00:00:00.000Z","version":"0.2.4"}';
const GOLDEN_NODE_DEPS_KEY = 'ca7f270982f922b1a013d06e';
const GOLDEN_NODE_BUILD_KEY = 'b201bc740dded23a11c070cb';
const GOLDEN_FALLBACK_JSON = '{"format":1,"depsKey":"66e1ea0bab9017390f93d2f0","buildKey":"cf33631d6d373de89d2da86e"}';

function tempDir(name: string): string {
  return mkdtempSync(path.join(os.tmpdir(), `hermit-runtime-keys-${name}-`));
}

function writeStageFile(root: string, rel: string, content: string, mode = 0o644): void {
  const file = path.join(root, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  chmodSync(file, mode);
}

function createStage(
  root: string,
  options: {
    files?: ReadonlyArray<[string, string]>;
    link?: boolean;
    linkFirst?: boolean;
    absoluteLink?: boolean;
  } = {},
): void {
  mkdirSync(root, { recursive: true });
  const writeLink = (): void => {
    const target = options.absoluteLink ? path.join(root, 'server/node_modules/dep/index.js') : LINK_TARGET;
    mkdirSync(path.dirname(path.join(root, LINK_PATH)), { recursive: true });
    symlinkSync(target, path.join(root, LINK_PATH));
  };
  if (options.linkFirst) writeLink();
  for (const [rel, content] of options.files ?? BASE_FILES) writeStageFile(root, rel, content);
  if (options.link !== false && !options.linkFirst) writeLink();
}

function withStage(name: string, run: (root: string) => void, options: Parameters<typeof createStage>[1] = {}): void {
  const dir = tempDir(name);
  try {
    const root = path.join(dir, 'stage');
    createStage(root, options);
    run(root);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function pinMtimes(root: string): void {
  const when = new Date('2026-01-01T00:00:00.000Z');
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(full);
      else utimesSync(full, when, when);
    }
  };
  visit(root);
}

function roleKeysFor(root: string, nodeOptions = false): runtimeManifest.RoleBuildKeys {
  const manifest = runtimeManifest.stageManifest({
    stageRoot: root,
    ...(nodeOptions ? NODE_OPTIONS : PLAIN_OPTIONS),
    roleLayout: true,
  });
  assert.ok(manifest.roleKeys, 'roleKeys must be present when F4a is on');
  return manifest.roleKeys;
}

function assertKeyDelta(
  base: runtimeManifest.RoleBuildKeys,
  next: runtimeManifest.RoleBuildKeys,
  changed: ReadonlyArray<keyof runtimeManifest.RoleBuildKeys>,
  unchanged: ReadonlyArray<keyof runtimeManifest.RoleBuildKeys>,
  label: string,
): void {
  for (const key of changed) {
    assert.notEqual(next[key], base[key], `${label}: ${key} should change`);
  }
  for (const key of unchanged) {
    assert.equal(next[key], base[key], `${label}: ${key} should not change`);
  }
}

test('F4a off keeps the legacy stage manifest output byte-for-byte', () => {
  withStage('golden-plain', (root) => {
    const plain = runtimeManifest.stageManifest({ stageRoot: root, ...PLAIN_OPTIONS });
    assert.equal(JSON.stringify(plain), GOLDEN_PLAIN_JSON);
    assert.equal('roleKeys' in plain, false);
    assert.deepEqual(runtimeManifest.stageManifest({ stageRoot: root, ...PLAIN_OPTIONS, roleLayout: false }), plain);
  });
  withStage('golden-node', (root) => {
    const node = runtimeManifest.stageManifest({ stageRoot: root, ...NODE_OPTIONS });
    assert.deepEqual(node, {
      format: 1,
      depsKey: GOLDEN_NODE_DEPS_KEY,
      buildKey: GOLDEN_NODE_BUILD_KEY,
      version: '0.2.4',
      launcher: 'node',
      nodeKey: 'node-26.13.0-darwin-arm64',
      nodeVersion: '26.13.0',
    });
    assert.equal('roleKeys' in node, false);
  });
});

test('fallback manifest golden stays byte-for-byte identical', () => {
  withStage('golden-fallback', (root) => {
    pinMtimes(root);
    const fallback = runtimeManifest.resolveStageManifest(root, 'darwin', 'arm64');
    assert.equal(JSON.stringify(fallback), GOLDEN_FALLBACK_JSON);
  });
});

test('F4a on returns role keys; releaseBuildKey equals the legacy buildKey', () => {
  withStage('role-keys', (root) => {
    const plain = runtimeManifest.stageManifest({ stageRoot: root, ...PLAIN_OPTIONS, roleLayout: true });
    assert.ok(plain.roleKeys);
    assert.equal(plain.roleKeys.releaseBuildKey, plain.buildKey);
    assert.equal(plain.buildKey, JSON.parse(GOLDEN_PLAIN_JSON).buildKey);
    for (const key of Object.values(plain.roleKeys)) {
      assert.match(key, runtimeManifest.KEY_PATTERN);
      assert.equal(key.length, 24);
    }
    const legacyForm = runtimeManifest.stageManifest({ stageRoot: root, ...PLAIN_OPTIONS });
    assert.equal(plain.buildKey, legacyForm.buildKey);
    assert.equal(plain.depsKey, legacyForm.depsKey);
    assert.equal(plain.builtAt, legacyForm.builtAt);
    assert.equal(plain.version, legacyForm.version);

    const node = runtimeManifest.stageManifest({ stageRoot: root, ...NODE_OPTIONS, roleLayout: true });
    assert.ok(node.roleKeys);
    assert.equal(node.roleKeys.releaseBuildKey, node.buildKey);
    assert.equal(node.buildKey, GOLDEN_NODE_BUILD_KEY);
  });
});

test('role key change matrix: each input changes only the roles that consume it', () => {
  let base!: runtimeManifest.RoleBuildKeys;
  withStage('matrix-base', (root) => {
    base = roleKeysFor(root);
    assert.equal(base.releaseBuildKey, JSON.parse(GOLDEN_PLAIN_JSON).buildKey);
  });

  const rows: Array<{
    name: string;
    mutate?: (root: string) => void;
    options?: { builtAt?: string; version?: string; nodeKey?: string; nodeVersion?: string };
    changed: ReadonlyArray<keyof runtimeManifest.RoleBuildKeys>;
    unchanged: ReadonlyArray<keyof runtimeManifest.RoleBuildKeys>;
  }> = [
    {
      name: 'frontend',
      mutate: (root) => writeStageFile(root, 'web/dist/index.html', '<!doctype html><title>Hermit 2</title>\n'),
      changed: ['webBuildKey', 'releaseBuildKey'],
      unchanged: ['supervisorBuildKey', 'apiBuildKey', 'runnerBuildKey'],
    },
    {
      name: 'api',
      mutate: (root) => writeStageFile(root, 'server/src/http/api.ts', 'export const api = 2;\n'),
      changed: ['apiBuildKey', 'releaseBuildKey'],
      unchanged: ['supervisorBuildKey', 'webBuildKey', 'runnerBuildKey'],
    },
    {
      name: 'supervisor',
      mutate: (root) => writeStageFile(root, 'server/src/supervisor/main.ts', 'export const supervisor = 2;\n'),
      changed: ['supervisorBuildKey', 'releaseBuildKey'],
      unchanged: ['apiBuildKey', 'webBuildKey', 'runnerBuildKey'],
    },
    {
      name: 'runner-main',
      mutate: (root) => writeStageFile(root, 'server/src/roles/runner-main.ts', 'export const runnerMain = 2;\n'),
      changed: ['runnerBuildKey', 'releaseBuildKey'],
      unchanged: ['supervisorBuildKey', 'apiBuildKey', 'webBuildKey'],
    },
    {
      name: 'shared',
      mutate: (root) => writeStageFile(root, 'server/src/config.ts', 'export const config = 2;\n'),
      changed: ['supervisorBuildKey', 'apiBuildKey', 'runnerBuildKey', 'releaseBuildKey'],
      unchanged: ['webBuildKey'],
    },
    {
      name: 'deps',
      mutate: (root) => writeStageFile(root, 'server/node_modules/dep/index.js', 'export const dep = 2;\n'),
      changed: ['supervisorBuildKey', 'apiBuildKey', 'runnerBuildKey', 'releaseBuildKey'],
      unchanged: ['webBuildKey'],
    },
    {
      name: 'nodeKey',
      options: { nodeKey: 'node-26.14.0-darwin-arm64', nodeVersion: '26.14.0' },
      changed: ['supervisorBuildKey', 'apiBuildKey', 'runnerBuildKey', 'releaseBuildKey'],
      unchanged: ['webBuildKey'],
    },
    {
      name: 'builtAt/version/mtime',
      mutate: (root) => {
        const when = new Date('2025-05-05T05:05:05.000Z');
        utimesSync(path.join(root, 'server/src/index.ts'), when, when);
        utimesSync(path.join(root, 'web/dist/index.html'), when, when);
        utimesSync(path.join(root, 'server/node_modules/dep/index.js'), when, when);
      },
      options: { builtAt: '2027-01-01T01:01:01.000Z', version: '0.2.5' },
      changed: [],
      unchanged: ['supervisorBuildKey', 'apiBuildKey', 'webBuildKey', 'runnerBuildKey', 'releaseBuildKey'],
    },
    {
      name: 'unimported top-level entry only affects the release key',
      mutate: (root) => writeStageFile(root, 'misc/note.txt', 'hello\n'),
      changed: ['releaseBuildKey'],
      unchanged: ['supervisorBuildKey', 'apiBuildKey', 'webBuildKey', 'runnerBuildKey'],
    },
    {
      name: 'staged web-shell feeds web key',
      mutate: (root) =>
        writeStageFile(root, 'server/node_modules/@hermit/web-shell/src/index.ts', 'export const shell = 2;\n'),
      changed: ['webBuildKey', 'supervisorBuildKey', 'apiBuildKey', 'runnerBuildKey', 'releaseBuildKey'],
      unchanged: [],
    },
  ];

  for (const row of rows) {
    withStage(`matrix-${row.name.replace(/[^a-z0-9]+/gi, '-')}`, (root) => {
      row.mutate?.(root);
      const merged = { ...PLAIN_OPTIONS, ...row.options };
      const manifest = runtimeManifest.stageManifest({ stageRoot: root, ...merged, roleLayout: true });
      assert.ok(manifest.roleKeys);
      const keys = manifest.roleKeys;
      if (row.name === 'nodeKey') {
        assert.equal(manifest.depsKey, JSON.parse(GOLDEN_PLAIN_JSON).depsKey);
      }
      assert.equal(keys.releaseBuildKey, manifest.buildKey);
      assertKeyDelta(base, keys, row.changed, row.unchanged, row.name);
    });
  }
});

test('role key computation is deterministic across repeated calls and creation orders', () => {
  const dirs: string[] = [];
  try {
    const baseDir = path.join(tempDir('determinism-base'), 'stage');
    const baseRoot = baseDir;
    createStage(baseRoot);
    dirs.push(path.dirname(baseRoot));
    const base = roleKeysFor(baseRoot);
    const baseNode = roleKeysFor(baseRoot, true);

    for (let index = 0; index < 20; index += 1) {
      assert.deepEqual(roleKeysFor(baseRoot), base);
      assert.deepEqual(roleKeysFor(baseRoot, true), baseNode);
    }

    for (let index = 0; index < 24; index += 1) {
      const dir = tempDir(`determinism-order-${index}`);
      dirs.push(dir);
      const root = path.join(dir, 'stage');
      const shift = index % BASE_FILES.length;
      let files = [...BASE_FILES.slice(shift), ...BASE_FILES.slice(0, shift)];
      if (index % 2 === 1) files = files.reverse();
      createStage(root, { files, linkFirst: index % 3 === 0 });
      assert.deepEqual(roleKeysFor(root), base, `creation order variant ${index}`);
      assert.deepEqual(roleKeysFor(root, true), baseNode, `creation order variant ${index} (node)`);
    }
  } finally {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  }
});

test('role keys normalize cross-platform paths and internal absolute symlinks', () => {
  const winTarget = runtimeManifest.normalizedLinkTarget(
    'C:\\stage',
    'C:\\stage\\server\\node_modules\\link.js',
    'C:\\stage\\server\\node_modules\\dep\\index.js',
    path.win32,
  );
  assert.equal(winTarget, '@server/node_modules/dep/index.js');
  assert.equal(
    runtimeManifest.normalizedLinkTarget(
      'C:\\stage',
      'C:\\stage\\server\\node_modules\\link.js',
      'dep/index.js',
      path.win32,
    ),
    '@server/node_modules/dep/index.js',
  );
  assert.equal(runtimeManifest.classifyRolePath('server\\src\\supervisor\\main.ts'), 'supervisor');
  assert.equal(runtimeManifest.classifyRolePath('web\\dist\\index.html'), 'web');

  let keysA!: runtimeManifest.RoleBuildKeys;
  let keysB!: runtimeManifest.RoleBuildKeys;
  let externalA!: runtimeManifest.RoleBuildKeys;
  withStage('abs-link-a', (root) => {
    symlinkSync(
      path.join(root, 'server/node_modules/dep/index.js'),
      path.join(root, 'server/node_modules/absolute-link.js'),
    );
    keysA = roleKeysFor(root);
    const relinked = path.join(path.dirname(root), 'other-root');
    createStage(relinked);
    symlinkSync(
      path.join(relinked, 'server/node_modules/dep/index.js'),
      path.join(relinked, 'server/node_modules/absolute-link.js'),
    );
    keysB = roleKeysFor(relinked);
    assert.deepEqual(keysA, keysB);

    symlinkSync('/opt/hermit/external.js', path.join(root, 'server/node_modules/external-link.js'));
    externalA = roleKeysFor(root);
    assert.notDeepEqual(externalA, keysA);
  });
  withStage('abs-link-b', (root) => {
    symlinkSync(
      path.join(root, 'server/node_modules/dep/index.js'),
      path.join(root, 'server/node_modules/absolute-link.js'),
    );
    symlinkSync('/opt/hermit/external.js', path.join(root, 'server/node_modules/external-link.js'));
    const keysBWithExternal = roleKeysFor(root);
    assert.deepEqual(keysBWithExternal, externalA);
  });
});

test('readStageManifest validates roleKeys and preserves the legacy shape', () => {
  withStage('manifest-read', (root) => {
    const legacy = runtimeManifest.stageManifest({ stageRoot: root, ...PLAIN_OPTIONS });
    writeStageFile(root, runtimeManifest.STAGE_MANIFEST_FILE, JSON.stringify(legacy));
    assert.deepEqual(runtimeManifest.readStageManifest(root), legacy);

    const withRoles = runtimeManifest.stageManifest({ stageRoot: root, ...PLAIN_OPTIONS, roleLayout: true });
    writeStageFile(root, runtimeManifest.STAGE_MANIFEST_FILE, JSON.stringify(withRoles));
    assert.deepEqual(runtimeManifest.readStageManifest(root), withRoles);

    assert.ok(withRoles.roleKeys);
    const badRelease = { ...withRoles, roleKeys: { ...withRoles.roleKeys, releaseBuildKey: 'otherkey00000001' } };
    writeStageFile(root, runtimeManifest.STAGE_MANIFEST_FILE, JSON.stringify(badRelease));
    assert.equal(runtimeManifest.readStageManifest(root), null);

    const missingKey = { ...withRoles, roleKeys: { ...withRoles.roleKeys, apiBuildKey: undefined } };
    writeStageFile(root, runtimeManifest.STAGE_MANIFEST_FILE, JSON.stringify(missingKey));
    assert.equal(runtimeManifest.readStageManifest(root), null);

    const shortKey = { ...withRoles, roleKeys: { ...withRoles.roleKeys, webBuildKey: 'short' } };
    writeStageFile(root, runtimeManifest.STAGE_MANIFEST_FILE, JSON.stringify(shortKey));
    assert.equal(runtimeManifest.readStageManifest(root), null);
  });
});

const LEGACY_MARKER = {
  format: 1,
  buildKey: 'legacybuildkey000001',
  depsKey: 'legacydeps0000000001',
};

const RELEASE_KEY = 'releasekey00000000001';
const API_KEY = 'apibuildkey000000001';
const WEB_KEY = 'webuildkey00000000001';
const RUNNER_KEY = 'runnerbuildkey000001';
const SUPERVISOR_KEY = 'supervisorkey00000001';
const DEPS_KEY = 'depsbuildkey0000000001';
const ROLE_NODE_VERSION = '26.13.0';
const NODE_KEY = `node-${ROLE_NODE_VERSION}-darwin-arm64`;

const API_MARKER = {
  format: 1,
  role: 'api',
  apiBuildKey: API_KEY,
  depsKey: DEPS_KEY,
  nodeKey: NODE_KEY,
  nodeVersion: ROLE_NODE_VERSION,
  buildId: 'desktop@0.2.4',
  appVersion: '0.2.4',
  builtAt: '2026-12-20T00:00:00.000Z',
  releaseBuildKey: RELEASE_KEY,
  platform: 'darwin',
  arch: 'arm64',
};
const RUNNER_MARKER = {
  format: 1,
  role: 'runner',
  runnerBuildKey: RUNNER_KEY,
  depsKey: DEPS_KEY,
  nodeKey: NODE_KEY,
  nodeVersion: ROLE_NODE_VERSION,
  buildId: 'desktop@0.2.4',
  appVersion: '0.2.4',
  builtAt: '2026-12-20T00:00:00.000Z',
  releaseBuildKey: RELEASE_KEY,
  platform: 'darwin',
  arch: 'arm64',
};
const WEB_MARKER = {
  format: 1,
  role: 'web',
  webBuildKey: WEB_KEY,
  buildId: 'desktop@0.2.4',
  appVersion: '0.2.4',
  builtAt: '2026-12-20T00:00:00.000Z',
  releaseBuildKey: RELEASE_KEY,
};
const WEB_FULL_MARKER = {
  ...WEB_MARKER,
  platform: 'darwin',
  arch: 'arm64',
};

test('parseRuntimeMarker keeps legacy markers and parses role markers', () => {
  assert.deepEqual(runtimeManifest.parseRuntimeMarker(LEGACY_MARKER), LEGACY_MARKER);
  assert.deepEqual(runtimeManifest.parseRuntimeMarker({ ...LEGACY_MARKER, token: 'ignored' }), LEGACY_MARKER);
  const parsedLegacy = runtimeManifest.parseRuntimeMarker(LEGACY_MARKER);
  assert.ok(parsedLegacy);
  assert.equal(runtimeManifest.isLegacyRuntimeMarker(parsedLegacy), true);
  assert.equal(runtimeManifest.isRoleRuntimeMarker(parsedLegacy), false);

  assert.deepEqual(runtimeManifest.parseRuntimeMarker(API_MARKER), API_MARKER);
  assert.deepEqual(runtimeManifest.parseRuntimeMarker(RUNNER_MARKER), RUNNER_MARKER);
  assert.deepEqual(runtimeManifest.parseRuntimeMarker(WEB_MARKER), WEB_MARKER);
  assert.deepEqual(runtimeManifest.parseRuntimeMarker(WEB_FULL_MARKER), WEB_FULL_MARKER);
  assert.deepEqual(runtimeManifest.parseRuntimeMarker({ ...API_MARKER, token: 'ignored' }), API_MARKER);

  const parsedApi = runtimeManifest.parseRuntimeMarker(API_MARKER);
  assert.ok(parsedApi);
  assert.equal(runtimeManifest.isLegacyRuntimeMarker(parsedApi), false);
  assert.equal(runtimeManifest.isRoleRuntimeMarker(parsedApi), true);

  assert.deepEqual(runtimeManifest.parseRoleMarker(API_MARKER, 'api'), API_MARKER);
  assert.deepEqual(runtimeManifest.parseRoleMarker(RUNNER_MARKER, 'runner'), RUNNER_MARKER);
  assert.deepEqual(runtimeManifest.parseRoleMarker(WEB_MARKER, 'web'), WEB_MARKER);
  assert.equal(runtimeManifest.parseRoleMarker(API_MARKER, 'runner'), null);
  assert.equal(runtimeManifest.parseRoleMarker(API_MARKER, 'web'), null);
  assert.equal(runtimeManifest.parseRoleMarker(WEB_MARKER, 'api'), null);
  assert.equal(runtimeManifest.parseRoleMarker(LEGACY_MARKER, 'api'), null);
});

test('parseRuntimeMarker rejects malformed role markers', () => {
  for (const field of [
    'role',
    'apiBuildKey',
    'depsKey',
    'nodeKey',
    'buildId',
    'appVersion',
    'builtAt',
    'releaseBuildKey',
    'platform',
    'arch',
  ]) {
    const missing: Record<string, unknown> = { ...API_MARKER };
    delete missing[field];
    assert.equal(runtimeManifest.parseRuntimeMarker(missing), null, `api missing ${field}`);
  }
  for (const field of [
    'role',
    'runnerBuildKey',
    'depsKey',
    'nodeKey',
    'buildId',
    'appVersion',
    'builtAt',
    'releaseBuildKey',
    'platform',
    'arch',
  ]) {
    const missing: Record<string, unknown> = { ...RUNNER_MARKER };
    delete missing[field];
    assert.equal(runtimeManifest.parseRuntimeMarker(missing), null, `runner missing ${field}`);
  }
  for (const field of ['role', 'webBuildKey', 'buildId', 'appVersion', 'builtAt', 'releaseBuildKey']) {
    const missing: Record<string, unknown> = { ...WEB_MARKER };
    delete missing[field];
    assert.equal(runtimeManifest.parseRuntimeMarker(missing), null, `web missing ${field}`);
  }

  assert.equal(runtimeManifest.parseRuntimeMarker({ ...API_MARKER, role: 'supervisor' }), null);
  assert.equal(runtimeManifest.parseRuntimeMarker({ ...API_MARKER, apiBuildKey: 'short' }), null);
  assert.equal(runtimeManifest.parseRuntimeMarker({ ...API_MARKER, apiBuildKey: 'bad key!' }), null);
  assert.equal(runtimeManifest.parseRuntimeMarker({ ...API_MARKER, buildId: '' }), null);
  assert.equal(runtimeManifest.parseRuntimeMarker({ ...API_MARKER, appVersion: 42 }), null);
  assert.equal(runtimeManifest.parseRuntimeMarker({ ...API_MARKER, builtAt: 'nope' }), null);
  assert.equal(runtimeManifest.parseRuntimeMarker({ ...API_MARKER, releaseBuildKey: 'short' }), null);
  assert.equal(runtimeManifest.parseRuntimeMarker({ ...API_MARKER, nodeVersion: '26.14.0' }), null);
  assert.equal(runtimeManifest.parseRuntimeMarker({ ...API_MARKER, nodeVersion: 'v26.13.0' }), null);
  assert.equal(runtimeManifest.parseRuntimeMarker({ ...API_MARKER, platform: 'dar win' }), null);
  assert.equal(runtimeManifest.parseRuntimeMarker({ ...API_MARKER, arch: 'arm 64' }), null);
  assert.equal(runtimeManifest.parseRuntimeMarker({ ...API_MARKER, format: 2 }), null);
  assert.equal(runtimeManifest.parseRuntimeMarker({ ...API_MARKER, role: 'web' }), null);

  assert.equal(runtimeManifest.parseRuntimeMarker({ ...RUNNER_MARKER, runnerBuildKey: 'bad key!' }), null);
  assert.equal(runtimeManifest.parseRuntimeMarker({ ...RUNNER_MARKER, depsKey: 'short' }), null);

  assert.equal(runtimeManifest.parseRuntimeMarker({ ...WEB_MARKER, webBuildKey: 'bad key!' }), null);
  assert.equal(runtimeManifest.parseRuntimeMarker({ ...WEB_MARKER, platform: 'dar win' }), null);
  assert.equal(runtimeManifest.parseRuntimeMarker({ ...WEB_MARKER, arch: 42 }), null);
  // Unknown additive fields on web markers are ignored, not retained.
  assert.deepEqual(
    runtimeManifest.parseRuntimeMarker({ ...WEB_MARKER, depsKey: 'short', nodeKey: 'ignored' }),
    WEB_MARKER,
  );
  assert.equal(runtimeManifest.parseRuntimeMarker({ ...LEGACY_MARKER, role: 'api' }), null);

  // A legacy marker without buildKey/depsKey cannot smuggle in a role.
  assert.equal(runtimeManifest.parseRuntimeMarker({ role: 'api' }), null);
  assert.equal(runtimeManifest.parseRuntimeMarker(null), null);
  assert.equal(runtimeManifest.parseRuntimeMarker([]), null);
});

test('readRuntimeMarker reads legacy and role markers from disk', () => {
  const dir = tempDir('read-marker');
  try {
    writeStageFile(dir, runtimeManifest.RUNTIME_MARKER_FILE, JSON.stringify(LEGACY_MARKER));
    assert.deepEqual(runtimeManifest.readRuntimeMarker(dir), LEGACY_MARKER);
    writeStageFile(dir, runtimeManifest.RUNTIME_MARKER_FILE, JSON.stringify(API_MARKER));
    assert.deepEqual(runtimeManifest.readRuntimeMarker(dir), API_MARKER);
    writeStageFile(dir, runtimeManifest.RUNTIME_MARKER_FILE, JSON.stringify({ ...API_MARKER, role: 'bogus' }));
    assert.equal(runtimeManifest.readRuntimeMarker(dir), null);
    writeStageFile(dir, runtimeManifest.RUNTIME_MARKER_FILE, '{not json');
    assert.equal(runtimeManifest.readRuntimeMarker(dir), null);
    assert.equal(runtimeManifest.readRuntimeMarker(path.join(dir, 'missing')), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function releaseManifestValue(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const buildId = 'desktop@0.2.4';
  const platform = 'darwin';
  const arch = 'arm64';
  return {
    version: 1,
    releaseBuildKey: RELEASE_KEY,
    buildId,
    appVersion: '0.2.4',
    builtAt: '2026-12-20T00:00:00.000Z',
    platform,
    arch,
    supervisorBuildKey: SUPERVISOR_KEY,
    apiBuildKey: API_KEY,
    webBuildKey: WEB_KEY,
    runnerBuildKey: RUNNER_KEY,
    dirs: {
      api: `api/${runtimeManifest.apiDirName(buildId, platform, arch, API_KEY, RELEASE_KEY)}`,
      web: `web/${runtimeManifest.webDirName(WEB_KEY)}`,
      runner: `runner/${runtimeManifest.runnerDirName(buildId, platform, arch, RUNNER_KEY)}`,
    },
    depsKey: DEPS_KEY,
    nodeKey: NODE_KEY,
    ...overrides,
  };
}

test('parseReleaseManifest accepts valid manifests and rejects inconsistent dirs/fields', () => {
  const release = releaseManifestValue();
  assert.deepEqual(runtimeManifest.parseReleaseManifest(release), release);
  const expectedDirName = runtimeManifest.releaseDirName('desktop@0.2.4', 'darwin', 'arm64', RELEASE_KEY);
  assert.deepEqual(runtimeManifest.parseReleaseManifest(release, { expectedDirName }), release);
  assert.equal(runtimeManifest.parseReleaseManifest(release, { expectedDirName: 'other-dir' }), null);

  const withoutRunner = releaseManifestValue({
    dirs: { ...(release.dirs as Record<string, unknown>), runner: null },
  });
  assert.deepEqual(runtimeManifest.parseReleaseManifest(withoutRunner), withoutRunner);

  assert.equal(runtimeManifest.parseReleaseManifest({ ...release, version: 2 }), null);
  assert.equal(runtimeManifest.parseReleaseManifest({ ...release, token: 'ignored' })?.buildId, 'desktop@0.2.4');

  for (const field of [
    'version',
    'releaseBuildKey',
    'buildId',
    'appVersion',
    'builtAt',
    'platform',
    'arch',
    'supervisorBuildKey',
    'apiBuildKey',
    'webBuildKey',
    'runnerBuildKey',
    'dirs',
    'depsKey',
    'nodeKey',
  ]) {
    const missing: Record<string, unknown> = { ...release };
    delete missing[field];
    assert.equal(runtimeManifest.parseReleaseManifest(missing), null, `release missing ${field}`);
  }

  const dirs = release.dirs as Record<string, unknown>;
  assert.equal(runtimeManifest.parseReleaseManifest({ ...release, dirs: 'nope' }), null);
  assert.equal(runtimeManifest.parseReleaseManifest({ ...release, dirs: { ...dirs, api: 'api/../escape' } }), null);
  assert.equal(runtimeManifest.parseReleaseManifest({ ...release, dirs: { ...dirs, api: '/api/absolute' } }), null);
  assert.equal(
    runtimeManifest.parseReleaseManifest({
      ...release,
      dirs: {
        ...dirs,
        api: `api/${runtimeManifest.apiDirName('desktop@0.2.4', 'darwin', 'arm64', RUNNER_KEY, RELEASE_KEY)}`,
      },
    }),
    null,
  );
  assert.equal(
    runtimeManifest.parseReleaseManifest({
      ...release,
      dirs: {
        ...dirs,
        web: `web/${runtimeManifest.webDirName(API_KEY)}`,
      },
    }),
    null,
  );
  assert.equal(runtimeManifest.parseReleaseManifest({ ...release, dirs: { ...dirs, web: 'web/../web' } }), null);
  assert.equal(
    runtimeManifest.parseReleaseManifest({
      ...release,
      dirs: { ...dirs, runner: 'runner/other-dir' },
    }),
    null,
  );
  assert.equal(runtimeManifest.parseReleaseManifest({ ...release, dirs: { ...dirs, runner: 42 } }), null);

  assert.equal(runtimeManifest.parseReleaseManifest({ ...release, releaseBuildKey: 'short' }), null);
  assert.equal(runtimeManifest.parseReleaseManifest({ ...release, supervisorBuildKey: 'bad key!' }), null);
  assert.equal(runtimeManifest.parseReleaseManifest({ ...release, apiBuildKey: 'short' }), null);
  assert.equal(runtimeManifest.parseReleaseManifest({ ...release, webBuildKey: 'short' }), null);
  assert.equal(runtimeManifest.parseReleaseManifest({ ...release, runnerBuildKey: 'short' }), null);
  assert.equal(runtimeManifest.parseReleaseManifest({ ...release, depsKey: 'short' }), null);
  assert.equal(runtimeManifest.parseReleaseManifest({ ...release, buildId: '' }), null);
  assert.equal(runtimeManifest.parseReleaseManifest({ ...release, appVersion: '' }), null);
  assert.equal(runtimeManifest.parseReleaseManifest({ ...release, builtAt: 'not-a-date' }), null);
  assert.equal(runtimeManifest.parseReleaseManifest({ ...release, platform: 'dar win' }), null);
  assert.equal(runtimeManifest.parseReleaseManifest({ ...release, arch: '' }), null);
  assert.equal(runtimeManifest.parseReleaseManifest({ ...release, nodeKey: 'bad node key' }), null);
  assert.equal(runtimeManifest.parseReleaseManifest(null), null);
  assert.equal(runtimeManifest.parseReleaseManifest([]), null);
});

test('readReleaseManifest reads .hermit-release.json and matches the anchor directory name', () => {
  const dir = tempDir('read-release');
  const release = releaseManifestValue();
  const expectedDirName = runtimeManifest.releaseDirName('desktop@0.2.4', 'darwin', 'arm64', RELEASE_KEY);
  try {
    const matching = path.join(dir, expectedDirName);
    writeStageFile(matching, runtimeManifest.RELEASE_MARKER_FILE, JSON.stringify(release));
    assert.deepEqual(runtimeManifest.readReleaseManifest(matching), release);

    const mismatched = path.join(dir, 'wrong-dir-name');
    writeStageFile(mismatched, runtimeManifest.RELEASE_MARKER_FILE, JSON.stringify(release));
    assert.equal(runtimeManifest.readReleaseManifest(mismatched), null);

    const corrupt = path.join(dir, expectedDirName);
    writeStageFile(corrupt, runtimeManifest.RELEASE_MARKER_FILE, '{oops');
    assert.equal(runtimeManifest.readReleaseManifest(corrupt), null);
    rmSync(path.join(corrupt, runtimeManifest.RELEASE_MARKER_FILE));
    assert.equal(runtimeManifest.readReleaseManifest(corrupt), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('directory name helpers follow the documented segment layout', () => {
  assert.equal(
    runtimeManifest.releaseDirName('desktop@0.2.4', 'darwin', 'arm64', RELEASE_KEY),
    `desktop@0.2.4-darwin-arm64-${RELEASE_KEY}`,
  );
  assert.equal(
    runtimeRuntime.runtimeDirName('desktop@0.2.4', 'darwin', 'arm64', RELEASE_KEY),
    runtimeManifest.releaseDirName('desktop@0.2.4', 'darwin', 'arm64', RELEASE_KEY),
  );
  assert.equal(
    runtimeManifest.releaseDirName('desktop@0.2.4 build+1', 'darwin', 'arm64', RELEASE_KEY),
    `desktop@0.2.4_build_1-darwin-arm64-${RELEASE_KEY}`,
  );
  assert.equal(
    runtimeManifest.apiDirName('desktop@0.2.4', 'darwin', 'arm64', API_KEY, RELEASE_KEY),
    `desktop@0.2.4-darwin-arm64-${API_KEY}-${RELEASE_KEY}`,
  );
  assert.equal(runtimeManifest.webDirName(WEB_KEY), WEB_KEY);
  assert.equal(
    runtimeManifest.runnerDirName('desktop@0.2.4', 'darwin', 'arm64', RUNNER_KEY),
    `desktop@0.2.4-darwin-arm64-${RUNNER_KEY}`,
  );
  // Constants are exported from the runtime entry point as well.
  assert.equal(runtimeRuntime.RELEASE_MARKER_FILE, '.hermit-release.json');
  assert.equal(runtimeManifest.RELEASE_MARKER_FILE, '.hermit-release.json');
});

test('role path classification covers every server/src top-level entry and known inputs', () => {
  assert.equal(runtimeManifest.classifyRolePath('server/src/supervisor/main.ts'), 'supervisor');
  assert.equal(runtimeManifest.classifyRolePath('server/src/ipc/paths.ts'), 'shared');
  assert.equal(runtimeManifest.classifyRolePath('server/src/index.ts'), 'supervisor');
  assert.equal(runtimeManifest.classifyRolePath('server/src/entry-plan.ts'), 'shared');
  assert.equal(runtimeManifest.classifyRolePath('server/src/bootstrap.ts'), 'shared');
  assert.equal(runtimeManifest.classifyRolePath('server/src/roles/api-main.ts'), 'api');
  assert.equal(runtimeManifest.classifyRolePath('server/src/roles/runner-main.ts'), 'runner');
  assert.equal(runtimeManifest.classifyRolePath('server/src/runner/startup.ts'), 'api');
  assert.equal(runtimeManifest.classifyRolePath('server/src/runner/export-legacy.ts'), 'unused');
  assert.equal(runtimeManifest.classifyRolePath('server/src/runner/paths.ts'), 'api+runner');
  assert.equal(runtimeManifest.classifyRolePath('server/src/supervisor/runner-spawn.ts'), 'runner');
  assert.equal(runtimeManifest.classifyRolePath('server/src/roles/supervised-runner.ts'), 'runner');
  assert.equal(runtimeManifest.classifyRolePath('server/src/http/api.ts'), 'api');
  assert.equal(runtimeManifest.classifyRolePath('server/src/http/auth.ts'), 'shared');
  assert.equal(runtimeManifest.classifyRolePath('server/src/state/instance.ts'), 'shared');
  assert.equal(runtimeManifest.classifyRolePath('server/src/supervisor/writer-gate.ts'), 'shared');
  assert.equal(runtimeManifest.classifyRolePath('server/src/ipc/client.ts'), 'api+runner');
  assert.equal(runtimeManifest.classifyRolePath('server/src/ipc/server.ts'), 'supervisor');
  assert.equal(runtimeManifest.classifyRolePath('server/src/cli/cleanup.ts'), 'unused');
  assert.equal(runtimeManifest.classifyRolePath('server/src/agent/feature-contract.ts'), 'unused');
  assert.equal(runtimeManifest.classifyRolePath('server/src/http/api.test.ts'), 'unused');
  assert.equal(runtimeManifest.classifyRolePath('server/src/server-boot.ts'), 'api');
  assert.equal(runtimeManifest.classifyRolePath('server/src/config.ts'), 'shared');
  assert.equal(runtimeManifest.classifyRolePath('server/src/feature-flags.ts'), 'shared');
  assert.equal(runtimeManifest.classifyRolePath('server/src/logging/index.ts'), 'shared');
  assert.equal(runtimeManifest.classifyRolePath('server/src/logging/client-log.ts'), 'api');
  assert.equal(runtimeManifest.classifyRolePath('server/src/unknown-top/thing.ts'), 'unused');
  assert.equal(runtimeManifest.classifyRolePath('server/src/new-file.ts'), 'unused');
  assert.equal(runtimeManifest.classifyRolePath('misc/addon/x.ts'), 'unused');
  assert.equal(runtimeManifest.classifyRolePath('packages/other/x.ts'), 'unused');
  assert.equal(runtimeManifest.classifyRolePath('web/dist/index.html'), 'web');
  assert.equal(runtimeManifest.classifyRolePath('packages/web-shell/src/index.ts'), 'web');
  assert.equal(runtimeManifest.classifyRolePath('server/node_modules/@hermit/web-shell/src/index.ts'), 'web');
  assert.equal(runtimeManifest.classifyRolePath('server/node_modules/dep/index.js'), 'exclude');
  assert.equal(runtimeManifest.classifyRolePath('node/bin/node'), 'exclude');
  assert.equal(runtimeManifest.classifyRolePath(runtimeManifest.STAGE_MANIFEST_FILE), 'exclude');
  assert.equal(runtimeManifest.classifyRolePath(runtimeManifest.RUNTIME_MARKER_FILE), 'exclude');
  assert.equal(runtimeManifest.classifyRolePath(runtimeManifest.RELEASE_MARKER_FILE), 'exclude');
  assert.equal(runtimeManifest.classifyRolePath('hermit'), 'exclude');
  assert.equal(runtimeManifest.classifyRolePath('VERSION'), 'exclude');

  const srcRoot = path.resolve(import.meta.dirname, '../../server/src');
  const entries = readdirSync(srcRoot, { withFileTypes: true });
  assert.ok(entries.length > 0);
  for (const entry of entries) {
    if (entry.isDirectory()) {
      assert.ok(
        Object.hasOwn(runtimeManifest.SERVER_SRC_ROLE_DIRS, entry.name),
        `unclassified server/src directory: ${entry.name}`,
      );
    } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
      assert.ok(
        Object.hasOwn(runtimeManifest.SERVER_SRC_ROLE_FILES, entry.name),
        `unclassified server/src file: ${entry.name}`,
      );
    }
  }
});

const CLOSURE_FILES: ReadonlyArray<[string, string]> = [
  ...BASE_FILES,
  ['server/src/http/auth.ts', 'export const auth = 1;\n'],
  ['server/src/ipc/client.ts', 'export const client = 1;\n'],
  ['server/src/ipc/server.ts', 'export const ipcServer = 1;\n'],
  ['server/src/logging/client-log.ts', 'export const clientLog = 1;\n'],
  ['server/src/process/registry.ts', 'export const registry = 1;\n'],
  ['server/src/runner/export-legacy.ts', 'export const exportLegacy = 1;\n'],
  ['server/src/roles/supervised-runner.ts', 'export const supervisedRunner = 1;\n'],
  ['server/src/cli/cleanup.ts', 'export const cleanup = 1;\n'],
  ['server/src/agent/feature-contract.ts', 'export const contract = 1;\n'],
  ['server/src/extensions/icons.ts', 'export const icons = 1;\n'],
  ['server/src/state/instance.ts', 'export const instance = 1;\n'],
  ['server/src/supervisor/writer-gate.ts', 'export const writerGate = 1;\n'],
  ['server/src/supervisor/state.ts', 'export const supervisorState = 1;\n'],
  ['server/src/supervisor/schema.ts', 'export const schema = 1;\n'],
  ['server/src/supervisor/flag.ts', 'export const flag = 1;\n'],
  ['server/src/supervisor/active-release.ts', 'export const activeRelease = 1;\n'],
];

test('role keys follow actual supervisor/api module closures (P1-1 regression)', () => {
  let base!: runtimeManifest.RoleBuildKeys;
  withStage(
    'closure-base',
    (root) => {
      base = roleKeysFor(root);
    },
    { files: CLOSURE_FILES },
  );

  const rows: Array<{
    file: string;
    changed: ReadonlyArray<keyof runtimeManifest.RoleBuildKeys>;
    unchanged: ReadonlyArray<keyof runtimeManifest.RoleBuildKeys>;
  }> = [
    {
      file: 'server/src/http/auth.ts',
      changed: ['supervisorBuildKey', 'apiBuildKey', 'runnerBuildKey', 'releaseBuildKey'],
      unchanged: ['webBuildKey'],
    },
    {
      file: 'server/src/state/instance.ts',
      changed: ['supervisorBuildKey', 'apiBuildKey', 'runnerBuildKey', 'releaseBuildKey'],
      unchanged: ['webBuildKey'],
    },
    {
      file: 'server/src/supervisor/writer-gate.ts',
      changed: ['supervisorBuildKey', 'apiBuildKey', 'runnerBuildKey', 'releaseBuildKey'],
      unchanged: ['webBuildKey'],
    },
    {
      file: 'server/src/supervisor/state.ts',
      changed: ['supervisorBuildKey', 'apiBuildKey', 'runnerBuildKey', 'releaseBuildKey'],
      unchanged: ['webBuildKey'],
    },
    {
      file: 'server/src/supervisor/schema.ts',
      changed: ['supervisorBuildKey', 'apiBuildKey', 'runnerBuildKey', 'releaseBuildKey'],
      unchanged: ['webBuildKey'],
    },
    {
      file: 'server/src/supervisor/flag.ts',
      changed: ['supervisorBuildKey', 'apiBuildKey', 'runnerBuildKey', 'releaseBuildKey'],
      unchanged: ['webBuildKey'],
    },
    {
      file: 'server/src/entry-plan.ts',
      changed: ['supervisorBuildKey', 'apiBuildKey', 'runnerBuildKey', 'releaseBuildKey'],
      unchanged: ['webBuildKey'],
    },
    {
      file: 'server/src/extensions/icons.ts',
      changed: ['supervisorBuildKey', 'apiBuildKey', 'runnerBuildKey', 'releaseBuildKey'],
      unchanged: ['webBuildKey'],
    },
    {
      file: 'server/src/ipc/client.ts',
      changed: ['apiBuildKey', 'runnerBuildKey', 'releaseBuildKey'],
      unchanged: ['supervisorBuildKey', 'webBuildKey'],
    },
    {
      file: 'server/src/ipc/server.ts',
      changed: ['supervisorBuildKey', 'releaseBuildKey'],
      unchanged: ['apiBuildKey', 'webBuildKey', 'runnerBuildKey'],
    },
    {
      file: 'server/src/logging/client-log.ts',
      changed: ['apiBuildKey', 'releaseBuildKey'],
      unchanged: ['supervisorBuildKey', 'webBuildKey', 'runnerBuildKey'],
    },
    {
      file: 'server/src/process/registry.ts',
      changed: ['apiBuildKey', 'releaseBuildKey'],
      unchanged: ['supervisorBuildKey', 'webBuildKey', 'runnerBuildKey'],
    },
    {
      file: 'server/src/supervisor/active-release.ts',
      changed: ['supervisorBuildKey', 'releaseBuildKey'],
      unchanged: ['apiBuildKey', 'webBuildKey', 'runnerBuildKey'],
    },
    {
      file: 'server/src/runner/startup.ts',
      changed: ['apiBuildKey', 'releaseBuildKey'],
      unchanged: ['supervisorBuildKey', 'webBuildKey', 'runnerBuildKey'],
    },
    {
      file: 'server/src/runner/export-legacy.ts',
      changed: ['releaseBuildKey'],
      unchanged: ['supervisorBuildKey', 'apiBuildKey', 'webBuildKey', 'runnerBuildKey'],
    },
    {
      file: 'server/src/roles/supervised-runner.ts',
      changed: ['runnerBuildKey', 'releaseBuildKey'],
      unchanged: ['supervisorBuildKey', 'apiBuildKey', 'webBuildKey'],
    },
    {
      file: 'server/src/cli/cleanup.ts',
      changed: ['releaseBuildKey'],
      unchanged: ['supervisorBuildKey', 'apiBuildKey', 'webBuildKey', 'runnerBuildKey'],
    },
    {
      file: 'server/src/agent/feature-contract.ts',
      changed: ['releaseBuildKey'],
      unchanged: ['supervisorBuildKey', 'apiBuildKey', 'webBuildKey', 'runnerBuildKey'],
    },
  ];

  for (const row of rows) {
    withStage(
      `closure-${row.file.replace(/[^a-z0-9]+/gi, '-')}`,
      (root) => {
        writeStageFile(root, row.file, 'export const changed = 1;\n');
        assertKeyDelta(base, roleKeysFor(root), row.changed, row.unchanged, row.file);
      },
      { files: CLOSURE_FILES },
    );
  }
});

const ROLE_CLASS_ROLES: Readonly<Record<string, ReadonlyArray<'api' | 'runner' | 'supervisor' | 'web'>>> = {
  supervisor: ['supervisor'],
  api: ['api'],
  runner: ['runner'],
  web: ['web'],
  shared: ['api', 'runner', 'supervisor'],
  'api+runner': ['api', 'runner'],
  unused: [],
  exclude: [],
};

function roleSetForPath(relativePath: string): string[] {
  const cls = runtimeManifest.classifyRolePath(relativePath);
  const roles = ROLE_CLASS_ROLES[cls];
  assert.ok(roles, `unknown role class ${cls} for ${relativePath}`);
  return [...roles].sort();
}

test('role path classification matches real server/src import closures', () => {
  const srcRoot = path.resolve(import.meta.dirname, '../../server/src');
  const sources = new Map<string, string>();
  const sourceFiles = new Map<string, string>();
  const testFiles: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!/\.(?:ts|mjs|js)$/.test(entry.name)) continue;
      const rel = path.relative(srcRoot, full).split(path.sep).join('/');
      sourceFiles.set(rel, readFileSync(full, 'utf8'));
      if (entry.name.endsWith('.test.ts')) testFiles.push(rel);
      else sources.set(rel, readFileSync(full, 'utf8'));
    }
  };
  walk(srcRoot);
  assert.ok(sources.size > 100);
  assert.ok(testFiles.length > 0);

  const resolveRelative = (from: string, spec: string): string | null => {
    if (!spec.startsWith('.')) return null;
    const base = path.posix.normalize(path.posix.join(path.posix.dirname(from), spec));
    const candidates = [
      base,
      base.replace(/\.js$/, '.ts'),
      base.replace(/\.mjs$/, '.ts'),
      base.replace(/\.js$/, '.mjs'),
      `${base}.ts`,
      `${base}.mjs`,
      `${base}.js`,
      `${base}/index.ts`,
      `${base}/index.mjs`,
    ];
    return candidates.find((candidate) => sources.has(candidate)) ?? null;
  };

  const graph = new Map<string, Map<string, 'static' | 'dynamic'>>();
  for (const [file, text] of sources) {
    const sf = ts.createSourceFile(
      file,
      text,
      ts.ScriptTarget.Latest,
      true,
      file.endsWith('.mjs') ? ts.ScriptKind.JS : ts.ScriptKind.TS,
    );
    const edges = new Map<string, 'static' | 'dynamic'>();
    const add = (spec: string, kind: 'static' | 'dynamic'): void => {
      const target = resolveRelative(file, spec);
      if (!target) return;
      if (!edges.has(target) || kind === 'static') edges.set(target, kind);
    };
    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node)) {
        const clause = node.importClause;
        let typeOnly = Boolean(clause?.isTypeOnly);
        if (
          !typeOnly &&
          clause &&
          !clause.name &&
          clause.namedBindings &&
          ts.isNamedImports(clause.namedBindings) &&
          clause.namedBindings.elements.length > 0
        ) {
          typeOnly = clause.namedBindings.elements.every((element) => element.isTypeOnly);
        }
        if (!typeOnly && ts.isStringLiteralLike(node.moduleSpecifier)) add(node.moduleSpecifier.text, 'static');
      } else if (ts.isExportDeclaration(node)) {
        let typeOnly = node.isTypeOnly;
        if (
          !typeOnly &&
          node.exportClause &&
          ts.isNamedExports(node.exportClause) &&
          node.exportClause.elements.length > 0
        ) {
          typeOnly = node.exportClause.elements.every((element) => element.isTypeOnly);
        }
        if (!typeOnly && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
          add(node.moduleSpecifier.text, 'static');
        }
      } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const arg = node.arguments[0];
        if (arg && ts.isStringLiteralLike(arg)) add(arg.text, 'dynamic');
      } else if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'URL') {
        const arg = node.arguments?.[0];
        const second = node.arguments?.[1];
        if (arg && ts.isStringLiteralLike(arg) && second && /import\.meta\.url/.test(second.getText(sf))) {
          const target = resolveRelative(file, arg.text);
          if (target) edges.set(target, 'dynamic');
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    graph.set(file, edges);
  }

  const closure = (entries: ReadonlyArray<string>, skipDynamicIn?: ReadonlySet<string>): Set<string> => {
    const seen = new Set<string>();
    const stack = [...entries];
    while (stack.length > 0) {
      const file = stack.pop() as string;
      if (seen.has(file)) continue;
      seen.add(file);
      for (const [target, kind] of graph.get(file) ?? []) {
        if (kind === 'dynamic' && skipDynamicIn?.has(file)) continue;
        stack.push(target);
      }
    }
    return seen;
  };

  // Supervisor: index.ts dispatches by plan; only its supervisor branch dynamic
  // imports belong to the Supervisor process closure.
  const supervisorBranchDynamics: string[] = [];
  {
    const sf = ts.createSourceFile('index.ts', sources.get('index.ts') ?? '', ts.ScriptTarget.Latest, true);
    const collect = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const arg = node.arguments[0];
        if (arg && ts.isStringLiteralLike(arg)) {
          const target = resolveRelative('index.ts', arg.text);
          if (target) supervisorBranchDynamics.push(target);
        }
      }
      ts.forEachChild(node, collect);
    };
    const visit = (node: ts.Node): void => {
      if (ts.isSwitchStatement(node)) {
        for (const clause of node.caseBlock.clauses) {
          if (
            ts.isCaseClause(clause) &&
            ts.isStringLiteral(clause.expression) &&
            clause.expression.text === 'supervisor'
          ) {
            for (const statement of clause.statements) collect(statement);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    assert.ok(supervisorBranchDynamics.length > 0, 'expected supervisor branch dynamic imports in index.ts');
  }
  const supervisor = closure(['index.ts', ...supervisorBranchDynamics], new Set(['index.ts']));
  const api = closure(['roles/api-main.ts']);
  const shared = [...supervisor].filter((file) => api.has(file));
  const runner = new Set<string>();
  if (sources.has('roles/runner-main.ts')) {
    for (const file of closure(['roles/runner-main.ts'])) runner.add(file);
  } else {
    // Runner entry is reserved until P2c; runner domain + entry are reserved
    // by path rule and shared modules feed every role key.
    for (const file of sources.keys()) if (file.startsWith('runner/')) runner.add(file);
    runner.add('roles/runner-main.ts');
  }
  for (const file of shared) runner.add(file);

  assert.deepEqual(roleSetForPath('server/src/http/auth.ts'), ['api', 'runner', 'supervisor']);
  assert.deepEqual(roleSetForPath('server/src/state/instance.ts'), ['api', 'runner', 'supervisor']);
  assert.deepEqual(roleSetForPath('server/src/supervisor/writer-gate.ts'), ['api', 'runner', 'supervisor']);
  assert.deepEqual(roleSetForPath('server/src/ipc/client.ts'), ['api', 'runner']);
  assert.deepEqual(roleSetForPath('server/src/ipc/server.ts'), ['supervisor']);
  assert.deepEqual(roleSetForPath('server/src/cli/cleanup.ts'), []);
  assert.deepEqual(roleSetForPath('server/src/runner/startup.ts'), ['api']);
  assert.deepEqual(roleSetForPath('server/src/runner/export-legacy.ts'), []);
  assert.deepEqual(roleSetForPath('server/src/new-unimported-module.ts'), []);
  assert.deepEqual(roleSetForPath('server/src/http/api.test.ts'), []);

  for (const file of [...sources.keys()].sort()) {
    const expected = [
      ...(supervisor.has(file) ? ['supervisor'] : []),
      ...(api.has(file) ? ['api'] : []),
      ...(runner.has(file) ? ['runner'] : []),
    ].sort();
    assert.deepEqual(roleSetForPath(`server/src/${file}`), expected, `role closure mismatch: ${file}`);
  }
});
