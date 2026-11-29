#!/usr/bin/env node
/**
 * 把根 package.json 的 version 同步到各端。
 *
 * 版本号的唯一事实源是根 package.json。发布时运行：
 *   pnpm version:set 0.2.0   先更新根版本，再同步其余位置
 *   pnpm version:set         只按当前根版本重新同步（幂等）
 *
 * 同步范围：
 *   - server/package.json、desktop/package.json 的 version
 *   - app/android/app/build.gradle 的 versionName
 *   - app/ios/project.yml 的 MARKETING_VERSION
 *
 * Android 的 versionCode 与 iOS 的 CURRENT_PROJECT_VERSION 是单调递增的内部
 * 构建号，不由 semver 推导，发版时单独加一。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rootPackagePath = path.join(root, 'package.json');
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

const requested = process.argv[2];
if (requested !== undefined && !SEMVER.test(requested)) {
  fail(`版本号不合法：${requested}（应形如 0.2.0 或 0.2.0-beta.1）`);
}

const rootPackage = readJson(rootPackagePath);
const version = requested ?? rootPackage.version;
if (typeof version !== 'string' || !SEMVER.test(version)) {
  fail('根 package.json 没有合法的 version，先运行 pnpm version:set <版本号>。');
}

if (requested !== undefined) {
  rootPackage.version = requested;
  writeJson(rootPackagePath, rootPackage);
}

for (const rel of ['server/package.json', 'desktop/package.json']) {
  const file = path.join(root, rel);
  const pkg = readJson(file);
  if (pkg.version === version) continue;
  pkg.version = version;
  writeJson(file, pkg);
}

replaceOnce(path.join(root, 'app/android/app/build.gradle'), /versionName\s+'[^']*'/, `versionName '${version}'`);

replaceOnce(path.join(root, 'app/ios/project.yml'), /(MARKETING_VERSION:\s*")[^"]*(")/, `$1${version}$2`);

console.log(`版本已同步为 ${version}`);

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    fail(`读取 ${path.relative(root, file)} 失败：${error.message}`);
  }
}

function writeJson(file, value) {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function replaceOnce(file, pattern, replacement) {
  const text = readFileSync(file, 'utf8');
  if (!pattern.test(text)) {
    fail(`${path.relative(root, file)} 里找不到要替换的版本字段。`);
  }
  writeFileSync(file, text.replace(pattern, replacement));
}

function fail(message) {
  console.error(message);
  process.exit(1);
}
