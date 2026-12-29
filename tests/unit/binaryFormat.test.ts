import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  binaryFormatFor,
  binaryMatchesFormat,
  describeBinaryFormat,
  readBinaryFormat,
} from '../../packages/runtime/src/binaryFormat.ts';
import {
  binaryFormatFor as archBinaryFormatFor,
  binaryMatchesFormat as archBinaryMatchesFormat,
  platformFor,
  resolveTargetPlatform,
} from '../../desktop/scripts/arch.mjs';

function withTemp(fn: (dir: string) => void): void {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hermit-binary-format-'));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function machO(cpuType: number): Buffer {
  const buffer = Buffer.alloc(32);
  buffer.writeUInt32LE(0xfeedfacf, 0);
  buffer.writeUInt32LE(cpuType, 4);
  return buffer;
}

function fatMachO(cpuTypes: number[]): Buffer {
  const buffer = Buffer.alloc(8 + cpuTypes.length * 20);
  buffer.writeUInt32BE(0xcafebabe, 0);
  buffer.writeUInt32BE(cpuTypes.length, 4);
  for (let index = 0; index < cpuTypes.length; index += 1) {
    buffer.writeUInt32BE(cpuTypes[index], 8 + index * 20);
  }
  return buffer;
}

function elf(machine: number, littleEndian = true): Buffer {
  const buffer = Buffer.alloc(64);
  buffer.write('\x7fELF', 0, 'latin1');
  buffer[4] = 2;
  buffer[5] = littleEndian ? 1 : 2;
  if (littleEndian) buffer.writeUInt16LE(machine, 18);
  else buffer.writeUInt16BE(machine, 18);
  return buffer;
}

function pe(machine: number): Buffer {
  const buffer = Buffer.alloc(0x100);
  buffer.write('MZ', 0, 'latin1');
  buffer.writeUInt32LE(0x80, 0x3c);
  buffer.write('PE\0\0', 0x80, 'latin1');
  buffer.writeUInt16LE(machine, 0x84);
  return buffer;
}

test('reads Mach-O, universal Mach-O, ELF and PE headers', () => {
  withTemp((dir) => {
    const files: Array<[string, Buffer, string, string | null]> = [
      ['macho-arm64', machO(0x0100000c), 'mach-o', 'arm64'],
      ['macho-x64', machO(0x01000007), 'mach-o', 'x64'],
      ['fat', fatMachO([0x01000007, 0x0100000c]), 'mach-o-fat', 'arm64'],
      ['elf-arm64', elf(183), 'elf', 'arm64'],
      ['elf-x64', elf(62), 'elf', 'x64'],
      ['elf-be-arm64', elf(183, false), 'elf', 'arm64'],
      ['pe-x64', pe(0x8664), 'pe', 'x64'],
      ['pe-arm64', pe(0xaa64), 'pe', 'arm64'],
    ];
    for (const [name, bytes, container, arch] of files) {
      const file = path.join(dir, name);
      writeFileSync(file, bytes);
      const info = readBinaryFormat(file);
      assert.ok(info, `${name} should be readable`);
      assert.equal(info.container, container, `${name} container`);
      if (arch) assert.ok(info.archs.includes(arch), `${name} arch ${arch}`);
      assert.match(describeBinaryFormat(file), new RegExp(container));
    }
    const unknown = path.join(dir, 'text');
    writeFileSync(unknown, 'not a binary');
    assert.equal(readBinaryFormat(unknown), null);
    assert.equal(describeBinaryFormat(unknown), '未知格式');
  });
});

test('binaryMatchesFormat enforces container and exact arch', () => {
  withTemp((dir) => {
    const arm = path.join(dir, 'macho-arm64');
    const x64 = path.join(dir, 'macho-x64');
    const elfx64 = path.join(dir, 'elf-x64');
    const pex64 = path.join(dir, 'pe-x64');
    writeFileSync(arm, machO(0x0100000c));
    writeFileSync(x64, machO(0x01000007));
    writeFileSync(elfx64, elf(62));
    writeFileSync(pex64, pe(0x8664));

    assert.equal(binaryMatchesFormat(arm, 'darwin', 'arm64'), true);
    assert.equal(binaryMatchesFormat(arm, 'darwin', 'x64'), false);
    assert.equal(binaryMatchesFormat(x64, 'darwin', 'x64'), true);
    assert.equal(binaryMatchesFormat(arm, 'linux', 'arm64'), false);
    assert.equal(binaryMatchesFormat(elfx64, 'linux', 'x64'), true);
    assert.equal(binaryMatchesFormat(elfx64, 'linux', 'arm64'), false);
    assert.equal(binaryMatchesFormat(pex64, 'win32', 'x64'), true);
    assert.equal(binaryMatchesFormat(pex64, 'win32', 'arm64'), false);
    assert.equal(archBinaryMatchesFormat(arm, 'darwin', 'arm64'), true);
    assert.deepEqual(archBinaryFormatFor('win32', 'x64'), binaryFormatFor('win32', 'x64'));
  });
});

test('platformFor and resolveTargetPlatform enforce host OS and valid names', () => {
  assert.equal(platformFor('darwin', 'arm64'), 'darwin-arm64');
  assert.equal(platformFor('linux', 'x64'), 'linux-x64');
  assert.equal(resolveTargetPlatform([], 'test', 'darwin'), 'darwin');
  assert.equal(resolveTargetPlatform(['--platform=darwin'], 'test', 'darwin'), 'darwin');
  assert.equal(resolveTargetPlatform(['--platform', 'linux'], 'test', 'linux'), 'linux');

  const originalError = console.error;
  const originalExit = process.exit;
  let message = '';
  class ExitError extends Error {
    code: number;
    constructor(code: number) {
      super('exit');
      this.code = code;
    }
  }
  console.error = (value: unknown) => {
    message = String(value);
  };
  process.exit = ((code?: number) => {
    throw new ExitError(code ?? 0);
  }) as typeof process.exit;
  try {
    assert.throws(() => resolveTargetPlatform(['--platform=linux'], 'stage', 'darwin'), ExitError);
    assert.match(message, /交叉构建/);
    message = '';
    assert.throws(() => resolveTargetPlatform(['--platform=plan9'], 'stage', 'darwin'), ExitError);
    assert.match(message, /不支持的平台/);
  } finally {
    console.error = originalError;
    process.exit = originalExit;
  }
});
