import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, open, readFile as readFileAsync, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ImageMediaType, ImageRef, ServerErrorCode } from '@hermit/protocol';
import { ATTACHMENTS_DIR, ensureStateDir } from '../config.js';
import { attachmentUrl } from '../http/attachment-signature.js';

const MAX_BYTES = 10 * 1024 * 1024;
const ID_PATTERN = /^[a-f0-9]{64}$/;

export function sniffImageType(buffer: Buffer): ImageMediaType | null {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (buffer.length >= 6 && buffer.subarray(0, 4).toString('ascii') === 'GIF8') {
    return 'image/gif';
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

function attachmentPath(id: string): string {
  return path.join(ATTACHMENTS_DIR, id);
}

function ensureDir(): void {
  ensureStateDir();
  if (!existsSync(ATTACHMENTS_DIR)) mkdirSync(ATTACHMENTS_DIR, { recursive: true, mode: 0o700 });
}

async function ensureDirAsync(): Promise<void> {
  await mkdir(ATTACHMENTS_DIR, { recursive: true, mode: 0o700 });
}

/**
 * Content-addressed write: if the file already exists the bytes are already
 * right, so EEXIST is success. `wx` avoids a check-then-write race.
 */
async function writeAttachmentFile(file: string, buffer: Buffer): Promise<void> {
  try {
    await writeFile(file, buffer, { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return;
    throw error;
  }
}

function validateBuffer(buffer: Buffer): { mediaType: ImageMediaType } | SaveResult {
  if (!buffer.length) return { error: '图片为空', code: 'image_empty' };
  if (buffer.length > MAX_BYTES) {
    return { error: '单张图片不能超过 10MB', code: 'image_too_large' };
  }
  const mediaType = sniffImageType(buffer);
  if (!mediaType) return { error: '只支持 jpeg/png/gif/webp 图片', code: 'image_type_unsupported' };
  return { mediaType };
}

function refFor(id: string, mediaType: ImageMediaType, byteLength: number, name?: string): ImageRef {
  return {
    id,
    url: attachmentUrl(id),
    mediaType,
    byteLength,
    ...(name ? { name } : {}),
  };
}

interface SaveResult {
  image?: ImageRef;
  error?: string;
  code?: ServerErrorCode;
}

export function saveAttachmentBuffer(buffer: Buffer, name?: string): SaveResult {
  if (!buffer.length) return { error: '图片为空', code: 'image_empty' };
  if (buffer.length > MAX_BYTES) {
    return { error: '单张图片不能超过 10MB', code: 'image_too_large' };
  }
  const mediaType = sniffImageType(buffer);
  if (!mediaType) {
    return { error: '只支持 jpeg/png/gif/webp 图片', code: 'image_type_unsupported' };
  }
  ensureDir();
  const id = createHash('sha256').update(buffer).digest('hex');
  const file = attachmentPath(id);
  if (!existsSync(file)) writeFileSync(file, buffer, { mode: 0o600 });
  return { image: refFor(id, mediaType, buffer.length, name) };
}

export function saveAttachmentBase64(base64: string, mediaTypeHint?: string, name?: string): ImageRef | null {
  let buffer: Buffer;
  try {
    buffer = Buffer.from(base64, 'base64');
  } catch {
    return null;
  }
  if (!buffer.length || buffer.length > MAX_BYTES) return null;
  const mediaType = sniffImageType(buffer);
  if (!mediaType) return null;
  if (mediaTypeHint && mediaType !== mediaTypeHint) {
    // Trust the magic bytes; the hint is only advisory.
  }
  ensureDir();
  const id = createHash('sha256').update(buffer).digest('hex');
  const file = attachmentPath(id);
  if (!existsSync(file)) writeFileSync(file, buffer, { mode: 0o600 });
  return refFor(id, mediaType, buffer.length, name);
}

export function readAttachment(id: string): { buffer: Buffer; mediaType: ImageMediaType } | null {
  if (!ID_PATTERN.test(id)) return null;
  const file = attachmentPath(id);
  if (!existsSync(file)) return null;
  try {
    const buffer = readFileSync(file);
    const mediaType = sniffImageType(buffer);
    if (!mediaType) return null;
    return { buffer, mediaType };
  } catch {
    return null;
  }
}

export function attachmentById(id: string): ImageRef | null {
  const read = readAttachment(id);
  if (!read) return null;
  return refFor(id, read.mediaType, read.buffer.length);
}

/**
 * Main-thread async counterparts. The synchronous functions above remain for
 * worker/parse paths (they never run on the HTTP or broadcast loop).
 */
export async function saveAttachmentBufferAsync(buffer: Buffer, name?: string): Promise<SaveResult> {
  const checked = validateBuffer(buffer);
  if (!('mediaType' in checked)) return checked;
  const { mediaType } = checked;
  await ensureDirAsync();
  const id = createHash('sha256').update(buffer).digest('hex');
  await writeAttachmentFile(attachmentPath(id), buffer);
  return { image: refFor(id, mediaType, buffer.length, name) };
}

export async function saveAttachmentBase64Async(
  base64: string,
  mediaTypeHint?: string,
  name?: string,
): Promise<ImageRef | null> {
  let buffer: Buffer;
  try {
    buffer = Buffer.from(base64, 'base64');
  } catch {
    return null;
  }
  if (!buffer.length || buffer.length > MAX_BYTES) return null;
  const mediaType = sniffImageType(buffer);
  if (!mediaType) return null;
  if (mediaTypeHint && mediaType !== mediaTypeHint) {
    // Trust the magic bytes; the hint is only advisory.
  }
  await ensureDirAsync();
  const id = createHash('sha256').update(buffer).digest('hex');
  await writeAttachmentFile(attachmentPath(id), buffer);
  return refFor(id, mediaType, buffer.length, name);
}

export async function readAttachmentAsync(
  id: string,
): Promise<{ buffer: Buffer; mediaType: ImageMediaType } | null> {
  if (!ID_PATTERN.test(id)) return null;
  try {
    const buffer = await readFileAsync(attachmentPath(id));
    const mediaType = sniffImageType(buffer);
    if (!mediaType) return null;
    return { buffer, mediaType };
  } catch {
    return null;
  }
}

export async function attachmentByIdAsync(id: string): Promise<ImageRef | null> {
  const read = await readAttachmentAsync(id);
  if (!read) return null;
  return refFor(id, read.mediaType, read.buffer.length);
}

/** Resolve many attachment ids in order, dropping missing or invalid ones. */
export async function attachmentsByIdsAsync(ids: readonly string[]): Promise<ImageRef[]> {
  const resolved = await Promise.all(ids.map((id) => attachmentByIdAsync(id)));
  return resolved.filter((image): image is ImageRef => image !== null);
}

/**
 * Bounded, path-checked attachment read for server-side export inlining.
 *
 * The id must be a content hash, the resolved path must stay inside the data
 * directory's attachments folder, the file must be a regular image no larger
 * than the upload limit, and the bytes are read in fixed-size chunks so an
 * unexpected file cannot allocate unbounded memory. Returns null for anything
 * that fails validation; the exporter simply keeps the server URL.
 */
export async function readAttachmentBounded(id: string): Promise<{ buffer: Buffer; mediaType: ImageMediaType } | null> {
  if (!ID_PATTERN.test(id)) return null;
  let dirReal: string;
  let fileReal: string;
  try {
    dirReal = await realpath(ATTACHMENTS_DIR);
    fileReal = await realpath(attachmentPath(id));
  } catch {
    return null;
  }
  if (!fileReal.startsWith(dirReal + path.sep)) return null;
  let handle;
  try {
    handle = await open(fileReal, 'r');
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_BYTES) return null;
    const buffer = Buffer.alloc(stat.size);
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, stat.size));
    let offset = 0;
    while (offset < stat.size) {
      const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, stat.size - offset), offset);
      if (bytesRead <= 0) return null;
      chunk.copy(buffer, offset, 0, bytesRead);
      offset += bytesRead;
    }
    const mediaType = sniffImageType(buffer);
    if (!mediaType) return null;
    return { buffer, mediaType };
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}
