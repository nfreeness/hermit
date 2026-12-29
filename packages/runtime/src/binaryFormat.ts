import { closeSync, openSync, readSync } from 'node:fs';

/**
 * Pure-Node executable header inspection for Mach-O / ELF / PE binaries.
 * Stage/dist validation uses this instead of the external `file` command.
 * Deliberately has no relative imports so build scripts can import it directly
 * with Node's type stripping.
 */
export type BinaryContainer = 'mach-o' | 'mach-o-fat' | 'elf' | 'pe';

export interface ExpectedBinaryFormat {
  container: 'mach-o' | 'elf' | 'pe';
  arch: string;
  machine: number;
}

export interface BinaryFormatInfo {
  container: BinaryContainer;
  /** Architectures found in the header, in header order. */
  archs: string[];
  /** Raw machine/CPU identifiers, aligned with `archs`. */
  machines: number[];
}

const MACHO_CPU_X64 = 0x01000007;
const MACHO_CPU_ARM64 = 0x0100000c;
const ELF_MACHINE_X64 = 62;
const ELF_MACHINE_ARM64 = 183;
const PE_MACHINE_X64 = 0x8664;
const PE_MACHINE_ARM64 = 0xaa64;

export function binaryFormatFor(platform: string, arch: string): ExpectedBinaryFormat {
  if (platform === 'darwin') {
    if (arch !== 'arm64' && arch !== 'x64') throw new Error(`unsupported darwin arch: ${arch}`);
    return { container: 'mach-o', arch, machine: arch === 'x64' ? MACHO_CPU_X64 : MACHO_CPU_ARM64 };
  }
  if (platform === 'linux') {
    if (arch !== 'arm64' && arch !== 'x64') throw new Error(`unsupported linux arch: ${arch}`);
    return { container: 'elf', arch, machine: arch === 'x64' ? ELF_MACHINE_X64 : ELF_MACHINE_ARM64 };
  }
  if (platform === 'win32') {
    if (arch !== 'arm64' && arch !== 'x64') throw new Error(`unsupported win32 arch: ${arch}`);
    return { container: 'pe', arch, machine: arch === 'x64' ? PE_MACHINE_X64 : PE_MACHINE_ARM64 };
  }
  throw new Error(`unsupported platform: ${platform}`);
}

function machOArch(cpuType: number): string | null {
  if (cpuType === MACHO_CPU_X64) return 'x64';
  if (cpuType === MACHO_CPU_ARM64) return 'arm64';
  return null;
}

function elfArch(machine: number): string | null {
  if (machine === ELF_MACHINE_X64) return 'x64';
  if (machine === ELF_MACHINE_ARM64) return 'arm64';
  return null;
}

function peArch(machine: number): string | null {
  if (machine === PE_MACHINE_X64) return 'x64';
  if (machine === PE_MACHINE_ARM64) return 'arm64';
  return null;
}

function readAt(fd: number, position: number, length: number): Buffer | null {
  const buffer = Buffer.alloc(length);
  const read = readSync(fd, buffer, 0, length, position);
  return read === length ? buffer : null;
}

/** Read the header of `file` and report its container and architectures. */
export function readBinaryFormat(file: string): BinaryFormatInfo | null {
  let fd: number;
  try {
    fd = openSync(file, 'r');
  } catch {
    return null;
  }
  try {
    const head = Buffer.alloc(64);
    const read = readSync(fd, head, 0, head.length, 0);
    if (read < 4) return null;

    // Mach-O 64-bit little endian (thin): cf fa ed fe.
    if (head[0] === 0xcf && head[1] === 0xfa && head[2] === 0xed && head[3] === 0xfe) {
      if (read < 8) return null;
      const cpuType = head.readUInt32LE(4);
      const arch = machOArch(cpuType);
      return { container: 'mach-o', archs: arch ? [arch] : [], machines: [cpuType] };
    }
    // Mach-O universal (fat, big endian): ca fe ba be.
    if (head[0] === 0xca && head[1] === 0xfe && head[2] === 0xba && head[3] === 0xbe) {
      const count = head.readUInt32BE(4);
      if (!Number.isFinite(count) || count <= 0 || count > 32)
        return { container: 'mach-o-fat', archs: [], machines: [] };
      const table = readAt(fd, 8, count * 20);
      if (!table) return null;
      const archs: string[] = [];
      const machines: number[] = [];
      for (let index = 0; index < count; index += 1) {
        const cpuType = table.readUInt32BE(index * 20);
        const arch = machOArch(cpuType);
        if (arch) {
          archs.push(arch);
          machines.push(cpuType);
        }
      }
      return { container: 'mach-o-fat', archs, machines };
    }
    // ELF: 7f 45 4c 46.
    if (head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46) {
      if (read < 20) return null;
      const littleEndian = head[5] !== 2;
      const machine = littleEndian ? head.readUInt16LE(18) : head.readUInt16BE(18);
      const arch = elfArch(machine);
      return { container: 'elf', archs: arch ? [arch] : [], machines: [machine] };
    }
    // PE: MZ header, e_lfanew at 0x3c points at "PE\0\0" + machine.
    if (head[0] === 0x4d && head[1] === 0x5a) {
      if (read < 0x40) return null;
      const peOffset = head.readUInt32LE(0x3c);
      if (!Number.isFinite(peOffset) || peOffset < 0 || peOffset > 0x40000) return null;
      const pe = readAt(fd, peOffset, 6);
      if (!pe) return null;
      if (pe[0] !== 0x50 || pe[1] !== 0x45 || pe[2] !== 0x00 || pe[3] !== 0x00) return null;
      const machine = pe.readUInt16LE(4);
      const arch = peArch(machine);
      return { container: 'pe', archs: arch ? [arch] : [], machines: [machine] };
    }
    return null;
  } finally {
    closeSync(fd);
  }
}

/** Whether `file` is a binary built for the exact platform/arch pair. */
export function binaryMatchesFormat(file: string, platform: string, arch: string): boolean {
  const expected = binaryFormatFor(platform, arch);
  const info = readBinaryFormat(file);
  if (!info) return false;
  const containerMatches =
    expected.container === 'mach-o'
      ? info.container === 'mach-o' || info.container === 'mach-o-fat'
      : info.container === expected.container;
  return containerMatches && info.archs.includes(arch);
}

/** Human-readable header description for error messages. */
export function describeBinaryFormat(file: string): string {
  const info = readBinaryFormat(file);
  if (!info) return '未知格式';
  const archs = info.archs.length > 0 ? info.archs.join('+') : '未知架构';
  return `${info.container} ${archs}`;
}
