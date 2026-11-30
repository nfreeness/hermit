#!/usr/bin/env node
/**
 * 发布 macOS 桌面版，CHANGELOG 经人工审核后才提交：
 *   准备 → 停下审核 → 继续 → 检查 → 构建 → 打 tag → 建 Release → 验证 feed
 *
 * `pnpm release <version>` 只同步版本号、递增构建号，并把 CHANGELOG 草稿写到
 * tmp/，不提交、不构建。用户审阅并把最终内容写进 CHANGELOG.md 后，
 * `--continue` 才把版本号和 CHANGELOG 放进同一个发布提交，跑 `pnpm verify`，
 * 再 ff 合并到 main 推送；main 的 ruleset 对维护者开了 bypass。
 *
 *   pnpm release 0.1.15                    准备到审核点，不提交
 *   pnpm release 0.1.15 --continue         审核后继续：提交 → 检查 → 构建 → 发布 → 验证 feed
 *   pnpm release 0.1.15 --dry-run          只校验并打印计划
 *   pnpm release 0.1.15 --skip-build       复用 desktop/dist 里的产物
 *   pnpm release 0.1.15 --skip-checks      跳过 pnpm verify
 *   pnpm release 0.1.15 --skip-prepare     版本与 CHANGELOG 已提交，只发布
 *   pnpm release 0.1.15 --notes=tmp/n.md   用指定文件作为 Release 说明（不改 CHANGELOG）
 *   pnpm release 0.1.15 --yes              跳过交互确认（非 TTY 时必须）
 *
 * 发布完成后重启 Hermit：启动延迟后会检查更新并显示下载入口。
 *
 * 以后补 Linux / Windows 时，在 collectAssets 里按平台加产物和清单，并把
 * 构建命令换掉；不要把 mac 专用的公证、dmg 判断写进通用流程。
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'desktop', 'dist');
const changelogPath = path.join(root, 'CHANGELOG.md');
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
/** 准备版本时只提交这些文件，不夹带工作区里的其他改动。 */
const VERSION_FILES = [
  'package.json',
  'server/package.json',
  'desktop/package.json',
  'app/android/app/build.gradle',
  'app/ios/project.yml',
  'CHANGELOG.md',
];
const CHECKSUM_FILE = 'SHA256SUMS.txt';

const argv = process.argv.slice(2);

if (argv.includes('-h') || argv.includes('--help')) {
  printUsage();
  process.exit(0);
}

const version = argv.find((arg) => !arg.startsWith('-'));
const dryRun = argv.includes('--dry-run');
const skipBuild = argv.includes('--skip-build');
const skipChecks = argv.includes('--skip-checks');
const skipPrepare = argv.includes('--skip-prepare');
const continueFlag = argv.includes('--continue');
const prepareFlag = argv.includes('--prepare');
const assumeYes = argv.includes('--yes');
const notesFile = optionValue('--notes=');

if (argv.includes('--notes=')) fail('--notes= 后面需要文件路径。');
if (prepareFlag && continueFlag) fail('--prepare 与 --continue 不能同时使用。');
if (!version || !SEMVER.test(version)) {
  fail(`版本号不合法：${version ?? '(未指定)'}（应形如 0.1.15 或 0.2.0-beta.1）`);
}

const tag = `v${version}`;
const releaseBranch = `chore/release-${version}`;
const isPrerelease = version.includes('-');

const rootVersion = readJson(path.join(root, 'package.json')).version;
const hasSection = changelogHasSection(version);

if (argv.includes('--print-changelog')) {
  console.log(generateSection(version));
  process.exit(0);
}

if (dryRun) {
  await printPlan();
  process.exit(0);
}

// 默认只准备到审核点：版本号和 CHANGELOG 在用户确认前不提交。
if (!continueFlag && !skipPrepare) {
  prepareRelease();
  console.log('\n已停在审核点：版本号已同步，CHANGELOG 没有自动写入。');
  console.log(`请审阅并修改 CHANGELOG.md 的 ## [${version}] 段落；确认后运行：`);
  console.log(`  pnpm release ${version} --continue`);
  process.exit(0);
}

if (!changelogHasSection(version)) {
  fail(`CHANGELOG.md 还没有 ## [${version}] 段落。先按审核后的内容写进去，再运行 --continue。`);
}
const notesPreview = extractNotes(version);
if (!notesPreview) fail(`CHANGELOG.md 的 ## [${version}] 段落是空的；先补上发布说明。`);

step('发布说明（来自 CHANGELOG，需人工确认）');
console.log(notesPreview);

if (!assumeYes) {
  if (!process.stdin.isTTY) fail('当前不是交互终端；用户确认后加 --yes 重跑。');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(`\n即将发布 ${tag}（tag 推送后不能删除或改指向）。确认 CHANGELOG 已经审核？[y/N] `);
  rl.close();
  if (!/^y(es)?$/i.test(answer.trim())) fail('已取消。');
}

if (skipPrepare) {
  if (rootVersion !== version) {
    fail(`--skip-prepare 要求根 package.json 已是 ${version}，当前是 ${rootVersion}。`);
  }
  verifyReadyState();
} else {
  continueRelease();
}

const notes = notesFile ? readNotesFile(notesFile) : extractNotes(version);
if (!notes) fail(`CHANGELOG.md 没有 ## [${version}] 段落；Release 说明以它为准。`);

const releaseHead = checkTagsAndRelease();

if (!skipBuild) {
  step('构建、签名并公证（pnpm desktop:release）');
  run('pnpm', ['desktop:release'], { stdio: 'inherit' });
} else {
  step('跳过构建，检查已有产物');
}

await checkArtifacts();
checkNotarization();
await writeChecksums();
pushTag(tag, releaseHead);
createRelease(tag, notes);
await verifyFeed(version);

console.log(`\n发布完成：${releaseUrl(tag)}`);
console.log('重启 Hermit 后会在启动延迟内检查更新并显示下载入口。');
console.log('旧 Release 不要删——差分更新需要旧 tag 的 blockmap。');

function prepareRelease() {
  step('准备版本');

  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']).trim();
  if (branch !== 'main') fail(`发布必须从 main 开始，当前在 ${branch}。`);
  if (git(['status', '--porcelain']).trim()) fail('工作区有未提交的改动；先提交或收起，再发布。');
  if (rootVersion === version) {
    fail(`main 的版本已经是 ${version}。继续发布用 --continue；已合并只差上传用 --skip-prepare。`);
  }

  git(['fetch', '--quiet', 'origin', 'main']);
  if (git(['rev-parse', 'HEAD']).trim() !== git(['rev-parse', 'origin/main']).trim()) {
    fail('本地 main 与 origin/main 不一致；先同步再发布。');
  }

  if (git(['branch', '--list', releaseBranch]).trim()) {
    // 上次失败可能留下了已提交的修复或手改过的 CHANGELOG；-D 会把它们从
    // 分支引用上丢掉，只能靠 reflog 找回。
    const ahead = Number(git(['rev-list', '--count', `main..${releaseBranch}`]).trim());
    if (ahead > 0) {
      fail(`本地分支 ${releaseBranch} 比 main 多 ${ahead} 个提交；先合并、改名或删除它，避免丢失上次的改动。`);
    }
    git(['branch', '-d', releaseBranch]);
  }

  console.log(`  创建 ${releaseBranch}`);
  git(['switch', '-c', releaseBranch]);

  run('pnpm', ['version:set', version], { stdio: 'inherit' });
  bumpBuildNumbers();

  if (changelogHasSection(version)) {
    step('审阅已有 CHANGELOG 段落');
    const existing = extractNotes(version);
    if (!existing) fail(`CHANGELOG.md 的 ## [${version}] 段落是空的；先补上发布说明。`);
    console.log(existing);
    console.log('\n  CHANGELOG.md 已有该版本段落，会原样使用；要改就直接编辑它。');
    return;
  }

  step('生成 CHANGELOG 草稿（不写入 CHANGELOG.md）');
  const draft = writeChangelogDraft(version);
  console.log(draft.section);
  console.log(`\n  草稿已写到 ${path.relative(root, draft.path)}，只是参考。`);
  console.log(`  请把审核后的内容写进 CHANGELOG.md，标题格式：## [${version}] - ${localDate()}`);
}

/**
 * 审核后的第二步：提交版本号与 CHANGELOG，跑检查，合并到 main。
 * 支持两种状态：还在 release 分支（正常），或已经合并但上传中断（在 main）。
 */
function continueRelease() {
  step('继续发布（审核后）');

  if (!changelogHasSection(version)) {
    fail(`CHANGELOG.md 还没有 ## [${version}] 段落。先写发布说明，再运行 --continue。`);
  }
  if (!extractNotes(version)) fail(`CHANGELOG.md 的 ## [${version}] 段落是空的；先补上发布说明。`);

  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']).trim();

  if (branch === releaseBranch) {
    // porcelain 的首行带前导空格（` M path`），trim() 会把它吃掉，导致路径少一个字符。
    const dirty = git(['status', '--porcelain']).trimEnd();
    const unexpected = (dirty ? dirty.split('\n') : [])
      .map((line) => line.slice(3).trim())
      .filter((file) => !VERSION_FILES.includes(file));
    if (unexpected.length) {
      fail(`工作区有发布文件之外的改动：\n${unexpected.map((file) => `  ${file}`).join('\n')}\n先提交或收起，再继续。`);
    }

    git(['add', ...VERSION_FILES]);
    if (git(['diff', '--cached', '--name-only']).trim()) {
      step('提交版本与 CHANGELOG');
      git(['commit', '-m', `chore(release): 发布 ${version}`]);
    } else {
      // 上次可能已经提交（例如 verify 失败后重跑），不能重复递增构建号。
      const subject = git(['log', '-1', '--format=%s']).trim();
      if (subject !== `chore(release): 发布 ${version}`) {
        fail(`没有待提交的发布改动；先运行 pnpm release ${version} 准备版本。`);
      }
      console.log('  复用已提交的发布改动');
    }

    if (!skipChecks) {
      step('发布前检查（pnpm verify）');
      run('pnpm', ['verify'], { stdio: 'inherit' });
    }

    step('合并到 main 并推送');
    git(['switch', 'main']);
    git(['merge', '--ff-only', releaseBranch]);
    git(['push', 'origin', 'main']);
    git(['branch', '-d', releaseBranch]);
    console.log(`  main 已更新到 ${version}`);
    return;
  }

  if (branch === 'main') {
    if (rootVersion !== version) {
      fail(`当前 main 的版本是 ${rootVersion}，不是 ${version}；先运行 pnpm release ${version} 准备版本。`);
    }
    if (git(['status', '--porcelain']).trim()) fail('工作区有未提交的改动；先提交或收起，再继续。');

    if (!skipChecks) {
      step('发布前检查（pnpm verify）');
      run('pnpm', ['verify'], { stdio: 'inherit' });
    }

    step('推送 main');
    git(['fetch', '--quiet', 'origin', 'main']);
    const head = git(['rev-parse', 'HEAD']).trim();
    const remote = git(['rev-parse', 'origin/main']).trim();
    if (head === remote) {
      console.log('  main 已在远端');
    } else {
      const ahead = Number(git(['rev-list', '--count', 'origin/main..main']).trim());
      if (ahead <= 0) fail('本地 main 与 origin/main 不一致；先同步再发布。');
      git(['push', 'origin', 'main']);
      console.log('  已推送 main');
    }
    return;
  }

  fail(`--continue 需要在 ${releaseBranch} 或 main 上运行，当前在 ${branch}。`);
}

function verifyReadyState() {
  step('校验发布状态');

  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']).trim();
  check(`当前分支是 ${branch}，不是 main`, branch !== 'main');
  check('工作区有未提交的改动，先提交或收起', git(['status', '--porcelain']).trim().length > 0);

  const head = git(['rev-parse', 'HEAD']).trim();
  try {
    git(['fetch', '--quiet', 'origin', 'main']);
    const remote = git(['rev-parse', 'origin/main']).trim();
    check('本地 main 与 origin/main 不一致，先同步', remote !== head);
  } catch {
    check('无法读取 origin/main，确认远端可用', true);
  }

  if (!skipChecks) {
    step('发布前检查（pnpm verify）');
    run('pnpm', ['verify'], { stdio: 'inherit' });
  }
}

function checkTagsAndRelease() {
  step('校验 tag 与 Release');

  const head = git(['rev-parse', 'HEAD']).trim();
  const localTag = git(['tag', '--list', tag]).trim();
  if (localTag) {
    const tagged = git(['rev-list', '-n', '1', tag]).trim();
    if (tagged !== head) {
      fail(
        `本地已存在 ${tag}，但它指向 ${tagged.slice(0, 8)}，不是当前 HEAD ${head.slice(0, 8)}。\ntag ruleset 不允许改指向；确需重打时先在 Settings → Rules 临时停用 ruleset。`,
      );
    }
    warn(`本地已有 ${tag} 且指向 HEAD，将复用它继续发布。`);
  }

  const remote = remoteTag(tag);
  if (remote.exists) {
    if (remote.sha !== head) {
      fail(`远端 ${tag} 指向 ${String(remote.sha).slice(0, 8)}，不是当前 HEAD ${head.slice(0, 8)}；tag 不能改指向。`);
    }
    warn(`远端已有 ${tag} 且指向 HEAD，将跳过打 tag，只补传 Release 产物。`);
  }

  if (spawnSync('gh', ['auth', 'status'], { cwd: root, stdio: 'ignore' }).status !== 0) {
    fail('gh 未安装或未登录；确认 gh 可用并运行 gh auth login。');
  }
  if (spawnSync('gh', ['release', 'view', tag], { cwd: root, stdio: 'ignore' }).status === 0) {
    warn(`Release ${tag} 已存在，产物会用 --clobber 覆盖上传。`);
  }

  return head;
}

async function checkArtifacts() {
  step('检查产物');
  for (const name of collectAssets(version)) {
    if (!existsSync(path.join(dist, name))) {
      fail(`缺少产物 desktop/dist/${name}${skipBuild ? '' : '；构建没有完成'}`);
    }
  }

  // --skip-build 复用上一次构建的产物：按两个架构的 meta 重算清单，并逐项核对
  // size / sha512，避免清单与 zip 不同源。跨次构建的残留产物不能这样发。
  if (skipBuild) {
    run(process.execPath, [path.join(root, 'desktop', 'scripts', 'update-manifest.mjs')], {
      stdio: 'inherit',
    });
  }

  const manifest = readFileSync(path.join(dist, 'latest-mac.yml'), 'utf8');
  if (!manifestHasVersion(manifest, version)) {
    fail('desktop/dist/latest-mac.yml 的 version 与将要发布的版本不一致；重跑构建。');
  }

  for (const arch of ['arm64', 'x64']) {
    if (!manifest.includes(`Hermit-${version}-${arch}-mac.zip`)) {
      fail(`latest-mac.yml 缺少 ${arch} 的更新包；两个架构都必须发布。`);
    }
    const meta = readJson(path.join(dist, `update-mac-${arch}.json`));
    const zipPath = path.join(dist, meta.file);
    if (statSync(zipPath).size !== meta.size) {
      fail(`${meta.file} 的大小与构建记录不一致；产物被替换过，重新构建。`);
    }
    const digest = await sha512Base64(zipPath);
    if (digest !== meta.sha512) {
      fail(`${meta.file} 的 sha512 与构建记录不一致；产物被替换过，重新构建。`);
    }
  }
}

async function sha512Base64(file) {
  const hash = createHash('sha512');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('base64');
}

/** 发布包必须是 Developer ID 签名并公证的 dmg；ad-hoc 签名会被 Gatekeeper 拦。 */
function checkNotarization() {
  step('校验签名与公证');
  for (const arch of ['arm64', 'x64']) {
    const dmg = path.join(dist, `Hermit-${version}-${arch}.dmg`);
    const result = spawnSync('xcrun', ['stapler', 'validate', dmg], { cwd: root, encoding: 'utf8' });
    if (result.status !== 0) {
      if (result.stdout) process.stderr.write(result.stdout);
      if (result.stderr) process.stderr.write(result.stderr);
      fail(`${path.basename(dmg)} 没有公证票据；发布包必须用 Developer ID 签名并公证。`);
    }
    console.log(`  ${path.basename(dmg)} 已公证`);
  }
}

/**
 * 手动下载与包管理器用的校验和。自动更新不读它：更新器只校验
 * `latest-mac.yml` 里的 sha512，签名与公证负责来源可信。
 */
function checksumTargets(target) {
  const names = [];
  for (const arch of ['arm64', 'x64']) names.push(`Hermit-${target}-${arch}.dmg`);
  for (const arch of ['arm64', 'x64']) names.push(`Hermit-${target}-${arch}-mac.zip`);
  names.push('latest-mac.yml');
  return names;
}

async function writeChecksums() {
  step('生成校验和');
  const lines = [];
  for (const name of checksumTargets(version)) {
    lines.push(`${await sha256Hex(path.join(dist, name))}  ${name}`);
  }
  writeFileSync(path.join(dist, CHECKSUM_FILE), `${lines.join('\n')}\n`);
  console.log(`  ${CHECKSUM_FILE}：${lines.length} 个文件`);
}

async function sha256Hex(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

function pushTag(target, expectedHead) {
  step(`打 tag ${target}`);

  // 构建和公证可能跑几十分钟；期间若有别的会话切分支或提交，tag 会指向
  // 未构建的提交，而 tag ruleset 不允许改指向。
  const head = git(['rev-parse', 'HEAD']).trim();
  if (head !== expectedHead) {
    fail(`构建期间 HEAD 从 ${expectedHead.slice(0, 8)} 变成 ${head.slice(0, 8)}；tag 会指向未构建的提交，中止。`);
  }

  const remote = remoteTag(target);
  if (!git(['tag', '--list', target]).trim()) {
    git(['tag', '-a', target, '-m', `Hermit ${version}`]);
  } else {
    console.log(`  复用已有本地 tag ${target}`);
  }

  if (remote.exists) {
    console.log('  远端已有该 tag，跳过推送');
  } else {
    git(['push', 'origin', target]);
    console.log(`  已推送 ${target}`);
  }
}

function createRelease(target, notesText) {
  step(`创建或补传 Release ${target}`);
  if (spawnSync('gh', ['release', 'view', target], { cwd: root, stdio: 'ignore' }).status !== 0) {
    // 预发布不标 latest：latest/download/ 必须继续指向正式版，否则正式版用户
    // 检查更新时会看到更高版本的 beta。
    const channel = isPrerelease ? '--prerelease' : '--latest';
    gh(['release', 'create', target, channel, '--title', target, '--notes', notesText]);
  }
  const assets = [...collectAssets(version), CHECKSUM_FILE].map((name) => path.join(dist, name));
  gh(['release', 'upload', target, ...assets, '--clobber']);
}

/** 发布后等 feed 返回新清单；失败只提醒，不推翻已完成的发布。 */
async function verifyFeed(target) {
  step('验证更新 feed');
  const feed = await loadFeed();
  if (!feed) return;

  // 预发布不标 latest，latest/download/ 仍是正式版；只能验证该 tag 自己的资产。
  const url = isPrerelease ? `${feed.releaseAssetBase(target)}latest-mac.yml` : `${feed.FEED_BASE}latest-mac.yml`;
  for (let attempt = 1; attempt <= 12; attempt++) {
    const result = spawnSync('curl', ['-fsSL', url], { encoding: 'utf8' });
    if (result.status === 0 && manifestHasVersion(result.stdout, target)) {
      console.log(`  ${url} → ${target}`);
      return;
    }
    console.log(`  feed 尚未返回新版本（${attempt}/12），5 秒后重试`);
    spawnSync('sleep', ['5']);
  }
  warn('feed 仍未返回新版本；GitHub 可能有缓存延迟，稍后手动确认。');
}

async function printPlan() {
  step(`发布计划 ${version}`);

  if (rootVersion !== version) {
    console.log(`  版本       ${rootVersion} → ${version}（将运行 pnpm version:set）`);
  } else {
    console.log(`  版本       ${version}（已同步）`);
  }
  console.log(`  CHANGELOG  ${hasSection ? '已有该版本段落，仍需人工确认' : '需人工撰写；准备时只生成 tmp/ 草稿'}`);
  console.log(`  审核       准备后停住，pnpm release ${version} --continue 才提交`);
  console.log(`  构建号     Android versionCode / iOS CURRENT_PROJECT_VERSION 各 +1`);
  console.log(`  分支       main → ${releaseBranch} → ff 合并回 main 并推送`);
  console.log(`  检查       ${skipChecks ? '跳过' : 'pnpm verify'}`);
  console.log(`  构建       ${skipBuild ? '跳过，复用 desktop/dist' : 'pnpm desktop:release'}`);
  console.log(`  Release    ${isPrerelease ? '预发布，不标 latest' : '正式版，勾选 latest'}`);
  console.log(`  说明       ${notesFile ? notesFile : 'CHANGELOG.md 该版本段落（人工审核）'}`);
  console.log('  上传：');
  for (const name of [...collectAssets(version), CHECKSUM_FILE]) console.log(`    ${name}`);
  const feed = await loadFeed();
  const feedUrl = feed
    ? `${isPrerelease ? feed.releaseAssetBase(version) : feed.FEED_BASE}latest-mac.yml`
    : '<feed>latest-mac.yml';
  console.log(`  验证       ${feedUrl}`);
  console.log('\n--dry-run：没有改文件、提交、构建、打 tag 或上传。');
}

async function loadFeed() {
  try {
    return await import(pathToFileURL(path.join(root, 'desktop', 'update-feed.mjs')).href);
  } catch (error) {
    warn(`读不到 desktop/update-feed.mjs：${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/** 只生成参考草稿，不碰 CHANGELOG.md：最终段落必须由人审阅后写入。 */
function writeChangelogDraft(target) {
  const section = generateSection(target);
  const dir = path.join(root, 'tmp');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `release-${target}-changelog.md`);
  writeFileSync(file, `${section}\n`);
  return { section, path: file };
}

function generateSection(target) {
  // 没有历史 tag 时从第一条提交开始，不阻断发布。
  const described = spawnSync('git', ['describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*'], {
    cwd: root,
    encoding: 'utf8',
  });
  const lastTag = described.status === 0 ? described.stdout.trim() : '';
  const range = lastTag ? `${lastTag}..HEAD` : 'HEAD';
  const subjects = git(['log', '--no-merges', '--format=%s', range]).trim().split('\n').filter(Boolean);

  // 测试、重构、依赖、文档这类提交用户感知不到，不进草稿；无法识别的提交放「其他」，
  // 让审阅的人自己判断，而不是悄悄丢掉。
  const internalTypes = new Set(['test', 'ci', 'style', 'build', 'chore', 'refactor', 'docs']);
  const groups = { feat: [], perf: [], fix: [], other: [] };
  for (const subject of subjects) {
    if (/^chore\(release\)/.test(subject)) continue;
    const match = /^(feat|fix|perf|refactor|docs|test|ci|chore|style|build)(?:\(([^)]+)\))?:\s*(.+)$/.exec(subject);
    if (!match) {
      groups.other.push(`- ${subject}`);
      continue;
    }
    const [, type, scope, description] = match;
    if (internalTypes.has(type)) continue;
    const line = scope ? `- **${scope}**：${description}` : `- ${description}`;
    if (type === 'feat') groups.feat.push(line);
    else if (type === 'fix') groups.fix.push(line);
    else groups.perf.push(line);
  }

  const blocks = [`## [${target}] - ${localDate()}`];
  if (groups.feat.length) blocks.push(`### 新增\n\n${groups.feat.join('\n')}`);
  if (groups.perf.length) blocks.push(`### 改进\n\n${groups.perf.join('\n')}`);
  if (groups.fix.length) blocks.push(`### 修复\n\n${groups.fix.join('\n')}`);
  if (groups.other.length) blocks.push(`### 其他\n\n${groups.other.join('\n')}`);
  if (blocks.length === 1) blocks.push('本次发布没有面向用户的变更。');
  return blocks.join('\n\n');
}

function bumpBuildNumbers() {
  const gradlePath = path.join(root, 'app/android/app/build.gradle');
  const gradle = readFileSync(gradlePath, 'utf8');
  const android = /versionCode\s+(\d+)/.exec(gradle);
  if (!android) fail('app/android/app/build.gradle 里找不到 versionCode。');
  writeFileSync(gradlePath, gradle.replace(/versionCode\s+\d+/, `versionCode ${Number(android[1]) + 1}`));

  const projectPath = path.join(root, 'app/ios/project.yml');
  const project = readFileSync(projectPath, 'utf8');
  const ios = /(CURRENT_PROJECT_VERSION:\s*")(\d+)(")/.exec(project);
  if (!ios) fail('app/ios/project.yml 里找不到 CURRENT_PROJECT_VERSION。');
  writeFileSync(projectPath, project.replace(ios[0], `${ios[1]}${Number(ios[2]) + 1}${ios[3]}`));

  console.log(`  构建号：Android ${Number(android[1]) + 1}，iOS ${Number(ios[2]) + 1}`);
}

/** electron-builder 写的是 `version: "0.1.15"`，引号可有可无。 */
function manifestHasVersion(text, target) {
  return new RegExp(`^version:\\s*"?${escapeRegExp(target)}"?\\s*$`, 'm').test(text);
}

function changelogHasSection(target) {
  return new RegExp(`^## \\[${escapeRegExp(target)}\\]`, 'm').test(readFileSync(changelogPath, 'utf8'));
}

function remoteTag(target) {
  try {
    const lines = git(['ls-remote', '--tags', 'origin', `refs/tags/${target}`])
      .trim()
      .split('\n')
      .filter(Boolean);
    const peeled = lines.find((line) => line.endsWith(`refs/tags/${target}^{}`));
    const plain = lines.find((line) => line.endsWith(`refs/tags/${target}`));
    return { exists: lines.length > 0, sha: (peeled ?? plain)?.split(/\s+/)[0] ?? null };
  } catch {
    check('无法查询远端 tag，确认远端可用', true);
    return { exists: false, sha: null };
  }
}

function releaseUrl(target) {
  return `https://github.com/${repoSlug()}/releases/tag/${target}`;
}

function repoSlug() {
  const url = readJson(path.join(root, 'package.json')).repository?.url ?? '';
  const match = /github\.com[/:]([^/]+\/[^/.]+)/.exec(url);
  return match ? match[1] : 'nfreeness/hermit';
}

function printUsage() {
  console.log(`用法：pnpm release <version> [选项]

  默认只准备到审核点：同步版本号、递增构建号，把 CHANGELOG 草稿写到 tmp/，不提交。

  --continue         审核 CHANGELOG 后继续：提交 → 检查 → 构建 → 发布
  --prepare          显式声明只准备（默认行为）
  --dry-run          只校验并打印计划，不改文件、不提交、不构建、不上传
  --skip-build       复用 desktop/dist 里已有的产物
  --skip-checks      跳过 pnpm verify
  --skip-prepare     版本与 CHANGELOG 已提交，只发布
  --notes=<file>     用文件内容作为 Release 说明（不改 CHANGELOG）
  --print-changelog  只打印按提交生成的 CHANGELOG 草稿（仅供参考）
  --yes              跳过交互确认（非 TTY 时必须）
  -h, --help         显示本帮助`);
}

function optionValue(prefix) {
  const arg = argv.find((item) => item.startsWith(prefix));
  return arg ? arg.slice(prefix.length) : null;
}

function readNotesFile(file) {
  const resolved = path.resolve(root, file);
  if (!existsSync(resolved)) fail(`找不到 Release 说明文件：${file}`);
  return readFileSync(resolved, 'utf8').trim();
}

/** 取 `## [<version>]` 到下一个 `## ` 之间的正文；标题行由 Release 自己显示。 */
function extractNotes(target) {
  const lines = readFileSync(changelogPath, 'utf8').split('\n');
  const start = lines.findIndex((line) => new RegExp(`^## \\[${escapeRegExp(target)}\\]`).test(line));
  if (start === -1) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^## /.test(lines[i])) {
      end = i;
      break;
    }
  }
  const body = lines
    .slice(start + 1, end)
    .join('\n')
    .trim();
  return body.length > 0 ? body : null;
}

function collectAssets(target) {
  const names = [];
  for (const arch of ['arm64', 'x64']) {
    names.push(`Hermit-${target}-${arch}.dmg`);
    names.push(`Hermit-${target}-${arch}-mac.zip`);
    names.push(`Hermit-${target}-${arch}-mac.zip.blockmap`);
  }
  names.push('latest-mac.yml');
  return names;
}

function localDate() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    fail(`读取 ${path.relative(root, file)} 失败：${error instanceof Error ? error.message : String(error)}`);
  }
}

function git(args) {
  return run('git', args);
}

function gh(args) {
  return run('gh', args);
}

function run(command, args, options = {}) {
  try {
    return execFileSync(command, args, {
      cwd: root,
      encoding: 'utf8',
      stdio: options.stdio ?? 'pipe',
      env: process.env,
    });
  } catch (error) {
    if (error.stdout) process.stderr.write(error.stdout);
    if (error.stderr) process.stderr.write(error.stderr);
    fail(`${command} ${args.join(' ')} 失败（退出码 ${error.status ?? '?'}）`);
  }
}

/** 正式发布必须满足；--dry-run 只提醒，方便在分支上预览。 */
function check(message, violated) {
  if (!violated) return;
  if (dryRun) {
    warn(`${message}（--dry-run 继续）`);
    return;
  }
  fail(message);
}

function step(message) {
  console.log(`\n▶ ${message}`);
}

function warn(message) {
  console.warn(`⚠ ${message}`);
}

function fail(message) {
  console.error(`\n✖ ${message}`);
  process.exit(1);
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
