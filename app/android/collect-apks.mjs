#!/usr/bin/env node
/**
 * Copy the signed release APKs out of Gradle's output tree, where the flavor
 * names make them easy to find, into one flat folder for installing/testing.
 *
 *   node app/android/collect-apks.mjs          # both flavors
 *   node app/android/collect-apks.mjs dev      # one flavor
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const version =
  readFileSync(path.join(here, 'app/build.gradle'), 'utf8').match(/versionName\s+'([^']+)'/)?.[1] ??
  '0.0.0';

const args = process.argv.slice(2).filter((arg) => arg === 'prod' || arg === 'dev');
const flavors = args.length > 0 ? args : ['prod', 'dev'];
const outDir = path.join(repo, 'artifacts/mobile');
mkdirSync(outDir, { recursive: true });

for (const flavor of flavors) {
  const source = path.join(here, 'app/build/outputs/apk', flavor, 'release', `app-${flavor}-release.apk`);
  if (!existsSync(source)) {
    console.error(`找不到 ${source}`);
    console.error(`先运行 pnpm app:apk:${flavor}`);
    process.exit(1);
  }
  const name = flavor === 'dev' ? `HermitDev-${version}.apk` : `Hermit-${version}.apk`;
  const target = path.join(outDir, name);
  copyFileSync(source, target);
  console.log(target);
}
