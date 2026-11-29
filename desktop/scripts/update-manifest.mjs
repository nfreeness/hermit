import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { releaseAssetBase } from '../update-feed.mjs';

/**
 * 把两个架构的更新归档合并成 electron-updater 读取的 `latest-mac.yml`。
 *
 * 每个 `dist.mjs` 只知道自己架构的 zip；归档旁的 `update-mac-<arch>.json`
 * 记录 sha512、大小和 blockmap 大小。这里不重新计算 600MB 文件的哈希，只
 * 校验记录与实际文件一致，再按 electron-updater 的字段名写出清单。
 *
 *   node scripts/update-manifest.mjs                 # 读 desktop/dist
 *   node scripts/update-manifest.mjs --dist=relative # 指定输出目录
 *   node scripts/update-manifest.mjs --asset-base=http://127.0.0.1:8799/  # 本地验收
 *
 * `files[].url` 指向该版本自己的 `releases/download/v<version>/`，而不是
 * 相对于 `latest/download/` 的文件名。electron-updater 用「把路径里的新版本
 * 替换成旧版本」来定位旧 blockmap，只有路径带版本时结果才落在旧 Release；
 * 相对文件名会让它回到 latest 前缀，差分下载退化为全量。清单本身仍从
 * `latest/download/latest-mac.yml` 获取，换仓库地址只需要改 app-update.yml。
 */
const desktop = fileURLToPath(new URL('..', import.meta.url));
const distArg = process.argv.find((arg) => arg.startsWith('--dist='));
const distDir = distArg ? path.resolve(desktop, distArg.slice('--dist='.length)) : path.join(desktop, 'dist');
const baseArg = process.argv.find((arg) => arg.startsWith('--asset-base='));

function fail(message) {
  console.error(`[update-manifest] ${message}`);
  process.exit(1);
}

if (!existsSync(distDir)) fail(`输出目录不存在：${distDir}`);

const metas = readdirSync(distDir)
  .filter((name) => /^update-mac-(arm64|x64)\.json$/.test(name))
  .map((name) => {
    const file = path.join(distDir, name);
    try {
      return { ...JSON.parse(readFileSync(file, 'utf8')), source: file };
    } catch (error) {
      fail(`无法读取 ${file}：${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  })
  .filter((meta) => meta !== null);

if (metas.length === 0) fail(`没有 update-mac-*.json；先跑 desktop:dist:all 生成更新归档`);

const versions = new Set(metas.map((meta) => meta.version));
if (versions.size !== 1) fail(`架构间版本不一致：${[...versions].join(', ')}`);
const version = [...versions][0];

for (const meta of metas) {
  const archive = path.join(distDir, meta.file);
  const blockmap = `${archive}.blockmap`;
  if (!existsSync(archive)) fail(`缺少归档 ${archive}`);
  if (!existsSync(blockmap)) fail(`缺少 blockmap ${blockmap}`);
  if (statSync(archive).size !== meta.size) fail(`${meta.file} 大小与记录不一致`);
  if (!meta.sha512) fail(`${meta.file} 缺少 sha512`);
}

const arches = metas.map((meta) => meta.arch).sort();
if (arches.join(',') !== 'arm64,x64') {
  console.warn(`[update-manifest] 清单只包含 ${arches.join(', ')}；公开发布前需要补齐另一个架构`);
}

// arm64 在前：legacy `path`/`sha512` 字段只给很旧的 electron-updater 看，
// 当前版本按 files 数组 + 架构过滤。
metas.sort((a, b) => (a.arch === 'arm64' ? -1 : b.arch === 'arm64' ? 1 : 0));
const releaseDate =
  metas
    .map((meta) => meta.releaseDate)
    .filter(Boolean)
    .sort()
    .at(-1) ?? new Date().toISOString();

const overrideBase = baseArg ? baseArg.slice('--asset-base='.length) : '';
const assetBase = overrideBase
  ? overrideBase.endsWith('/')
    ? overrideBase
    : `${overrideBase}/`
  : releaseAssetBase(version);
const lines = [
  `version: ${JSON.stringify(version)}`,
  'files:',
  ...metas.flatMap((meta) => [
    `  - url: ${JSON.stringify(new URL(meta.file, assetBase).href)}`,
    `    sha512: ${JSON.stringify(meta.sha512)}`,
    `    size: ${meta.size}`,
    `    blockMapSize: ${meta.blockMapSize}`,
  ]),
  `path: ${JSON.stringify(metas[0].file)}`,
  `sha512: ${JSON.stringify(metas[0].sha512)}`,
  `releaseDate: ${JSON.stringify(releaseDate)}`,
  '',
];

const manifest = path.join(distDir, 'latest-mac.yml');
writeFileSync(manifest, lines.join('\n'));
console.log(`[update-manifest] ${path.relative(desktop, manifest)}：v${version}，${arches.join(' + ')}`);
for (const meta of metas) {
  console.log(`  ${meta.arch}  ${meta.file}  ${Math.round(meta.size / 1024 / 1024)}MB`);
}
