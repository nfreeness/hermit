/**
 * Pure classification rules for pruning platform-specific packages out of a
 * staged `node_modules/.pnpm` directory. Kept separate from stage-server.mjs so
 * the rules can be unit-tested without running `pnpm deploy`.
 */
const OS = '(darwin|linux|win32|freebsd|openbsd|sunos|android|aix|netbsd)';
const CPU = '(arm64|x64|arm|ia32|ppc64|ppc64le|riscv64|s390x|mips64el|loong64)';

const CLAUDE_RE = new RegExp(`^@anthropic-ai/claude-agent-sdk-${OS}-${CPU}(-musl)?$`);
const ESBUILD_RE = new RegExp(`^@esbuild/${OS}-${CPU}$`);
const ROLLUP_RE = new RegExp(`^@rollup/rollup-${OS}-${CPU}(-[a-z0-9]+)?$`);

/** Decode a `.pnpm/<dir>` entry name (scoped packages are joined with `+`). */
export function pnpmEntryPackageName(entry) {
  const at = entry.indexOf('@', 1);
  const slash = entry.indexOf('/');
  if (entry.startsWith('@') && slash === -1) {
    // pnpm 10 uses `@scope+name@version` without the leading slash.
    const encoded = at > 0 ? entry.slice(0, at) : entry;
    return encoded.replace('+', '/');
  }
  if (entry.startsWith('@')) {
    const versionAt = entry.indexOf('@', entry.indexOf('/') + 1);
    return versionAt > 0 ? entry.slice(0, versionAt) : entry;
  }
  return at > 0 ? entry.slice(0, at) : entry;
}

/**
 * Return platform metadata for a known native package entry, or null when the
 * entry is not one of the platform-specific families we prune.
 */
export function classifyPlatformPackage(entry, packageName = pnpmEntryPackageName(entry)) {
  const claude = CLAUDE_RE.exec(packageName);
  if (claude) {
    return { family: 'claude-agent-sdk', os: claude[1], arch: claude[2], flavor: claude[3] ? 'musl' : '' };
  }
  const esbuild = ESBUILD_RE.exec(packageName);
  if (esbuild) {
    return { family: 'esbuild', os: esbuild[1], arch: esbuild[2], flavor: '' };
  }
  const rollup = ROLLUP_RE.exec(packageName);
  if (rollup) {
    const flavor = rollup[3] ? rollup[3].slice(1) : '';
    return { family: 'rollup', os: rollup[1], arch: rollup[2], flavor };
  }
  return null;
}

/**
 * Whether a known platform-specific package belongs to the target runtime.
 * Linux uses the glibc builds: musl variants are always removed. Windows
 * rollup uses `-msvc`, Linux rollup `-gnu`; darwin has no flavor suffix.
 */
export function platformPackageMatchesTarget(meta, platform, arch) {
  if (!meta) return true;
  if (meta.os !== platform || meta.arch !== arch) return false;
  if (meta.family === 'claude-agent-sdk') return meta.flavor === '';
  if (meta.family === 'esbuild') return meta.flavor === '';
  if (meta.family === 'rollup') {
    if (platform === 'linux') return meta.flavor === 'gnu';
    if (platform === 'win32') return meta.flavor === 'msvc';
    if (platform === 'darwin') return meta.flavor === '';
    return true;
  }
  return true;
}

/** Decide whether one `.pnpm` entry should be removed for target platform/arch. */
export function shouldRemovePnpmEntry(entry, platform, arch) {
  const meta = classifyPlatformPackage(entry);
  return meta !== null && !platformPackageMatchesTarget(meta, platform, arch);
}

/**
 * Entries that still carry a foreign OS/arch token after pruning. Used only for
 * the warning so a new native dependency family is noticed before shipping.
 */
export function findForeignPlatformLeftovers(entries, platform, arch) {
  const token = new RegExp(`-${OS}-${CPU}(?=$|[-@])`);
  const leftovers = [];
  for (const entry of entries) {
    const name = pnpmEntryPackageName(entry);
    const match = token.exec(name);
    if (!match) continue;
    const meta = classifyPlatformPackage(entry, name);
    if (meta) {
      if (platformPackageMatchesTarget(meta, platform, arch)) continue;
    } else if (match[0].slice(1) === `${platform}-${arch}`) {
      continue;
    }
    leftovers.push(entry);
  }
  return leftovers;
}

/** Node-pty prebuild directory names match `<os>-<arch>`. */
export function isTargetNodePtyPrebuild(name, platform, arch) {
  return name === `${platform}-${arch}`;
}

/** Binary relative path inside a platform package. */
export function esbuildBinaryRelativePath(platform) {
  return platform === 'win32' ? 'esbuild.exe' : 'bin/esbuild';
}

export function claudeBinaryName(platform) {
  return platform === 'win32' ? 'claude.exe' : 'claude';
}
