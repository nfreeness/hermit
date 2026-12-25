import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

// config.ts resolves state paths at import time; keep the test out of ~/.hermit-ai.
process.env.HERMIT_STATE_DIR = mkdtempSync(path.join(tmpdir(), 'hermit-policy-'));

const { isBlockedPath, isBlockedPathAsync } = await import('./path-policy.js');

const darwin = {
  platform: 'darwin' as const,
  home: '/Users/me',
  stateDir: '/Users/me/.hermit-ai',
  env: {},
};

test('OS directories are refused on macOS', () => {
  for (const target of [
    '/etc/hosts',
    '/private/etc/hosts',
    '/usr/bin/env',
    '/bin/sh',
    '/System/Library/CoreServices',
    '/Library/Preferences/com.apple.finder.plist',
    '/private/var/db/x',
    '/private/var/root/.zshrc',
    '/var/log/system.log',
    '/dev/null',
  ]) {
    assert.equal(isBlockedPath(target, darwin), true, target);
  }
});

test('credential stores and browser profiles are refused', () => {
  for (const target of [
    '/Users/me/.ssh/id_ed25519',
    '/Users/me/.aws/credentials',
    '/Users/me/.gnupg/private-keys-v1.d/x.key',
    '/Users/me/.kube/config',
    '/Users/me/.config/gh/hosts.yml',
    '/Users/me/.config/sops/age/keys.txt',
    '/Users/me/.config/1Password/1password.json',
    '/Users/me/.netrc',
    '/Users/me/.npmrc',
    '/Users/me/.vault-token',
    '/Users/me/.gem/credentials',
    '/Users/me/.boto',
    '/Users/me/.s3cfg',
    '/Users/me/.yarnrc.yml',
    '/Users/me/.config/pip/pip.conf',
    '/Users/me/.config/rclone/rclone.conf',
    '/Users/me/.cargo/credentials.toml',
    '/Users/me/.terraform.d/credentials.tfrc.json',
    '/Users/me/.config/git/credentials',
    '/Users/me/.claude/.credentials.json',
    '/Users/me/Library/Keychains/login.keychain-db',
    '/Users/me/Library/Cookies/Cookies.binarycookies',
    '/Users/me/Library/Application Support/Google/Chrome/Default/Cookies',
    '/Users/me/Library/Application Support/Google/Chrome Canary/Default/Cookies',
    '/Users/me/Library/Application Support/Chromium/Default/Cookies',
    '/Users/me/Library/Application Support/LibreWolf/Profiles/x/cookies.sqlite',
    '/Users/me/Library/Application Support/Arc/User Data/Default/Cookies',
    '/Users/me/Library/Application Support/Vivaldi/Default/Cookies',
    '/Users/me/Library/Application Support/com.operasoftware.Opera/Cookies',
    '/Users/me/Library/Safari/History.db',
    '/Users/me/.hermit-ai/token',
  ]) {
    assert.equal(isBlockedPath(target, darwin), true, target);
  }
});

test('ordinary work outside the project stays reachable', () => {
  for (const target of [
    '/Users/me/code/project/src/app.ts',
    '/Users/me/Downloads/report.pdf',
    '/tmp/screenshot.png',
    '/Users/me/.cargo/bin/cargo',
    '/Users/me/.config/theme.json',
    '/Users/me/Library/Application Support/App/data.json',
  ]) {
    assert.equal(isBlockedPath(target, darwin), false, target);
  }
});

test('a blocked root matches only whole path segments', () => {
  assert.equal(isBlockedPath('/etcetera/file.txt', darwin), false);
  assert.equal(isBlockedPath('/Users/me/project-other/a.ts', darwin), false);
  assert.equal(isBlockedPath('/Users/me/.sshh/config', darwin), false);
});

test('a blocked root still matches through a symlinked spelling', () => {
  const real = mkdtempSync(path.join(tmpdir(), 'hermit-policy-real-'));
  const linkParent = mkdtempSync(path.join(tmpdir(), 'hermit-policy-link-'));
  const link = path.join(linkParent, 'state');
  symlinkSync(real, link);
  try {
    // The route hands in a realpath, exactly as macOS reports `/private/tmp`
    // for a state directory created under `/tmp`.
    assert.equal(
      isBlockedPath(path.join(realpathSync(real), 'config.json'), {
        ...darwin,
        stateDir: link,
      }),
      true,
    );
  } finally {
    rmSync(real, { recursive: true, force: true });
    rmSync(linkParent, { recursive: true, force: true });
  }
});

test('Linux system and browser locations are refused', () => {
  const linux = {
    platform: 'linux' as const,
    home: '/home/me',
    stateDir: '/home/me/.hermit-ai',
    env: {},
  };
  assert.equal(isBlockedPath('/proc/1/environ', linux), true);
  assert.equal(isBlockedPath('/etc/shadow', linux), true);
  assert.equal(isBlockedPath('/root/.bashrc', linux), true);
  assert.equal(isBlockedPath('/home/me/.mozilla/firefox/x/cookies.sqlite', linux), true);
  assert.equal(isBlockedPath('/home/me/.config/google-chrome/Default/Login Data', linux), true);
  assert.equal(isBlockedPath('/home/me/.config/google-chrome-beta/Default/Login Data', linux), true);
  assert.equal(isBlockedPath('/home/me/.config/microsoft-edge/Default/Login Data', linux), true);
  assert.equal(isBlockedPath('/home/me/.config/vivaldi/Default/Cookies', linux), true);
  assert.equal(isBlockedPath('/home/me/.config/opera/Cookies', linux), true);
  assert.equal(isBlockedPath('/home/me/snap/firefox/common/.mozilla/firefox/x/cookies.sqlite', linux), true);
  assert.equal(isBlockedPath('/home/me/.var/app/org.mozilla.firefox/.mozilla/firefox/x/cookies.sqlite', linux), true);
  assert.equal(isBlockedPath('/home/me/.var/app/com.google.Chrome/config/google-chrome/Default/Cookies', linux), true);
  assert.equal(isBlockedPath('/home/me/code/a.ts', linux), false);
  assert.equal(isBlockedPath('/run/media/me/disk/a.ts', linux), false);
});

test('Windows system roots and user secrets are refused case-insensitively', () => {
  const windows = {
    platform: 'win32' as const,
    home: 'C:\\Users\\me',
    stateDir: 'C:\\Users\\me\\.hermit-ai',
    env: {
      SystemRoot: 'C:\\Windows',
      ProgramFiles: 'C:\\Program Files',
      ProgramData: 'C:\\ProgramData',
      LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local',
      APPDATA: 'C:\\Users\\me\\AppData\\Roaming',
      SystemDrive: 'C:',
    },
  };
  for (const target of [
    'C:\\Windows\\System32\\config\\SAM',
    'c:\\windows\\system32\\x.dll',
    'C:\\Program Files\\App\\app.exe',
    'C:\\ProgramData\\secrets.txt',
    'C:\\Users\\me\\.ssh\\id_rsa',
    'C:\\Users\\me\\.hermit-ai\\token',
    'C:\\Users\\me\\AppData\\Local\\Google\\Chrome\\User Data\\Default\\Cookies',
    'C:\\Users\\me\\AppData\\Local\\BraveSoftware\\Brave-Browser\\User Data\\Default\\Cookies',
    'C:\\Users\\me\\AppData\\Local\\Vivaldi\\User Data\\Default\\Cookies',
    'C:\\Users\\me\\AppData\\Local\\Programs\\Opera\\profile\\Cookies',
    'C:\\Users\\me\\AppData\\Local\\Opera Software\\Opera Stable\\Cookies',
    'C:\\Users\\me\\AppData\\Roaming\\Opera Software\\Opera Stable\\Cookies',
    'C:\\Users\\me\\AppData\\Roaming\\Microsoft\\Protect\\S-1-5-21\\x',
    'C:\\Users\\me\\AppData\\Roaming\\Microsoft\\Crypto\\RSA\\x\\key',
    'C:\\Users\\me\\AppData\\Roaming\\Microsoft\\Vault\\x.vault',
    'C:\\Users\\me\\AppData\\Roaming\\Mozilla\\Firefox\\Profiles\\x\\cookies.sqlite',
  ]) {
    assert.equal(isBlockedPath(target, windows), true, target);
  }
  assert.equal(isBlockedPath('D:\\work\\project\\a.ts', windows), false);
  assert.equal(isBlockedPath('C:\\WindowsApps\\app\\a.ts', windows), false);
  assert.equal(isBlockedPath('C:\\Users\\me\\Desktop\\a.md', windows), false);
});

test('Windows admin-share and device spellings fold onto the drive path', () => {
  const windows = {
    platform: 'win32' as const,
    home: 'C:\\Users\\me',
    stateDir: 'C:\\Users\\me\\.hermit-ai',
    env: {
      SystemRoot: 'C:\\Windows',
      SystemDrive: 'C:',
      LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local',
      APPDATA: 'C:\\Users\\me\\AppData\\Roaming',
    },
  };
  for (const target of [
    '\\\\localhost\\C$\\Users\\me\\.ssh\\id_rsa',
    '\\\\127.0.0.1\\C$\\Windows\\System32\\config\\SAM',
    '\\\\workstation\\C$\\Users\\me\\.hermit-ai\\token',
    '\\\\?\\C:\\Windows\\System32\\config\\SAM',
    '\\\\.\\C:\\Windows\\System32\\config\\SAM',
    '\\\\?\\UNC\\localhost\\C$\\Windows\\win.ini',
    '\\\\localhost\\C$/Windows/win.ini',
    // A volume-GUID device path cannot be matched to a drive root.
    '\\\\?\\Volume{00000000-0000-0000-0000-000000000000}\\Windows\\win.ini',
  ]) {
    assert.equal(isBlockedPath(target, windows), true, target);
  }
  assert.equal(isBlockedPath('\\\\server\\share\\work\\a.ts', windows), false);
});

test.after(() => {
  rmSync(process.env.HERMIT_STATE_DIR!, { recursive: true, force: true });
});

test('async blocked-root check matches the sync policy through symlinked spellings', async () => {
  const real = mkdtempSync(path.join(tmpdir(), 'hermit-policy-async-real-'));
  const linkParent = mkdtempSync(path.join(tmpdir(), 'hermit-policy-async-link-'));
  const link = path.join(linkParent, 'state');
  symlinkSync(real, link);
  try {
    const options = { ...darwin, stateDir: link };
    assert.equal(await isBlockedPathAsync(path.join(realpathSync(real), 'config.json'), options), true);
    assert.equal(await isBlockedPathAsync('/etc/hosts', darwin), true);
    assert.equal(await isBlockedPathAsync('/Users/me/.ssh/id_ed25519', darwin), true);
    assert.equal(await isBlockedPathAsync('/Users/me/code/project/src/app.ts', darwin), false);
    assert.equal(await isBlockedPathAsync('/etcetera/file.txt', darwin), false);
  } finally {
    rmSync(real, { recursive: true, force: true });
    rmSync(linkParent, { recursive: true, force: true });
  }
});
