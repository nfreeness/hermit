/**
 * Target platform/architecture parsing shared by the stage and dist scripts.
 *
 * Accepts `--arch=arm64`, `--arch x64`, or nothing (the host arch), and
 * `--platform=darwin|linux|win32` or nothing (the host OS). Building for a
 * different OS than the host is rejected: native modules, claude binaries and
 * the bundled Node runtime can only be verified on their own OS. Cross-arch
 * builds stay supported for darwin (Intel builds on Apple Silicon).
 */
import {
  binaryFormatFor,
  binaryMatchesFormat,
  describeBinaryFormat,
  readBinaryFormat,
} from '../../packages/runtime/src/binaryFormat.ts';

export { binaryFormatFor, binaryMatchesFormat, describeBinaryFormat, readBinaryFormat };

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

export function resolveTargetPlatform(argv, label, hostPlatform = process.platform) {
  const index = argv.findIndex((arg) => arg === '--platform' || arg.startsWith('--platform='));
  let value = hostPlatform;

  if (index !== -1) {
    const arg = argv[index];
    value = arg === '--platform' ? argv[index + 1] : arg.slice('--platform='.length);
  }

  if (value !== 'darwin' && value !== 'linux' && value !== 'win32') {
    console.error(`[${label}] 不支持的平台：${value ?? '(缺失)'}（只支持 darwin / linux / win32）`);
    process.exit(1);
  }
  if (value !== hostPlatform) {
    console.error(
      `[${label}] 不能在 ${hostPlatform} 上交叉构建 ${value} 产物（需在目标平台原生构建；不交叉产 Linux/Windows 包）`,
    );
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

export function platformFor(os, arch) {
  return `${os}-${arch}`;
}

export function machOFor(arch) {
  return arch === 'x64' ? 'x86_64' : 'arm64';
}
