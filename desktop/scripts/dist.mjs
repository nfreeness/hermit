import { execFileSync, spawnSync } from 'node:child_process';
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  argValue,
  binaryMatchesFormat,
  describeBinaryFormat,
  platformFor,
  resolveTargetArch,
  resolveTargetPlatform,
} from './arch.mjs';
import { NODE_MARKER_FILE, nodeBinaryPath, nodeKeyFor, readNodeMarker } from './stage-manifest.mjs';
import { FEED_BASE } from '../update-feed.mjs';

/**
 * Full desktop build for one architecture: stage the server, bundle main,
 * package and sign with electron-builder, notarize the app, wrap it in a dmg,
 * then sign and notarize the dmg.
 *
 *   node scripts/dist.mjs --arch=arm64        # default: this machine's arch
 *   node scripts/dist.mjs --arch=x64          # Intel Mac, can be built on ARM
 *   node scripts/dist.mjs --arch=x64 --no-notarize
 *   node scripts/dist.mjs --no-notarize --no-dmg   # local verification build
 *
 * Apple 公证排队可能超过 `--notary-timeout`（默认 45 分钟）。进程超时退出后，
 * 产物还在原来的输出目录，可以用 `--resume-app=<id>` / `--resume-dmg=<id>`
 * 接着等已成功上传的公证，再 staple 并完成后续步骤，不必重新打包或重传；
 * `--reuse-app` 复用已打包签名的 app，只重传 app、dmg 公证并继续后续步骤。
 *
 * `--no-notarize` skips the two Apple submissions but still signs with a
 * Developer ID. `--no-dmg` skips the disk image entirely: `install.mjs` copies
 * the .app, so a local verification run has no use for it. `--no-zip` skips
 * the Squirrel update archive and its blockmap (also useless for a local
 * verification build, and expensive to hash).
 *
 * `dist-all.mjs` drives several of these in parallel; it passes `--stage-dir`,
 * `--output-dir`, `--skip-web-build` and `--skip-main-build` so the shared
 * work is done once and each architecture gets isolated working directories.
 *
 * Signing uses a "Developer ID Application" certificate from the Keychain
 * (override with APPLE_SIGNING_IDENTITY). Notarization prefers the notarytool
 * Keychain profile named by NOTARY_KEYCHAIN_PROFILE; without it, it accepts
 * APPLE_ID / APPLE_PASSWORD / APPLE_TEAM_ID or
 * APPLE_API_KEY / APPLE_API_ISSUER / APPLE_API_KEY_PATH. Without a
 * certificate the build falls back to ad-hoc signing, and without credentials
 * it skips notarization — both are printed so the artifact's trust level is
 * never ambiguous.
 */
const desktop = fileURLToPath(new URL('..', import.meta.url));
const repoRoot = path.dirname(desktop);

// electron-builder 的 blockmap 生成器没有独立 CLI，但它就在 electron-builder
// 自己的依赖里。用同一个实例生成，格式必然和 electron-updater 读取的一致。
const electronBuilderRequire = createRequire(createRequire(import.meta.url).resolve('electron-builder'));
const { buildBlockMap } = electronBuilderRequire('app-builder-lib/out/targets/blockmap/blockmap');

const targetArch = resolveTargetArch(process.argv, 'dist');
// 版本号唯一事实源是根 package.json，desktop 的版本由 set-version 同步。
const appVersion = JSON.parse(readFileSync(path.join(desktop, 'package.json'), 'utf8')).version;
const targetPlatform = resolveTargetPlatform(process.argv, 'dist');
const targetPlat = platformFor(targetPlatform, targetArch);
const skipNotarize = process.argv.includes('--no-notarize');
const skipDmg = process.argv.includes('--no-dmg');
const skipZip = process.argv.includes('--no-zip');
const skipMainBuild = process.argv.includes('--skip-main-build');
const skipWebBuild = process.argv.includes('--skip-web-build');

// 并行构建（dist-all）给每个架构一份 stage；单架构构建沿用 desktop/stage。
// electron-builder.yml 的 extraResources 读 HERMIT_STAGE_DIR，所以这里必须
// 在调用它之前把最终路径定下来。
const stageArg = argValue(process.argv, 'stage-dir');
const stageDir = stageArg ? path.resolve(repoRoot, stageArg) : path.join(desktop, 'stage');

// 并行构建时每个架构用自己的 electron-builder 输出目录，避免图标缓存和
// builder-debug.yml 等中间文件互相覆盖；单架构构建仍是 desktop/dist。
const outputArg = argValue(process.argv, 'output-dir');
const outputRoot = outputArg ? path.resolve(desktop, outputArg) : path.join(desktop, 'dist');
const outputRelative = path.relative(desktop, outputRoot);
if (!outputRelative || outputRelative.startsWith('..') || path.isAbsolute(outputRelative)) {
  console.error(`[dist:${targetArch}] 输出目录必须在 ${desktop} 下：${outputRoot}`);
  process.exit(1);
}
const log = (message) => console.log(`[dist:${targetArch}] ${message}`);

// electron-builder 把 extraResources.from 直接拼在 projectDir 后面，只接受
// 相对路径。这里提前校验，免得 stage 构建完才失败。
const stageForBuilder = path.relative(desktop, stageDir);
if (stageForBuilder.startsWith('..') || path.isAbsolute(stageForBuilder)) {
  fail(`stage 目录必须在 ${desktop} 下：${stageDir}`);
}

function run(command, args, cwd = desktop, env = process.env) {
  execFileSync(command, args, { cwd, stdio: 'inherit', env });
}

function capture(command, args, cwd = desktop, env = process.env) {
  return execFileSync(command, args, { cwd, encoding: 'utf8', env });
}

function executable(file) {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function walkFiles(root, visit) {
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) visit(full);
    }
  };
  walk(root);
}

function findByPathSuffix(root, predicate) {
  const matches = [];
  walkFiles(root, (file) => {
    if (predicate(file)) matches.push(file);
  });
  matches.sort();
  return matches;
}

function codesignNode(file, identity) {
  run(
    'codesign',
    [
      '--force',
      '--options',
      'runtime',
      '--entitlements',
      path.join(desktop, 'build', 'entitlements.mac.plist'),
      '--timestamp',
      '--sign',
      identity,
      file,
    ],
    repoRoot,
  );
  run('codesign', ['--verify', '--strict', file], repoRoot);
}

function assertSignedNode(file, identity) {
  if (!existsSync(file)) fail(`包内缺少 stage/node 二进制：${file}`);
  if (!executable(file)) fail(`包内 stage/node 二进制不可执行：${file}`);
  const details = spawnSync('codesign', ['-dv', '--verbose=4', file], { encoding: 'utf8' });
  const text = `${details.stdout || ''}${details.stderr || ''}`;
  if (details.status !== 0) fail(`stage/node 签名无法读取：${text.trim()}`);
  if (!text.includes(`Authority=${identity}`)) {
    fail(`stage/node 未使用预期身份签名：期望 ${identity}\n${text.trim()}`);
  }
  if (!/flags=.*runtime/.test(text)) {
    fail(`stage/node 未启用 hardened runtime：\n${text.trim()}`);
  }
  run('codesign', ['--verify', '--strict', file], repoRoot);
}

function validateStageNode(stageRoot) {
  const nodeDir = path.join(stageRoot, 'node');
  const marker = readNodeMarker(nodeDir);
  if (!marker) fail(`stage 缺少有效 node/${NODE_MARKER_FILE}`);
  if (marker.platform !== targetPlatform || marker.arch !== targetArch) {
    fail(`stage Node 平台不符：期望 ${targetPlatform}-${targetArch}，实际 ${marker.platform}-${marker.arch}`);
  }
  if (marker.nodeKey !== nodeKeyFor(marker.nodeVersion, marker.platform, marker.arch)) {
    fail(`stage Node nodeKey 公式不符：${marker.nodeKey}`);
  }
  const binary = path.join(nodeDir, nodeBinaryPath(targetPlatform));
  if (!existsSync(binary)) fail(`stage 缺少 Node 二进制：${binary}`);
  if (!executable(binary)) fail(`stage Node 二进制不可执行：${binary}`);
  if (!binaryMatchesFormat(binary, targetPlatform, targetArch)) {
    fail(`stage Node 架构不符：期望 ${targetPlat}，实际 ${describeBinaryFormat(binary)}`);
  }
  return binary;
}

function fail(message) {
  console.error(`[dist:${targetArch}] ${message}`);
  process.exit(1);
}

function redactSecrets(text) {
  const secret = process.env.APPLE_PASSWORD;
  return secret ? String(text).split(secret).join('<redacted>') : String(text);
}

// execFileSync 的错误对象带完整 argv（用 Apple ID 时含 --password），
// 直接打印就等于把密码写进构建日志。对外只保留退出信号、状态码和 stderr。
function errorSummary(error) {
  const status = error?.signal ?? error?.status ?? '未知错误';
  const stderr = redactSecrets(String(error?.stderr ?? '').trim());
  return [status, stderr].filter(Boolean).join('：\n');
}

// Apple 公证偶尔排到几十分钟甚至更久；超时后可以用 --resume-app /
// --resume-dmg 带着已成功上传的 id 接着等，不必重新打包或重传。
// --reuse-app 复用已经打包签名的 app，只重传公证并继续 dmg / 更新归档。
const resumeAppId = argValue(process.argv, 'resume-app');
const resumeDmgId = argValue(process.argv, 'resume-dmg');
const reuseApp = process.argv.includes('--reuse-app');
const notaryTimeoutMinutes = Number(argValue(process.argv, 'notary-timeout') ?? 45);
if (!Number.isFinite(notaryTimeoutMinutes) || notaryTimeoutMinutes <= 0) {
  fail('--notary-timeout 需要正数分钟');
}
if ((resumeAppId || resumeDmgId || reuseApp) && skipNotarize) {
  fail('--resume-app / --resume-dmg / --reuse-app 不能和 --no-notarize 一起用');
}

/**
 * Claude Code must ship exactly as Anthropic signed it: the Commercial Terms
 * require an unmodified binary, and re-signing would replace its entitlements.
 * This also catches a future signing change that silently covers the SDK's
 * platform package.
 */
function assertAnthropicClaude(file) {
  const result = spawnSync('codesign', ['-dv', '--verbose=2', file], { encoding: 'utf8' });
  const text = `${result.stdout || ''}${result.stderr || ''}`;
  if (result.status !== 0) fail(`claude 二进制签名无法读取：${text.trim()}`);
  if (!text.includes('Authority=Developer ID Application: Anthropic PBC')) {
    fail(`claude 二进制不是 Anthropic 原始签名：\n${text.trim()}`);
  }
  run('codesign', ['--verify', '--strict', file], repoRoot);
  const hash = capture('shasum', ['-a', '256', file]).split(/\s+/)[0];
  log(`claude 二进制：Anthropic Developer ID，sha256 ${hash}`);
}

function detectSigningIdentity() {
  const configured = process.env.APPLE_SIGNING_IDENTITY;
  if (configured) return configured;
  try {
    const output = capture('security', ['find-identity', '-v', '-p', 'codesigning']);
    const line = output.split('\n').find((entry) => entry.includes('"Developer ID Application:'));
    return line?.match(/"([^"]+)"/)?.[1] ?? null;
  } catch {
    return null;
  }
}

function notaryCredentials() {
  // 钥匙串 profile 把账号、Team ID 和密码都留在 Keychain 里，命令行和日志
  // 只剩 profile 名；优先用它，避免 app-specific 密码出现在进程参数里。
  if (process.env.NOTARY_KEYCHAIN_PROFILE) {
    return {
      args: ['--keychain-profile', process.env.NOTARY_KEYCHAIN_PROFILE],
      label: `钥匙串 profile ${process.env.NOTARY_KEYCHAIN_PROFILE}`,
    };
  }
  if (process.env.APPLE_ID && process.env.APPLE_PASSWORD && process.env.APPLE_TEAM_ID) {
    return {
      args: [
        '--apple-id',
        process.env.APPLE_ID,
        '--password',
        process.env.APPLE_PASSWORD,
        '--team-id',
        process.env.APPLE_TEAM_ID,
      ],
      // 不打印账号本身：构建日志可能被贴到 issue 或公开 CI。
      label: 'Apple ID',
    };
  }
  if (process.env.APPLE_API_KEY && process.env.APPLE_API_ISSUER && process.env.APPLE_API_KEY_PATH) {
    return {
      args: [
        '--key',
        process.env.APPLE_API_KEY_PATH,
        '--key-id',
        process.env.APPLE_API_KEY,
        '--issuer',
        process.env.APPLE_API_ISSUER,
      ],
      label: 'API Key',
    };
  }
  return null;
}

// notarytool goes through a proxy badly (MotionKeep hit this); strip the usual
// variables for the submission only. pnpm also sets __CF_USER_TEXT_ENCODING,
// which makes notarytool crash while formatting output (SIGBUS).
function withoutProxyEnv() {
  const env = { ...process.env };
  for (const key of [
    'http_proxy',
    'https_proxy',
    'all_proxy',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
    '__CF_USER_TEXT_ENCODING',
  ]) {
    delete env[key];
  }
  return env;
}

function waitForNotarization(id, credentials) {
  const deadline = Date.now() + notaryTimeoutMinutes * 60 * 1000;
  for (;;) {
    let status = '';
    try {
      const raw = capture(
        'xcrun',
        ['notarytool', 'info', id, '--output-format', 'json', ...credentials.args],
        desktop,
        withoutProxyEnv(),
      );
      status = JSON.parse(raw).status ?? '';
    } catch (error) {
      log(`查询公证状态失败，重试：${errorSummary(error)}`);
    }
    if (status === 'Accepted') {
      log(`公证通过（${id}）`);
      return;
    }
    if (status === 'Invalid' || status === 'Rejected') {
      let detail = '';
      try {
        detail = capture('xcrun', ['notarytool', 'log', id, ...credentials.args], desktop, withoutProxyEnv());
      } catch {
        /* 日志拿不到就只报状态 */
      }
      fail(`公证未通过（${status}）${detail ? `：\n${detail}` : ''}`);
    }
    if (Date.now() > deadline) fail(`公证等待超时（${id}：${status || '未知状态'}）`);
    execFileSync('sleep', ['15']);
  }
}

function notarize(file, label, credentials, stapleTarget = file) {
  log(`提交 ${label} 到 Apple 公证（${credentials.label}，可能需要几分钟）`);
  // notarytool 1.1.0 的 --wait 轮询时会偶发 SIGBUS；提交后自己查状态。
  // 上传出错时它会在 SwiftNIO 线程上递归格式化错误，最终栈溢出（SIGBUS）。
  // 崩溃的提交只创建了记录，上传并没有完成，history 里的 id 永远停在
  // In Progress；只能重新上传，不能复用。
  let id = '';
  for (let attempt = 1; ; attempt++) {
    try {
      const uploaded = capture(
        'xcrun',
        ['notarytool', 'submit', file, '--no-wait', '--no-progress', ...credentials.args],
        desktop,
        withoutProxyEnv(),
      );
      id = uploaded.match(/\bid:\s*([0-9a-f-]{36})/i)?.[1] ?? '';
      if (!id) fail(`公证提交没有返回 id：\n${redactSecrets(uploaded.trim())}`);
      break;
    } catch (error) {
      if (attempt >= 6) fail(`公证提交失败：${errorSummary(error)}`);
      log(`公证提交失败（${error.signal ?? error.status ?? '未知'}），第 ${attempt} 次重试`);
      execFileSync('sleep', ['15']);
    }
  }
  log(`公证提交 ${id}，等待 Apple 处理`);
  waitForNotarization(id, credentials);
  // 提交的是 zip 时，票据要钉在解压后的 app 上；dmg 则钉在镜像本身。
  log(`staple ${label}`);
  run('xcrun', ['stapler', 'staple', stapleTarget]);
  run('xcrun', ['stapler', 'validate', stapleTarget]);
}

const identity = detectSigningIdentity();
const credentials = notaryCredentials();
const notarizing = Boolean(identity && credentials && !skipNotarize);

log(`目标架构 ${targetArch}`);
// app-update.yml 随签名一起发布；URL 与 release 脚本用的常量分叉会让更新
// 悄悄指向另一个仓库，所以在打包前就对一遍。
const feedConfig = readFileSync(path.join(desktop, 'app-update.yml'), 'utf8');
const feedLine = feedConfig
  .split('\n')
  .map((line) => line.trim())
  .find((line) => line.startsWith('url:'));
if (feedLine?.slice('url:'.length).trim() !== FEED_BASE) {
  fail(`app-update.yml 的 url 与 update-feed.mjs 不一致：${feedLine ?? '(缺少 url)'}`);
}
if (identity) {
  log(`签名身份 ${identity}`);
} else {
  log('未找到 Developer ID 证书，退回 ad-hoc 签名');
}
if (skipNotarize) {
  log('--no-notarize：跳过公证');
} else if (!credentials) {
  log('缺少公证凭据，跳过公证');
}

const outputDir = path.join(outputRoot, `mac-${targetArch}`);
const appPath = path.join(outputDir, 'Hermit.app');
// 续跑：app / dmg 已经打好，只差等已提交的公证结果。
const resuming = Boolean(resumeAppId || resumeDmgId);
const reusing = resuming || reuseApp;
if (reusing) {
  if (!notarizing) fail('--resume-app / --resume-dmg / --reuse-app 需要 Developer ID 与公证凭据');
  log(
    reuseApp
      ? `复用已打包的 app（${path.relative(repoRoot, appPath)}）`
      : `续跑公证（app ${resumeAppId ?? '已公证'}，dmg ${resumeDmgId ?? '未提交'}）`,
  );
} else {
  log(`打包 server + web（stage: ${stageDir}）`);
  const stageArgs = [
    path.join(desktop, 'scripts', 'stage-server.mjs'),
    `--platform=${targetPlatform}`,
    `--arch=${targetArch}`,
    `--stage-dir=${stageDir}`,
  ];
  if (skipWebBuild) stageArgs.push('--skip-web-build');
  run(process.execPath, stageArgs, repoRoot);
  const stageNode = validateStageNode(stageDir);
  if (identity) {
    // extraResources are copied into the app; sign the source Node with the
    // same identity/entitlements before builder so the copied binary is
    // covered even if builder skips extraResources for code signing.
    log('签名 stage/node 二进制（hardened runtime + entitlements）');
    codesignNode(stageNode, identity);
  }

  if (skipMainBuild) {
    for (const name of ['main.js', 'preload.js']) {
      const file = path.join(desktop, 'electron', 'dist', name);
      if (!existsSync(file)) fail(`--skip-main-build 但缺少 ${file}`);
    }
    log('跳过 Electron main 编译（复用现有 electron/dist）');
  } else {
    log('编译 Electron main');
    run(process.execPath, [path.join(desktop, 'scripts', 'build-main.mjs')]);
  }

  log('electron-builder');
  const builderEnv = { ...process.env, HERMIT_STAGE_DIR: stageForBuilder };
  if (identity) {
    // electron-builder rejects the "Developer ID Application:" prefix in
    // CSC_NAME and picks the certificate from the remainder itself.
    builderEnv.CSC_NAME = identity.replace(/^Developer ID Application:\s*/, '');
  } else {
    builderEnv.CSC_IDENTITY_AUTO_DISCOVERY = 'false';
  }
  run(
    path.join(desktop, 'node_modules', '.bin', 'electron-builder'),
    ['--mac', 'dir', `--${targetArch}`, `--config.directories.output=${outputRoot}`],
    desktop,
    builderEnv,
  );

  // electron-builder names the x64 output `dist/mac` and arm64 `dist/mac-arm64`.
  // Normalize both to `mac-<arch>` so the two builds read the same way.
  const builtDir = path.join(outputRoot, targetArch === 'x64' ? 'mac' : `mac-${targetArch}`);
  if (builtDir !== outputDir) {
    if (!existsSync(builtDir)) fail(`electron-builder 未产出 ${builtDir}`);
    rmSync(outputDir, { recursive: true, force: true });
    renameSync(builtDir, outputDir);
  }
}

const resources = path.join(appPath, 'Contents', 'Resources');
if (!existsSync(appPath)) fail(`未找到 ${appPath}`);

// The desktop window's own UI is packaged separately from the server's
// stage/web/dist. Both must be present: the window reads Resources/ui, the
// server serves its own copy to browsers and phones.
const uiDir = path.join(resources, 'ui');
if (!existsSync(path.join(uiDir, 'index.html'))) fail(`包内缺少 Resources/ui/index.html`);
try {
  if (!statSync(path.join(uiDir, 'assets')).isDirectory()) fail(`包内缺少 Resources/ui/assets 目录`);
} catch {
  fail(`包内缺少 Resources/ui/assets 目录`);
}
if (!existsSync(path.join(resources, 'stage', 'web', 'dist', 'index.html'))) {
  fail('包内缺少 stage/web/dist/index.html（server 自带 UI）');
}

// node-pty cannot spawn without the executable bit. stage-server already fixed
// the target arch's copy; this keeps a hand-copied stage working too.
const shippedStage = path.join(resources, 'stage');
const helpers = findByPathSuffix(
  shippedStage,
  (file) =>
    file.includes(`${path.sep}prebuilds${path.sep}${targetPlat}${path.sep}`) && path.basename(file) === 'spawn-helper',
);
if (helpers.length === 0) fail(`包内缺少 node-pty spawn-helper（${targetPlat}）`);
for (const helper of helpers) chmodSync(helper, 0o755);

// The platform CLI binary is the one thing a missing copy would only reveal on
// the first run.
const claude = findByPathSuffix(
  path.join(shippedStage, 'server', 'node_modules'),
  (file) => path.basename(file) === 'claude' && file.includes(`claude-agent-sdk-${targetPlat}`),
)[0];
if (!claude || !executable(claude)) fail('包内缺少可执行的 claude 二进制');
if (!binaryMatchesFormat(claude, targetPlatform, targetArch)) {
  fail(`claude 二进制架构不符：期望 ${targetPlat}，实际 ${describeBinaryFormat(claude)}`);
}
assertAnthropicClaude(claude);
const shippedNode = path.join(shippedStage, 'node', nodeBinaryPath(targetPlatform));
if (!existsSync(shippedNode)) fail('包内缺少 stage/node 二进制');
if (!executable(shippedNode)) fail('包内 stage/node 二进制不可执行');
if (!binaryMatchesFormat(shippedNode, targetPlatform, targetArch)) {
  fail(`stage/node 二进制架构不符：期望 ${targetPlat}，实际 ${describeBinaryFormat(shippedNode)}`);
}

if (identity) {
  // electron-builder signed with hardened runtime + entitlements. Verify the
  // whole bundle, including the staged Node and other binaries it had to sign.
  run('codesign', ['--verify', '--deep', '--strict', '--verbose=2', appPath], repoRoot);
  run('codesign', ['-dv', '--verbose=4', appPath], repoRoot);
  assertSignedNode(shippedNode, identity);

  // signIgnore must leave the Claude Code binary untouched. Re-check the copy
  // that actually ships, not just the stage.
  assertAnthropicClaude(claude);
} else {
  log('ad-hoc 签名（仅本地验证，不可发布）');
  // Fast local builds must also cover stage/node; re-sign it ad-hoc before the
  // deep app signature so the seal includes the Node binary.
  run('codesign', ['--force', '--sign', '-', shippedNode], repoRoot);
  run('codesign', ['--verify', '--strict', shippedNode], repoRoot);
  chmodSync(shippedNode, 0o755);
  run('codesign', ['--force', '--deep', '--sign', '-', appPath], repoRoot);
  run('codesign', ['--verify', '--deep', '--strict', appPath], repoRoot);
  run('codesign', ['-dv', '--verbose=4', appPath], repoRoot);
  run('codesign', ['-dv', '--verbose=4', shippedNode], repoRoot);
}

// Notarize the app before packaging the dmg, so the copy inside the image
// already carries its ticket (MotionKeep's order).
if (resumeAppId) {
  log(`复用已提交的 app 公证 ${resumeAppId}`);
  waitForNotarization(resumeAppId, credentials);
  log(`staple ${targetArch} app`);
  run('xcrun', ['stapler', 'staple', appPath]);
  run('xcrun', ['stapler', 'validate', appPath]);
  rmSync(path.join(outputRoot, `.Hermit-${targetArch}.zip`), { force: true });
} else if (reuseApp) {
  // 复用已签名的 app，重新提交一次公证（上传失败后重试走这里）。
  const zipPath = path.join(outputRoot, `.Hermit-${targetArch}.zip`);
  rmSync(zipPath, { force: true });
  run('ditto', ['-c', '-k', '--keepParent', appPath, zipPath]);
  notarize(zipPath, `${targetArch} app`, credentials, appPath);
  rmSync(zipPath, { force: true });
} else if (resuming) {
  // 只续跑 dmg 时 app 早已 staple；确认一次，避免把没票据的 app 打进 dmg。
  run('xcrun', ['stapler', 'validate', appPath]);
} else if (notarizing) {
  const zipPath = path.join(outputRoot, `.Hermit-${targetArch}.zip`);
  rmSync(zipPath, { force: true });
  run('ditto', ['-c', '-k', '--keepParent', appPath, zipPath]);
  notarize(zipPath, `${targetArch} app`, credentials, appPath);
  rmSync(zipPath, { force: true });
}

const dmgPath = path.join(outputRoot, `Hermit-${appVersion}-${targetArch}.dmg`);
if (resumeDmgId) {
  if (!existsSync(dmgPath)) fail(`--resume-dmg 需要已生成的 ${dmgPath}`);
  log(`复用已提交的 dmg 公证 ${resumeDmgId}`);
  waitForNotarization(resumeDmgId, credentials);
  run('xcrun', ['stapler', 'staple', dmgPath]);
  run('xcrun', ['stapler', 'validate', dmgPath]);
} else if (skipDmg) {
  // 本地验证装的是 .app（install.mjs 直接 ditto bundle），镜像没有用处。
  // 不删已有文件：上一轮公证过的 dmg 可能还要用，只是这里不再重新生成。
  log(existsSync(dmgPath) ? '--no-dmg：跳过 dmg，保留已有文件（未重新生成）' : '--no-dmg：跳过 dmg');
} else {
  log('生成 dmg');
  const dmgRoot = path.join(outputRoot, `.dmg-${targetArch}`);
  rmSync(dmgPath, { force: true });
  rmSync(dmgRoot, { recursive: true, force: true });
  mkdirSync(dmgRoot, { recursive: true });
  // clonefile：同卷上几乎不花时间，避免为 dmg 真复制一份 600MB 的 app。
  execFileSync('cp', ['-Rc', appPath, path.join(dmgRoot, 'Hermit.app')]);
  // 标准拖拽布局：挂载后旁边有一个 Applications 快捷方式。
  execFileSync('ln', ['-s', '/Applications', path.join(dmgRoot, 'Applications')]);
  try {
    run('hdiutil', ['create', '-volname', 'Hermit', '-srcfolder', dmgRoot, '-ov', '-format', 'UDZO', dmgPath]);
  } finally {
    rmSync(dmgRoot, { recursive: true, force: true });
  }

  if (identity) {
    // A notarized dmg should carry its own signature, not just the app inside.
    run('codesign', ['--force', '--timestamp', '--sign', identity, dmgPath], repoRoot);
  }
  if (notarizing) {
    notarize(dmgPath, `${targetArch} dmg`, credentials);
  }
}

// Squirrel.Mac installs from a zip of the .app, fetched by electron-updater.
// It must be built from the already-stapled bundle; re-zipping before
// notarization would ship an app whose ticket only resolves online.
if (skipZip) {
  log('--no-zip：跳过更新归档');
} else {
  const version = capture('/usr/libexec/PlistBuddy', [
    '-c',
    'Print :CFBundleShortVersionString',
    path.join(appPath, 'Contents', 'Info.plist'),
  ]).trim();
  // The filename must contain the arch: MacUpdater filters `files[]` by
  // looking for "arm64" and otherwise assumes x64.
  const archiveName = `Hermit-${version}-${targetArch}-mac.zip`;
  const archivePath = path.join(outputRoot, archiveName);
  const updateMetaPath = path.join(outputRoot, `update-mac-${targetArch}.json`);
  log(`生成更新归档 ${archiveName}`);
  rmSync(archivePath, { force: true });
  rmSync(`${archivePath}.blockmap`, { force: true });
  run('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', appPath, archivePath], repoRoot);
  const blockmap = await buildBlockMap(archivePath, 'gzip', `${archivePath}.blockmap`);
  writeFileSync(
    updateMetaPath,
    `${JSON.stringify(
      {
        arch: targetArch,
        version,
        file: archiveName,
        sha512: blockmap.sha512,
        size: blockmap.size,
        blockMapSize: statSync(`${archivePath}.blockmap`).size,
        releaseDate: new Date().toISOString(),
      },
      null,
      2,
    )}\n`,
  );
  log(`更新归档 ${archivePath}（${Math.round(blockmap.size / 1024 / 1024)}MB）`);
}

console.log(`\n[dist:${targetArch}] 完成：`);
console.log(`  stage ${stageDir}`);
console.log(`  app  ${appPath}`);
console.log(`  dmg  ${skipDmg ? '跳过' : dmgPath}`);
console.log(`  zip  ${skipZip ? '跳过' : path.join(outputRoot, 'Hermit-*-mac.zip')}`);
console.log(`  签名 ${identity ?? 'ad-hoc'}`);
console.log(`  公证 ${notarizing ? '已提交并 staple' : '未公证'}`);
console.log(`  claude  ${Math.round(statSync(claude).size / 1024 / 1024)}MB`);
