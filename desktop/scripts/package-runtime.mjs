#!/usr/bin/env node
/**
 * Package a portable runtime archive from the already-verified stage:
 *
 *   Hermit-runtime-<version>-<platform>-<arch>.tar.gz  (darwin/linux)
 *   Hermit-runtime-<version>-<platform>-<arch>.zip     (win32)
 *
 * Contents are derived from the stage root plus the generated CLI wrapper
 * (`hermit` or `hermit.cmd`), VERSION and SHA256SUMS. The stage is the single
 * source of truth shared with the desktop app bundle.
 *
 *   node scripts/package-runtime.mjs [--platform=...] [--arch=...]
 *     [--stage-dir=desktop/stage] [--output-dir=desktop/dist]
 *     [--skip-stage] [--fast]
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { argValue, binaryMatchesFormat, resolveTargetArch, resolveTargetPlatform } from './arch.mjs';
import {
  NODE_MARKER_FILE,
  RELEASE_MARKER_FILE,
  createReleaseManifest,
  nodeBinaryPath,
  nodeKeyFor,
  parseReleaseManifest,
  readNodeMarker,
  readStageManifest,
  releaseManifestsEqual,
} from './stage-manifest.mjs';
import { writeRuntimeArchive } from './runtime-archive.mjs';
import { signWindowsStage } from './win-sign.mjs';
import { roleLayoutOn } from '../../server/src/feature-flags.ts';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const desktopDir = path.join(repoRoot, 'desktop');
const desktopPackage = JSON.parse(readFileSync(path.join(desktopDir, 'package.json'), 'utf8'));
const version = desktopPackage.version;
if (typeof version !== 'string' || version.length === 0) {
  console.error('[runtime:package] desktop/package.json 缺少 version');
  process.exit(1);
}

const targetPlatform = resolveTargetPlatform(process.argv, 'runtime:package');
const targetArch = resolveTargetArch(process.argv, 'runtime:package');
const stageArg = argValue(process.argv, 'stage-dir');
const stageDir = stageArg ? path.resolve(repoRoot, stageArg) : path.join(desktopDir, 'stage');
const outputArg = argValue(process.argv, 'output-dir');
const outputDir = outputArg ? path.resolve(repoRoot, outputArg) : path.join(desktopDir, 'dist');
const skipStage = process.argv.includes('--skip-stage');
const fast = process.argv.includes('--fast');

if (!skipStage) {
  const args = [
    path.join(desktopDir, 'scripts', 'stage-server.mjs'),
    `--platform=${targetPlatform}`,
    `--arch=${targetArch}`,
    `--stage-dir=${path.relative(repoRoot, stageDir) || 'desktop/stage'}`,
  ];
  if (fast) args.push('--skip-web-build');
  const result = spawnSync(process.execPath, args, { cwd: repoRoot, stdio: 'inherit' });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function fail(message) {
  console.error(`[runtime:package] ${message}`);
  process.exit(1);
}

if (!existsSync(path.join(stageDir, 'server', 'src', 'index.ts'))) {
  fail(`stage 缺少 server/src/index.ts：${stageDir}`);
}
const manifest = readStageManifest(stageDir);
if (!manifest) {
  fail(`stage 缺少有效 ${'.hermit-stage.json'}：${stageDir}`);
}
if (manifest.version !== version) {
  fail(`stage 版本 ${manifest.version ?? '(缺失)'} 与 desktop/package.json ${version} 不一致`);
}
if (roleLayoutOn(process.env) && !manifest.roleKeys) {
  fail('HERMIT_ROLE_LAYOUT 已开启，但 stage manifest 缺少 roleKeys');
}
if (manifest.roleKeys) {
  if (!manifest.builtAt) fail('stage manifest 缺少 builtAt，无法校验发布清单');
  const releasePath = path.join(stageDir, RELEASE_MARKER_FILE);
  if (!existsSync(releasePath)) fail(`stage 缺少 ${RELEASE_MARKER_FILE}：${releasePath}`);
  let release = null;
  try {
    release = parseReleaseManifest(JSON.parse(readFileSync(releasePath, 'utf8')));
  } catch {
    release = null;
  }
  if (!release) fail(`${RELEASE_MARKER_FILE} 无效：${releasePath}`);
  const runnerPresent = existsSync(path.join(stageDir, 'server', 'src', 'roles', 'runner-main.ts'));
  const expected = createReleaseManifest({
    buildId: `desktop@${version}`,
    appVersion: version,
    builtAt: manifest.builtAt,
    platform: targetPlatform,
    arch: targetArch,
    roleKeys: manifest.roleKeys,
    depsKey: manifest.depsKey,
    nodeKey: manifest.nodeKey,
    runnerPresent,
  });
  if (!expected || !releaseManifestsEqual(release, expected)) {
    fail(`${RELEASE_MARKER_FILE} 与 stage manifest/roleKeys 不一致`);
  }
}
const nodeMarker = readNodeMarker(path.join(stageDir, 'node'));
if (!nodeMarker) fail(`stage 缺少有效 node/${NODE_MARKER_FILE}`);
if (nodeMarker.platform !== targetPlatform || nodeMarker.arch !== targetArch) {
  fail(`stage Node 平台不符：期望 ${targetPlatform}-${targetArch}，实际 ${nodeMarker.platform}-${nodeMarker.arch}`);
}
const expectedNodeKey = nodeKeyFor(nodeMarker.nodeVersion, targetPlatform, targetArch);
if (nodeMarker.nodeKey !== expectedNodeKey) {
  fail(`stage Node nodeKey 公式不符：期望 ${expectedNodeKey}，实际 ${nodeMarker.nodeKey}`);
}
if (manifest.nodeKey !== nodeMarker.nodeKey || manifest.nodeVersion !== nodeMarker.nodeVersion) {
  fail('stage manifest 与 node marker 的 nodeKey/nodeVersion 不一致');
}
const nodeBinary = path.join(stageDir, 'node', nodeBinaryPath(targetPlatform));
if (!existsSync(nodeBinary)) fail(`stage 缺少 Node 二进制：${nodeBinary}`);
if (!binaryMatchesFormat(nodeBinary, targetPlatform, targetArch)) {
  fail(`stage Node 二进制格式不符：${nodeBinary}`);
}

if (targetPlatform === 'win32') {
  if (process.env.HERMIT_WIN_SIGN_CERT) {
    try {
      signWindowsStage({ stageRoot: stageDir });
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
  } else {
    console.log('[runtime:package] 未设置 HERMIT_WIN_SIGN_CERT：Windows 产物未签名（SmartScreen 可能提示未知发布者）');
  }
}

const startedAt = Date.now();
const result = writeRuntimeArchive({
  stageRoot: stageDir,
  platform: targetPlatform,
  arch: targetArch,
  version,
  outputDir,
  log: (line) => console.log(line),
});
console.log(
  `[runtime:package] 完成 ${result.archivePath}（${result.entries.length} 项，${result.bytes} 字节，${Math.max(0, Date.now() - startedAt)}ms）`,
);
