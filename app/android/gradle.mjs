#!/usr/bin/env node
/**
 * Run Gradle with the JDK/SDK this machine actually has.
 *
 * Android Studio users already export JAVA_HOME and ANDROID_HOME; this wrapper
 * only fills the gaps for a shell that has neither, which is common when the
 * SDK comes from Homebrew and the JDK is keg-only.
 */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

function firstExisting(candidates) {
  return candidates.find((candidate) => candidate && existsSync(candidate));
}

function javaHome() {
  if (process.env.JAVA_HOME && existsSync(path.join(process.env.JAVA_HOME, 'bin/java'))) {
    return process.env.JAVA_HOME;
  }
  const probe = spawnSync('/usr/libexec/java_home', ['-v', '21'], { encoding: 'utf8' });
  if (probe.status === 0 && probe.stdout.trim()) return probe.stdout.trim();
  return firstExisting([
    '/opt/homebrew/opt/openjdk@21',
    '/opt/homebrew/opt/openjdk',
    '/usr/local/opt/openjdk@21',
    '/usr/local/opt/openjdk',
  ]);
}

function androidHome() {
  const candidates = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    path.join(homedir(), 'Library/Android/sdk'),
    '/opt/homebrew/share/android-commandlinetools',
  ];
  const found = firstExisting(candidates);
  if (!found) {
    console.error('找不到 Android SDK：设置 ANDROID_HOME 或安装 Android SDK。');
    process.exit(1);
  }
  return found;
}

const jdk = javaHome();
if (!jdk) {
  console.error('找不到 JDK 21：设置 JAVA_HOME 或安装 openjdk@21。');
  process.exit(1);
}

const args = process.argv.slice(2);
const result = spawnSync(path.join(here, 'gradlew'), args, {
  cwd: here,
  stdio: 'inherit',
  env: {
    ...process.env,
    JAVA_HOME: jdk,
    ANDROID_HOME: androidHome(),
  },
});
process.exit(result.status ?? 1);
