export function binaryFormatFor(platform: string, arch: string): string;
export function binaryMatchesFormat(file: string, platform: string, arch: string): boolean;
export function describeBinaryFormat(file: string, platform: string, arch: string): string;
export function readBinaryFormat(file: string): { container: string; archs: string[] } | null;

export function resolveTargetArch(argv: string[], label: string): 'arm64' | 'x64';
export function resolveTargetPlatform(
  argv: string[],
  label: string,
  hostPlatform?: string,
): 'darwin' | 'linux' | 'win32';
export function argValue(argv: string[], name: string): string | null;
export function platformFor(os: string, arch: string): string;
export function machOFor(arch: string): 'x86_64' | 'arm64';
