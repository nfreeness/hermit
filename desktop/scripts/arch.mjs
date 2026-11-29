/**
 * Target-architecture parsing shared by the stage and dist scripts.
 *
 * Accepts `--arch=arm64`, `--arch x64`, or nothing (the host arch). Anything
 * else exits: silently falling back to the host arch would build the wrong
 * package when someone asks for `--arch x64` with a typo.
 */
export function resolveTargetArch(argv, label) {
  const index = argv.findIndex((arg) => arg === '--arch' || arg.startsWith('--arch='));
  let value = process.arch;

  if (index !== -1) {
    const arg = argv[index];
    value = arg === '--arch' ? argv[index + 1] : arg.slice('--arch='.length);
  }

  if (value !== 'arm64' && value !== 'x64') {
    console.error(`[${label}] 不支持的架构：${value ?? '(缺失)'}（只支持 arm64 / x64）`);
    process.exit(1);
  }

  return value;
}

/** `--name=value` 的值；没有这个参数时返回 null。 */
export function argValue(argv, name) {
  const prefix = `--${name}=`;
  const hit = argv.find((arg) => arg.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : null;
}

export function platformFor(arch) {
  return `darwin-${arch}`;
}

export function machOFor(arch) {
  return arch === 'x64' ? 'x86_64' : 'arm64';
}
