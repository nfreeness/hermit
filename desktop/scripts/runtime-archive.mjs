/**
 * Pure Node archive writer/reader helpers for portable runtime packages.
 *
 * Writes deterministic `.tar.gz` (POSIX, ustar + PAX for long/UTF-8 names) and
 * `.zip` (store/deflate, Unix external attributes preserving executable bits)
 * without depending on system tar/zip binaries. Archive contents are derived
 * from the staged tree plus generated wrapper/VERSION/SHA256SUMS entries.
 */
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  statSync,
  writeFileSync,
  mkdirSync,
} from 'node:fs';
import path from 'node:path';
import { deflateRawSync, gzipSync } from 'node:zlib';
import { hermitArchiveCmdScript, hermitArchiveScript } from '../../packages/runtime/src/wrapper.ts';

export const ARCHIVE_ROOT_FILES = ['hermit', 'hermit.cmd', 'VERSION', 'SHA256SUMS'];

export function archiveFileName(version, platform, arch) {
  const ext = platform === 'win32' ? 'zip' : 'tar.gz';
  return `Hermit-runtime-${version}-${platform}-${arch}.${ext}`;
}

function walkStage(root, relativeDir, entries) {
  const dir = relativeDir ? path.join(root, relativeDir) : root;
  const children = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const child of children) {
    const relative = relativeDir ? `${relativeDir}/${child.name}` : child.name;
    if (!relativeDir && ARCHIVE_ROOT_FILES.includes(child.name)) continue;
    const full = path.join(dir, child.name);
    const stats = lstatSync(full);
    if (stats.isSymbolicLink()) {
      entries.push({ path: relative, type: 'symlink', mode: stats.mode & 0o777, linkTarget: readlinkSync(full) });
    } else if (stats.isDirectory()) {
      entries.push({ path: `${relative}/`, type: 'dir', mode: stats.mode & 0o777 });
      walkStage(root, relative, entries);
    } else if (stats.isFile()) {
      entries.push({ path: relative, type: 'file', mode: stats.mode & 0o777, sourcePath: full, size: stats.size });
    }
  }
}

function sha256Buffer(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function entryBuffer(entry) {
  if (entry.content !== undefined) return entry.content;
  if (entry.type === 'symlink') return Buffer.from(entry.linkTarget ?? '', 'utf8');
  if (entry.type === 'file') return readFileSync(entry.sourcePath);
  return Buffer.alloc(0);
}

/**
 * Build the complete archive manifest from a staged directory. Wrapper
 * contents come from @hermit/runtime wrappers (B3); SHA256SUMS hashes every
 * regular file and is derived from this manifest, never maintained separately.
 */
export function buildRuntimeArchiveEntries(stageRoot, { platform, version }) {
  if (!existsSync(stageRoot) || !statSync(stageRoot).isDirectory()) {
    throw new Error(`stage 目录不存在：${stageRoot}`);
  }
  const entries = [];
  walkStage(stageRoot, '', entries);
  const wrapperName = platform === 'win32' ? 'hermit.cmd' : 'hermit';
  const wrapperContent = Buffer.from(platform === 'win32' ? hermitArchiveCmdScript() : hermitArchiveScript(), 'utf8');
  entries.push({
    path: wrapperName,
    type: 'file',
    mode: platform === 'win32' ? 0o644 : 0o755,
    content: wrapperContent,
    size: wrapperContent.length,
  });
  const versionContent = Buffer.from(`${version}\n`, 'utf8');
  entries.push({ path: 'VERSION', type: 'file', mode: 0o644, content: versionContent, size: versionContent.length });
  entries.sort((a, b) => a.path.localeCompare(b.path));

  const fileLines = [];
  for (const entry of entries) {
    if (entry.type !== 'file') continue;
    const buffer = entryBuffer(entry);
    fileLines.push(`${sha256Buffer(buffer)}  ${entry.path}`);
  }
  fileLines.sort();
  const sumsContent = Buffer.from(`${fileLines.join('\n')}\n`, 'utf8');
  entries.push({
    path: 'SHA256SUMS',
    type: 'file',
    mode: 0o644,
    content: sumsContent,
    size: sumsContent.length,
  });
  entries.sort((a, b) => a.path.localeCompare(b.path));
  return entries;
}

function paxRecord(key, value) {
  const base = ` ${key}=${value}\n`;
  const baseLength = Buffer.byteLength(base, 'utf8');
  let digits = 1;
  for (;;) {
    const total = baseLength + digits;
    const totalDigits = String(total).length;
    if (totalDigits === digits) return `${total}${base}`;
    digits = totalDigits;
  }
}

function writeOctal(buffer, offset, length, value) {
  const text = Math.max(0, Math.floor(value))
    .toString(8)
    .padStart(length - 1, '0');
  buffer.write(text.slice(-(length - 1)), offset, length - 1, 'ascii');
  buffer[offset + length - 1] = 0;
}

function tarHeader({ name, mode, size, typeflag, linkname = '' }) {
  const header = Buffer.alloc(512, 0);
  header.write(name.slice(0, 100), 0, 100, 'utf8');
  writeOctal(header, 100, 8, mode);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, 0);
  header.fill(0x20, 148, 156);
  header.write(typeflag, 156, 1, 'ascii');
  header.write(linkname.slice(0, 100), 157, 100, 'utf8');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return header;
}

function pad512(length) {
  return (512 - (length % 512)) % 512;
}

function isAscii(value) {
  return /^[\x20-\x7e]*$/.test(value);
}

function paxHeaderFor(records, counter) {
  const body = Buffer.from(records.map(([key, value]) => paxRecord(key, value)).join(''), 'utf8');
  const header = tarHeader({
    name: `PaxHeaders/${counter}`,
    mode: 0o644,
    size: body.length,
    typeflag: 'x',
  });
  return Buffer.concat([header, body, Buffer.alloc(pad512(body.length), 0)]);
}

/** Write entries as a POSIX ustar tar.gz buffer (PAX for long/UTF-8 names). */
export function buildTarGz(entries) {
  const chunks = [];
  let paxCounter = 0;
  for (const entry of entries) {
    const data = entry.type === 'dir' ? Buffer.alloc(0) : entryBuffer(entry);
    const isDir = entry.type === 'dir';
    const name = isDir && !entry.path.endsWith('/') ? `${entry.path}/` : entry.path;
    const typeflag = isDir ? '5' : entry.type === 'symlink' ? '2' : '0';
    const longName = Buffer.byteLength(name, 'utf8') > 100 || !isAscii(name);
    const linkName = entry.type === 'symlink' ? (entry.linkTarget ?? '') : '';
    const longLink = Buffer.byteLength(linkName, 'utf8') > 100 || !isAscii(linkName);
    const records = [];
    if (longName) records.push(['path', name]);
    if (longLink) records.push(['linkpath', linkName]);
    if (records.length > 0) {
      paxCounter += 1;
      chunks.push(paxHeaderFor(records, paxCounter));
    }
    const headerName = longName ? path.basename(name.replace(/\/$/, '')).slice(0, 100) || 'entry' : name;
    const headerLink = longLink ? '' : linkName;
    chunks.push(
      tarHeader({
        name: headerName,
        mode: entry.mode & 0o777,
        size: isDir || entry.type === 'symlink' ? 0 : data.length,
        typeflag,
        linkname: headerLink,
      }),
    );
    if (!isDir && entry.type !== 'symlink') {
      chunks.push(data, Buffer.alloc(pad512(data.length), 0));
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(chunks), { level: 9 });
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function zipUnixMode(entry) {
  if (entry.type === 'dir') return 0o040000 | (entry.mode & 0o777);
  if (entry.type === 'symlink') return 0o120000 | (entry.mode & 0o777);
  return 0o100000 | (entry.mode & 0o777);
}

/** Write entries as a standard ZIP archive (UTF-8 names, Unix modes). */
export function buildZip(entries) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const entry of entries) {
    const isDir = entry.type === 'dir';
    const name = isDir && !entry.path.endsWith('/') ? `${entry.path}/` : entry.path;
    const nameBytes = Buffer.from(name, 'utf8');
    const raw = isDir ? Buffer.alloc(0) : entryBuffer(entry);
    const crc = crc32(raw);
    const method = isDir || raw.length === 0 ? 0 : 8;
    const compressed = method === 8 ? deflateRawSync(raw, { level: 9 }) : raw;
    if (raw.length > 0xffffffff || compressed.length > 0xffffffff || offset > 0xffffffff) {
      throw new Error('归档超过 ZIP32 限制');
    }
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x0021, 12); // 1980-01-01
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, nameBytes, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE((3 << 8) | 20, 4); // Unix
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0x0021, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBytes.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    const mode = zipUnixMode(entry);
    const external = ((mode & 0xffff) << 16) | (isDir ? 0x10 : 0);
    centralHeader.writeUInt32LE(external >>> 0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    central.push(centralHeader, nameBytes);
    offset += local.length + nameBytes.length + compressed.length;
  }
  const centralSize = central.reduce((sum, chunk) => sum + chunk.length, 0);
  if (offset + centralSize > 0xffffffff || entries.length > 0xffff) {
    throw new Error('归档超过 ZIP32 条目限制');
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...chunks, ...central, end]);
}

/**
 * Package a stage into `Hermit-runtime-<version>-<platform>-<arch>.tar.gz|zip`.
 * Returns paths, sizes and the derived entry list.
 */
export function writeRuntimeArchive({ stageRoot, platform, arch, version, outputDir, log = console.log }) {
  const entries = buildRuntimeArchiveEntries(stageRoot, { platform, version });
  const buffer = platform === 'win32' ? buildZip(entries) : buildTarGz(entries);
  mkdirSync(outputDir, { recursive: true });
  const archivePath = path.join(outputDir, archiveFileName(version, platform, arch));
  writeFileSync(archivePath, buffer, { mode: 0o644 });
  const sha256 = sha256Buffer(buffer);
  const files = entries.filter((entry) => entry.type === 'file').length;
  const uncompressedBytes = entries
    .filter((entry) => entry.type === 'file')
    .reduce((sum, entry) => sum + (entry.size ?? entryBuffer(entry).length), 0);
  log(`[runtime:package] 写入 ${archivePath}`);
  log(`[runtime:package] 体积 ${buffer.length} 字节（未压缩文件 ${uncompressedBytes} 字节，${files} 个文件）`);
  log(`[runtime:package] sha256 ${sha256}`);
  return { archivePath, format: platform === 'win32' ? 'zip' : 'tar.gz', bytes: buffer.length, sha256, entries };
}
