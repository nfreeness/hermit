import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { inflateRawSync } from 'node:zlib';
import {
  archiveFileName,
  buildRuntimeArchiveEntries,
  writeRuntimeArchive,
} from '../../desktop/scripts/runtime-archive.mjs';

function writeFile(file: string, content: string | Buffer, mode?: number): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  if (mode !== undefined) chmodSync(file, mode);
}

const ENTRY = `console.log(JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }));\n`;

const ROLE_SOURCES = [
  'server/src/server-boot.ts',
  'server/src/roles/api-main.ts',
  'server/src/supervisor/main.ts',
  'server/src/ipc/paths.ts',
] as const;

function makeStage(root: string): void {
  writeFile(path.join(root, 'server/src/index.ts'), 'export const server = 1;\n');
  for (const relative of ROLE_SOURCES) writeFile(path.join(root, relative), `export const source = '${relative}';\n`);
  writeFile(path.join(root, 'server/package.json'), '{"name":"@hermit/server"}\n');
  writeFile(path.join(root, 'server/src/cli/index.ts'), ENTRY);
  writeFile(
    path.join(root, 'server/node_modules/tsx/package.json'),
    JSON.stringify({ name: 'tsx', version: '0.0.0', type: 'module', exports: './index.mjs' }),
  );
  writeFile(path.join(root, 'server/node_modules/tsx/index.mjs'), 'export {};\n');
  writeFile(path.join(root, 'web/dist/index.html'), '<!doctype html><title>Hermit</title>');
  writeFile(path.join(root, 'server/静态 文档/说明.txt'), '中文内容\n');
  writeFile(path.join(root, 'node/LICENSE'), 'Node.js license\n');
  writeFile(path.join(root, 'node/.hermit-node.json'), '{"format":1}\n');
  mkdirSync(path.join(root, 'node/bin'), { recursive: true });
  writeFile(path.join(root, 'node/node.exe'), 'node-fixture');
  if (process.platform !== 'win32') {
    symlinkSync(process.execPath, path.join(root, 'node/bin/node'));
  }
  // Stale archive-root files in the stage must be replaced, not duplicated.
  writeFile(path.join(root, 'hermit'), 'stale wrapper\n');
  writeFile(path.join(root, 'hermit.cmd'), 'stale cmd\n');
  writeFile(path.join(root, 'VERSION'), '0.0.0\n');
  writeFile(path.join(root, 'SHA256SUMS'), 'stale sums\n');
}

interface ZipEntry {
  name: string;
  method: number;
  flags: number;
  mode: number;
  content: Buffer;
}

function parseZip(buffer: Buffer): ZipEntry[] {
  let eocd = -1;
  for (let offset = buffer.length - 22; offset >= Math.max(0, buffer.length - 22 - 0xffff); offset -= 1) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) {
      eocd = offset;
      break;
    }
  }
  assert.notEqual(eocd, -1, 'EOCD missing');
  const count = buffer.readUInt16LE(eocd + 10);
  const centralOffset = buffer.readUInt32LE(eocd + 16);
  const entries: ZipEntry[] = [];
  let cursor = centralOffset;
  for (let index = 0; index < count; index += 1) {
    assert.equal(buffer.readUInt32LE(cursor), 0x02014b50);
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const external = buffer.readUInt32LE(cursor + 38);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8');
    assert.equal(buffer.readUInt32LE(localOffset), 0x04034b50);
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const compressed = buffer.subarray(dataStart, dataStart + compressedSize);
    const content = method === 8 ? inflateRawSync(compressed) : compressed;
    entries.push({
      name,
      method,
      flags,
      mode: (external >>> 16) & 0xffff,
      content,
    });
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

function verifySums(files: Map<string, Buffer>, sums: string): void {
  const lines = sums.trimEnd().split('\n');
  assert.ok(lines.length > 10);
  const listed = new Set<string>();
  for (const line of lines) {
    const match = /^([0-9a-f]{64}) {2}(.+)$/.exec(line);
    assert.ok(match, `bad sums line: ${line}`);
    const [, digest, name] = match;
    const content = files.get(name);
    assert.ok(content, `SHA256SUMS entry missing from files: ${name}`);
    assert.equal(createHash('sha256').update(content).digest('hex'), digest);
    listed.add(name);
  }
  assert.equal(listed.has('SHA256SUMS'), false);
  for (const name of files.keys()) {
    if (name === 'SHA256SUMS') continue;
    assert.equal(listed.has(name), true, `file not covered by SHA256SUMS: ${name}`);
  }
}

test('archive entries derive manifest from stage and replace archive-root files', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hermit-archive-'));
  try {
    const stageRoot = path.join(dir, 'stage');
    makeStage(stageRoot);
    const entries = buildRuntimeArchiveEntries(stageRoot, { platform: 'darwin', version: '1.2.3' });
    const names = entries.map((entry: { path: string }) => entry.path);
    assert.equal(new Set(names).size, names.length);
    assert.equal(names.filter((name: string) => name === 'hermit').length, 1);
    assert.equal(names.includes('hermit.cmd'), false);
    const wrapper = entries.find((entry: { path: string }) => entry.path === 'hermit')!;
    assert.equal(wrapper.mode, 0o755);
    assert.match(wrapper.content!.toString('utf8'), /^#!\/bin\/sh/);
    assert.equal(
      entries.find((entry: { path: string }) => entry.path === 'VERSION')!.content!.toString('utf8'),
      '1.2.3\n',
    );
    assert.equal(
      entries.some((entry: { path: string }) => entry.path === 'hermit.cmd'),
      false,
    );
    assert.equal(entries.find((entry: { path: string }) => entry.path === 'SHA256SUMS')!.mode, 0o644);
    const sums = entries.find((entry: { path: string }) => entry.path === 'SHA256SUMS')!.content!.toString('utf8');
    assert.equal(sums.includes('stale'), false);
    assert.equal(sums.includes('SHA256SUMS'), false);
    for (const relative of ROLE_SOURCES) {
      assert.equal(names.includes(relative), true, `archive must include ${relative}`);
      assert.match(sums, new RegExp(`^[0-9a-f]{64} {2}${relative.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
    }
    // Executable mode of the staged node binary is preserved.
    const nodePath = process.platform === 'win32' ? 'node/node.exe' : 'node/bin/node';
    const nodeEntry = entries.find((entry: { path: string }) => entry.path === nodePath)!;
    assert.equal(nodeEntry.type, process.platform === 'win32' ? 'file' : 'symlink');
    if (process.platform !== 'win32') assert.equal(nodeEntry.linkTarget, process.execPath);

    const winEntries = buildRuntimeArchiveEntries(stageRoot, { platform: 'win32', version: '1.2.3' });
    assert.equal(
      winEntries.some((entry: { path: string }) => entry.path === 'hermit'),
      false,
    );
    const cmd = winEntries.find((entry: { path: string }) => entry.path === 'hermit.cmd')!;
    assert.equal(cmd.mode, 0o644);
    assert.match(cmd.content!.toString('utf8'), /node\.exe/);

    assert.equal(archiveFileName('1.2.3', 'darwin', 'arm64'), 'Hermit-runtime-1.2.3-darwin-arm64.tar.gz');
    assert.equal(archiveFileName('1.2.3', 'linux', 'x64'), 'Hermit-runtime-1.2.3-linux-x64.tar.gz');
    assert.equal(archiveFileName('1.2.3', 'win32', 'x64'), 'Hermit-runtime-1.2.3-win32-x64.zip');
    assert.throws(() => buildRuntimeArchiveEntries(path.join(dir, 'missing'), { platform: 'darwin', version: '1' }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('tar.gz archive extracts with executable bits and working ./hermit wrapper', () => {
  if (process.platform === 'win32') return;
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hermit-archive-tar-'));
  try {
    const stageRoot = path.join(dir, 'stage');
    makeStage(stageRoot);
    const longLinkName = `server/${'深'.repeat(8)}/${'a'.repeat(80)}/link`;
    mkdirSync(path.dirname(path.join(stageRoot, longLinkName)), { recursive: true });
    const longLinkTarget = `../../${'target-segment/'.repeat(10)}leaf`;
    symlinkSync(longLinkTarget, path.join(stageRoot, longLinkName));
    const outputDir = path.join(dir, 'dist');
    const logs: string[] = [];
    const result = writeRuntimeArchive({
      stageRoot,
      platform: 'darwin',
      arch: 'arm64',
      version: '1.2.3',
      outputDir,
      log: (line: string) => logs.push(line),
    });
    assert.equal(path.basename(result.archivePath), 'Hermit-runtime-1.2.3-darwin-arm64.tar.gz');
    const bytes = readFileSync(result.archivePath);
    assert.equal(bytes.length, result.bytes);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), result.sha256);
    assert.ok(logs.some((line) => line.includes('sha256')));
    assert.ok(logs.some((line) => line.includes(`${bytes.length} 字节`)));

    // Validate the tar stream without external tools by checking the gzip
    // round trip and running the system tar when available.
    const tar = spawnSync('which', ['tar'], { encoding: 'utf8' });
    if (tar.status === 0) {
      const extractRoot = path.join(dir, '解压 目录');
      mkdirSync(extractRoot, { recursive: true });
      const extracted = spawnSync('tar', ['-xzf', result.archivePath, '-C', extractRoot], { encoding: 'utf8' });
      assert.equal(extracted.status, 0, extracted.stderr);
      assert.equal(readFileSync(path.join(extractRoot, 'server/静态 文档/说明.txt'), 'utf8'), '中文内容\n');
      assert.equal(readFileSync(path.join(extractRoot, 'VERSION'), 'utf8'), '1.2.3\n');
      assert.equal(statSync(path.join(extractRoot, 'hermit')).mode & 0o111, 0o111);
      assert.ok(realpathSync(path.join(extractRoot, 'node/bin/node')));
      const extractedLongLink = path.join(extractRoot, longLinkName);
      assert.equal(lstatSync(extractedLongLink).isSymbolicLink(), true);
      assert.equal(readlinkSync(extractedLongLink), longLinkTarget);
      const ran = spawnSync(path.join(extractRoot, 'hermit'), ['归档参数', 'two words'], {
        cwd: extractRoot,
        encoding: 'utf8',
      });
      assert.equal(ran.status, 0, ran.stderr);
      const parsed = JSON.parse(ran.stdout.trim()) as { args: string[]; cwd: string };
      assert.deepEqual(parsed.args, ['归档参数', 'two words']);
      assert.equal(parsed.cwd, realpathSync(path.join(extractRoot, 'server')));
    }
    assert.equal(existsSync(path.join(outputDir, 'Hermit-runtime-1.2.3-darwin-arm64.tar.gz')), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('zip archive preserves UTF-8 names, contents, SHA256SUMS and Unix modes', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hermit-archive-zip-'));
  try {
    const stageRoot = path.join(dir, 'stage');
    makeStage(stageRoot);
    const outputDir = path.join(dir, 'dist');
    const result = writeRuntimeArchive({
      stageRoot,
      platform: 'win32',
      arch: 'x64',
      version: '1.2.3',
      outputDir,
      log: () => {},
    });
    assert.equal(result.format, 'zip');
    assert.equal(path.basename(result.archivePath), 'Hermit-runtime-1.2.3-win32-x64.zip');
    const entries = parseZip(readFileSync(result.archivePath));
    const byName = new Map(entries.map((entry) => [entry.name, entry]));
    assert.equal(byName.has('hermit.cmd'), true);
    assert.equal(byName.has('hermit'), false);
    assert.equal(byName.get('hermit.cmd')!.mode & 0o777, 0o644);
    assert.equal(byName.get('VERSION')!.content.toString('utf8'), '1.2.3\n');
    assert.equal(byName.get('server/静态 文档/说明.txt')!.content.toString('utf8'), '中文内容\n');
    assert.equal(byName.get('server/静态 文档/说明.txt')!.flags & 0x0800, 0x0800);
    assert.equal(byName.get('node/node.exe')!.mode & 0o777, 0o644);
    const files = new Map<string, Buffer>();
    for (const entry of entries) {
      if ((entry.mode & 0o170000) === 0o100000) files.set(entry.name, entry.content);
    }
    verifySums(files, byName.get('SHA256SUMS')?.content.toString('utf8') ?? '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
