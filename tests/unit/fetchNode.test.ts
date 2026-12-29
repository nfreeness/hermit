import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  fetchNodeRuntime,
  loadNodeRuntimeConfig,
  nodeArchiveName,
  parseShasums,
  validateArchiveListing,
} from '../../desktop/scripts/fetch-node.mjs';
import { NODE_MARKER_FILE, readNodeMarker } from '../../packages/runtime/src/manifest.ts';

const VERSION = '24.24.0';
const PLATFORM = 'darwin';
const ARCH = 'arm64';
const ROOT_NAME = `node-v${VERSION}-${PLATFORM}-${ARCH}`;

function withTemp(fn: (dir: string) => Promise<void> | void): Promise<void> | void {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hermit-fetch-node-'));
  return Promise.resolve(fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

function sha256(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function makeArchive(dir: string): { archive: string; sha: string; binary: string } {
  const work = path.join(dir, 'work');
  const binary = path.join(work, ROOT_NAME, 'bin', 'node');
  mkdirSync(path.dirname(binary), { recursive: true });
  writeFileSync(binary, `#!/bin/sh\necho v${VERSION}\n`);
  chmodSync(binary, 0o755);
  writeFileSync(path.join(work, ROOT_NAME, 'LICENSE'), 'Node.js license fixture\n');
  const archive = path.join(dir, nodeArchiveName(VERSION, PLATFORM, ARCH));
  execFileSync('tar', ['-czf', archive, '-C', work, ROOT_NAME]);
  return { archive, sha: sha256(archive), binary };
}

function fixtureConfig(archive: string, sha: string) {
  return {
    format: 1,
    version: VERSION,
    assets: {
      [`${PLATFORM}-${ARCH}`]: {
        url: `https://example.invalid/${path.basename(archive)}`,
        sha256: sha,
      },
    },
  };
}

test('node-runtime.json pins a version with downloadable assets and hashes', () => {
  const config = loadNodeRuntimeConfig();
  assert.match(config.version, /^\d+\.\d+\.\d+$/);
  for (const key of ['darwin-arm64', 'darwin-x64', 'linux-x64', 'win32-x64']) {
    const asset = config.assets[key];
    assert.ok(asset, `missing asset ${key}`);
    assert.match(asset.url, new RegExp(`/v${config.version}/node-v${config.version}-`));
    assert.match(asset.sha256, /^[0-9a-f]{64}$/);
  }
  assert.equal(
    parseShasums(`${'a'.repeat(64)}  node-v1.0.0-darwin-arm64.tar.gz\n`, 'node-v1.0.0-darwin-arm64.tar.gz'),
    'a'.repeat(64),
  );
  assert.equal(parseShasums('garbage', 'x'), null);
});

test('validateArchiveListing rejects traversal and absolute paths', () => {
  assert.doesNotThrow(() =>
    validateArchiveListing(`${ROOT_NAME}/\n${ROOT_NAME}/bin/node\n${ROOT_NAME}/LICENSE\n`, ROOT_NAME),
  );
  assert.throws(() => validateArchiveListing(`${ROOT_NAME}/../evil\n`, ROOT_NAME), /目录穿越/);
  assert.throws(() => validateArchiveListing(`/etc/passwd\n`, ROOT_NAME), /绝对路径/);
  assert.throws(() => validateArchiveListing(`C:\\windows\\evil\n`, ROOT_NAME), /绝对路径/);
  assert.throws(() => validateArchiveListing(`other-root/bin/node\n`, ROOT_NAME), /不在根目录/);
});

test('downloads, verifies sha256, extracts slim runtime, caches and copies to dest', async () => {
  await withTemp(async (dir) => {
    const { archive, sha } = makeArchive(dir);
    const config = fixtureConfig(archive, sha);
    const cacheRoot = path.join(dir, 'cache');
    const destDir = path.join(dir, 'stage-node');
    let downloads = 0;
    const download = async (_url: string, dest: string) => {
      downloads += 1;
      writeFileSync(dest, readFileSync(archive));
    };
    const logs: string[] = [];
    const first = await fetchNodeRuntime({
      platform: PLATFORM,
      arch: ARCH,
      config,
      cacheRoot,
      destDir,
      download,
      log: (line: string) => logs.push(line),
    });
    assert.equal(downloads, 1);
    assert.equal(first.nodeKey, `node-${VERSION}-${PLATFORM}-${ARCH}`);
    assert.equal(first.unverified, false);
    assert.equal(first.reused, false);
    assert.ok(first.compressedBytes > 0);
    assert.ok(first.extractedBytes > 0);
    assert.equal(existsSync(path.join(destDir, 'bin', 'node')), true);
    assert.equal(existsSync(path.join(destDir, 'LICENSE')), true);
    assert.equal(existsSync(path.join(destDir, NODE_MARKER_FILE)), true);
    assert.deepEqual(readNodeMarker(destDir), {
      format: 1,
      nodeKey: `node-${VERSION}-${PLATFORM}-${ARCH}`,
      nodeVersion: VERSION,
      platform: PLATFORM,
      arch: ARCH,
    });
    assert.equal(statSync(path.join(destDir, 'bin', 'node')).mode & 0o111, 0o111);
    assert.ok(logs.some((line) => line.includes('已校验')));

    const second = await fetchNodeRuntime({
      platform: PLATFORM,
      arch: ARCH,
      config,
      cacheRoot,
      download: async () => {
        downloads += 1;
      },
    });
    assert.equal(downloads, 1);
    assert.equal(second.reused, true);
    assert.equal(second.nodeDir, path.join(cacheRoot, `${VERSION}-${PLATFORM}-${ARCH}`));
  });
});

test('rejects sha256 mismatch and traversal archives', async () => {
  await withTemp(async (dir) => {
    const { archive } = makeArchive(dir);
    const cacheRoot = path.join(dir, 'cache');
    const download = async (_url: string, dest: string) => writeFileSync(dest, readFileSync(archive));
    await assert.rejects(
      () =>
        fetchNodeRuntime({
          platform: PLATFORM,
          arch: ARCH,
          config: fixtureConfig(archive, 'b'.repeat(64)),
          cacheRoot,
          download,
          log: () => {},
        }),
      /SHA-256 不匹配/,
    );

    const badWork = path.join(dir, 'bad-work');
    mkdirSync(path.join(badWork, 'evil-root'), { recursive: true });
    writeFileSync(path.join(badWork, 'evil-root', 'x'), 'x');
    const badArchive = path.join(dir, 'bad.tar.gz');
    execFileSync('tar', ['-czf', badArchive, '-C', badWork, 'evil-root']);
    await assert.rejects(
      () =>
        fetchNodeRuntime({
          platform: PLATFORM,
          arch: ARCH,
          config: fixtureConfig(badArchive, sha256(badArchive)),
          cacheRoot,
          download: async (_url: string, dest: string) => writeFileSync(dest, readFileSync(badArchive)),
          log: () => {},
        }),
      /不在根目录/,
    );
  });
});

test('production path refuses offline and HERMIT_NODE_BINARY without explicit switch', async () => {
  await withTemp(async (dir) => {
    const { archive, sha, binary } = makeArchive(dir);
    const base = {
      platform: PLATFORM,
      arch: ARCH,
      config: fixtureConfig(archive, sha),
      cacheRoot: path.join(dir, 'cache'),
      log: () => {},
    };
    await assert.rejects(
      () =>
        fetchNodeRuntime({
          ...base,
          offline: true,
        }),
      /不允许跳过 Node 版本与 SHA-256 校验/,
    );
    await assert.rejects(
      () =>
        fetchNodeRuntime({
          ...base,
          env: { HERMIT_NODE_BINARY: binary },
        }),
      /不允许跳过 Node 版本与 SHA-256 校验/,
    );

    const warnings: string[] = [];
    const unverified = await fetchNodeRuntime({
      ...base,
      nodeBinary: binary,
      allowUnverified: true,
      destDir: path.join(dir, 'unverified-dest'),
      warn: (line: string) => warnings.push(line),
    });
    assert.equal(unverified.unverified, true);
    assert.ok(warnings.some((line) => line.includes('未校验')));
    assert.equal(existsSync(path.join(dir, 'unverified-dest', 'bin', 'node')), true);
  });
});

test('concurrent fetch waits on the cache lock and downloads once', async () => {
  await withTemp(async (dir) => {
    const { archive, sha } = makeArchive(dir);
    const config = fixtureConfig(archive, sha);
    const cacheRoot = path.join(dir, 'cache');
    let downloads = 0;
    const download = async (_url: string, dest: string) => {
      downloads += 1;
      await new Promise((resolve) => setTimeout(resolve, 150));
      writeFileSync(dest, readFileSync(archive));
    };
    const results = await Promise.all([
      fetchNodeRuntime({ platform: PLATFORM, arch: ARCH, config, cacheRoot, download, log: () => {} }),
      fetchNodeRuntime({ platform: PLATFORM, arch: ARCH, config, cacheRoot, download, log: () => {} }),
    ]);
    assert.equal(downloads, 1);
    assert.equal(results[0].nodeKey, results[1].nodeKey);
    assert.equal(existsSync(path.join(cacheRoot, `${VERSION}-${PLATFORM}-${ARCH}`, NODE_MARKER_FILE)), true);
  });
});
