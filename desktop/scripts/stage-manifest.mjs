import { createHash } from 'node:crypto';
import { closeSync, lstatSync, openSync, readdirSync, readSync, readlinkSync } from 'node:fs';
import path from 'node:path';

/**
 * `.hermit-stage.json` lets the desktop shell copy the runtime out of the app
 * bundle without re-hashing the whole dependency tree at launch:
 *   depsKey  is the digest of the staged server/node_modules itself (content,
 *            modes and symlink structure), so any deploy/cleanup/permission
 *            transform that changes the dependency payload invalidates it;
 *   buildKey changes when the staged server code or web build changes; it also
 *            folds in depsKey because node_modules is linked to that copy.
 * A fast rebuild with the same dependency payload therefore reuses the copied
 * deps and only copies the small code/web tree. Keep the format in sync with
 * desktop/electron/runtime.ts.
 */
function hashFileContent(hash, file) {
  const fd = openSync(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(1 << 20);
    let read = readSync(fd, buffer, 0, buffer.length, null);
    while (read > 0) {
      hash.update(buffer.subarray(0, read));
      read = readSync(fd, buffer, 0, buffer.length, null);
    }
  } finally {
    closeSync(fd);
  }
}

function stripWindowsLongPathPrefix(value) {
  if (value.startsWith('\\\\?\\')) {
    const rest = value.slice(4);
    if (rest.length >= 4 && rest.slice(0, 3).toLowerCase() === 'unc' && rest[3] === '\\') {
      return `\\\\${rest.slice(4)}`;
    }
    return rest;
  }
  if (value.startsWith('//?/')) {
    const rest = value.slice(4);
    if (rest.length >= 4 && rest.slice(0, 3).toLowerCase() === 'unc' && rest[3] === '/') {
      return `//${rest.slice(4)}`;
    }
    return rest;
  }
  return value;
}

function normalizeWin32Paths(pathApi, value) {
  return pathApi.sep === '\\' ? stripWindowsLongPathPrefix(value) : value;
}

function insideRoot(pathApi, root, resolved) {
  const relative = pathApi.relative(root, resolved);
  if (relative === '') return '';
  if (relative === '..' || relative.startsWith(`..${pathApi.sep}`) || pathApi.isAbsolute(relative)) return null;
  return relative;
}

export function normalizedLinkTarget(root, file, linkTarget, pathApi = path) {
  const normalizedRoot = normalizeWin32Paths(pathApi, root);
  const normalizedFile = normalizeWin32Paths(pathApi, file);
  const normalizedTarget = normalizeWin32Paths(pathApi, linkTarget);
  const resolved = pathApi.resolve(pathApi.dirname(normalizedFile), normalizedTarget);
  const relative = insideRoot(pathApi, normalizedRoot, resolved);
  // Resolve internal links relative to the tree root so absolute junction
  // paths on Windows do not make the key depend on the build machine's path.
  return relative === null ? normalizedTarget : `@${relative.split(pathApi.sep).join('/')}`;
}

export function hashTreeContent(hash, root, { exclude = new Set(), prefix = '' } = {}) {
  const visit = (relativeDir) => {
    const dir = relativeDir ? path.join(root, relativeDir) : root;
    let entries = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const rel = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      if (exclude.has(rel)) continue;
      const full = path.join(dir, entry.name);
      const stats = lstatSync(full);
      if (stats.isSymbolicLink()) {
        hash.update(`${prefix}l:${rel}:${normalizedLinkTarget(root, full, readlinkSync(full))}\n`);
      } else if (stats.isDirectory()) {
        hash.update(`${prefix}d:${rel}\n`);
        visit(rel);
      } else if (stats.isFile()) {
        hash.update(`${prefix}f:${rel}:${stats.size}:${stats.mode & 0o777}\n`);
        hashFileContent(hash, full);
        hash.update('\n');
      }
    }
  };
  visit('');
  return hash;
}

export function stageManifest({ stageRoot, targetPlatform, targetArch, builtAt }) {
  const depsHash = createHash('sha256');
  depsHash.update(`${targetPlatform}-${targetArch}\0`);
  hashTreeContent(depsHash, path.join(stageRoot, 'server', 'node_modules'));
  const depsKey = depsHash.digest('hex').slice(0, 24);
  const buildHash = createHash('sha256');
  buildHash.update(`${targetPlatform}-${targetArch}\0${depsKey}\0`);
  hashTreeContent(buildHash, stageRoot, {
    exclude: new Set(['server/node_modules', '.hermit-stage.json', '.hermit-runtime.json']),
  });
  const buildKey = buildHash.digest('hex').slice(0, 24);
  const timestamp =
    typeof builtAt === 'string' && builtAt.length > 0 && !Number.isNaN(Date.parse(builtAt)) ? builtAt : undefined;
  return timestamp ? { format: 1, depsKey, buildKey, builtAt: timestamp } : { format: 1, depsKey, buildKey };
}
