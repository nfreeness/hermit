#!/usr/bin/env node
/**
 * Build or archive one of the two iOS apps with the same automatic signing
 * setup as the Xcode project.
 *
 *   node app/ios/build.mjs --scheme=Hermit              # device Debug build
 *   node app/ios/build.mjs --scheme=HermitDev           # dev device Debug build
 *   node app/ios/build.mjs --scheme=all --ipa           # two Release .ipa files
 *
 * The team ID is never committed: it comes from DEVELOPMENT_TEAM, the project
 * Xcode already signed once, or the local Apple Development certificate.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const project = path.join(here, 'Hermit.xcodeproj');

function argValue(name) {
  const arg = process.argv.find((entry) => entry.startsWith(`${name}=`));
  return arg ? arg.slice(name.length + 1) : null;
}

function teamId() {
  if (process.env.DEVELOPMENT_TEAM) return process.env.DEVELOPMENT_TEAM;
  const pbx = path.join(project, 'project.pbxproj');
  if (existsSync(pbx)) {
    const found = readFileSync(pbx, 'utf8').match(/DEVELOPMENT_TEAM\s*=\s*([A-Z0-9]+);/);
    if (found) return found[1];
  }
  const cert = spawnSync(
    'bash',
    ['-c', "security find-certificate -c 'Apple Development' -p | openssl x509 -noout -subject"],
    { encoding: 'utf8' },
  );
  const found = cert.stdout?.match(/OU=([A-Z0-9]+)/);
  if (found) return found[1];
  console.error('找不到签名团队：设置 DEVELOPMENT_TEAM，或先在 Xcode 里选择 Team。');
  process.exit(1);
}

function run(command, args, cwd = repo) {
  execFileSync(command, args, { cwd, stdio: 'inherit' });
}

const schemeArg = argValue('--scheme') ?? 'Hermit';
const ipa = process.argv.includes('--ipa');
const configuration = ipa ? 'Release' : (argValue('--configuration') ?? 'Debug');
const schemes = schemeArg === 'all' ? ['Hermit', 'HermitDev'] : [schemeArg];
if (!schemes.every((scheme) => scheme === 'Hermit' || scheme === 'HermitDev')) {
  console.error(`未知 scheme：${schemeArg}`);
  process.exit(1);
}

// Resolve the team before regenerating the project: the generated pbxproj is
// the fallback source when the environment does not provide the team.
const team = teamId();
run('xcodegen', ['generate', '--spec', path.join(here, 'project.yml')]);

const buildDir = path.join(here, 'build');
mkdirSync(buildDir, { recursive: true });
const version =
  readFileSync(path.join(here, 'project.yml'), 'utf8').match(/MARKETING_VERSION:\s*"([^"]+)"/)?.[1] ??
  '0.0.0';

function build(scheme) {
  run('xcodebuild', [
    '-project',
    project,
    '-scheme',
    scheme,
    '-configuration',
    configuration,
    '-destination',
    'generic/platform=iOS',
    '-allowProvisioningUpdates',
    'build',
    `DEVELOPMENT_TEAM=${team}`,
  ]);
}

function archiveAndExport(scheme) {
  const archive = path.join(buildDir, `${scheme}.xcarchive`);
  run('xcodebuild', [
    '-project',
    project,
    '-scheme',
    scheme,
    '-configuration',
    'Release',
    '-destination',
    'generic/platform=iOS',
    '-archivePath',
    archive,
    '-allowProvisioningUpdates',
    'archive',
    `DEVELOPMENT_TEAM=${team}`,
  ]);

  const options = path.join(buildDir, 'ExportOptions.plist');
  writeFileSync(
    options,
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>method</key>
  <string>development</string>
  <key>signingStyle</key>
  <string>automatic</string>
  <key>teamID</key>
  <string>${team}</string>
  <key>stripSwiftSymbols</key>
  <true/>
  <key>compileBitcode</key>
  <false/>
</dict>
</plist>
`,
  );

  const exportDir = path.join(buildDir, 'export', scheme);
  rmSync(exportDir, { recursive: true, force: true });
  run('xcodebuild', [
    '-exportArchive',
    '-archivePath',
    archive,
    '-exportOptionsPlist',
    options,
    '-exportPath',
    exportDir,
    '-allowProvisioningUpdates',
  ]);

  const file = readdirSync(exportDir).find((entry) => entry.endsWith('.ipa'));
  if (!file) {
    console.error(`${exportDir} 里没有 .ipa`);
    process.exit(1);
  }
  const outDir = path.join(repo, 'artifacts/mobile');
  mkdirSync(outDir, { recursive: true });
  const name = scheme === 'HermitDev' ? `HermitDev-${version}.ipa` : `Hermit-${version}.ipa`;
  const target = path.join(outDir, name);
  copyFileSync(path.join(exportDir, file), target);
  console.log(target);
}

for (const scheme of schemes) {
  if (ipa) archiveAndExport(scheme);
  else build(scheme);
}
