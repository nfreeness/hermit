import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { clearWriterLockProbeCache, probeThreadLock, setWriterLockProbeForTests } from './control.js';

const ID = 'abcdef01-2345-6789-abcd-ef0123456789';
const OTHER_ID = 'abcdef02-2345-6789-abcd-ef0123456789';
const nativePath = fileURLToPath(
  new URL(`../../native/writer-lock/prebuilds/${process.platform}-${process.arch}/writer_lock.node`, import.meta.url),
);

const nativeAvailable = process.platform === 'darwin' && fs.existsSync(nativePath);
const native = nativeAvailable
  ? (createRequire(import.meta.url)(nativePath) as { probe(dir: string, threadId: string): string })
  : null;

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-writer-lock-'));
const holderScript = path.join(root, 'hold.pl');
fs.writeFileSync(
  holderScript,
  [
    'use strict;',
    'use Fcntl qw(:flock);',
    'open(my $fh, "<", $ARGV[0]) or die "open: $!";',
    'flock($fh, LOCK_EX) or die "flock: $!";',
    'print "locked\\n";',
    'STDOUT->flush();',
    'while (<STDIN>) { last; }',
  ].join('\n'),
);

test.after(() => {
  setWriterLockProbeForTests(null);
  fs.rmSync(root, { recursive: true, force: true });
});

function freshLocksDir(name: string): string {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

async function holdLock(file: string): Promise<ChildProcess> {
  const child = spawn('/usr/bin/perl', [holderScript, file], { stdio: ['pipe', 'pipe', 'inherit'] });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('lock holder did not start')), 5_000);
    let stdout = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      if (stdout.includes('locked')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (code) => {
      if (!stdout.includes('locked')) {
        clearTimeout(timer);
        reject(new Error(`lock holder exited early: ${code}`));
      }
    });
  });
  return child;
}

async function stopHolder(child: ChildProcess, signal: NodeJS.Signals = 'SIGTERM'): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    child.once('exit', () => resolve());
    child.kill(signal);
  });
}

test('native module loads and reports absent/free/held without creating files', { skip: !native }, async () => {
  const dir = freshLocksDir('basic');
  // Missing coordination lock is unknown and must not be created.
  assert.equal(native!.probe(dir, ID), 'unknown');
  assert.deepEqual(fs.readdirSync(dir), []);

  fs.writeFileSync(path.join(dir, '.coordination.lock'), '');
  assert.equal(native!.probe(dir, ID), 'absent');
  assert.deepEqual(fs.readdirSync(dir), ['.coordination.lock']);

  const lockFile = path.join(dir, `${ID}.lock`);
  fs.writeFileSync(lockFile, '');
  assert.equal(native!.probe(dir, ID), 'free');
  assert.equal(native!.probe(dir, OTHER_ID), 'absent');

  const holder = await holdLock(lockFile);
  try {
    assert.equal(native!.probe(dir, ID), 'held');
    assert.equal(native!.probe(dir, OTHER_ID), 'absent');
  } finally {
    await stopHolder(holder);
  }
  assert.equal(native!.probe(dir, ID), 'free');

  const killed = await holdLock(lockFile);
  assert.equal(native!.probe(dir, ID), 'held');
  await stopHolder(killed, 'SIGKILL');
  assert.equal(native!.probe(dir, ID), 'free');

  // Probes leave the directory contents untouched.
  assert.deepEqual(fs.readdirSync(dir).sort(), ['.coordination.lock', `${ID}.lock`].sort());
});

test('held coordination lock makes the probe unknown', { skip: !native }, async () => {
  const dir = freshLocksDir('coordination');
  const coord = path.join(dir, '.coordination.lock');
  fs.writeFileSync(coord, '');
  const lockFile = path.join(dir, `${ID}.lock`);
  fs.writeFileSync(lockFile, '');
  assert.equal(native!.probe(dir, ID), 'free');

  const holder = await holdLock(coord);
  try {
    assert.equal(native!.probe(dir, ID), 'unknown');
  } finally {
    await stopHolder(holder);
  }
  assert.equal(native!.probe(dir, ID), 'free');
});

test('invalid paths and thread ids return unknown', { skip: !native }, () => {
  const dir = freshLocksDir('invalid');
  fs.writeFileSync(path.join(dir, '.coordination.lock'), '');
  assert.equal(native!.probe('relative/path', ID), 'unknown');
  assert.equal(native!.probe('', ID), 'unknown');
  assert.equal(native!.probe(`/${'a'.repeat(5_000)}`, ID), 'unknown');
  assert.equal(native!.probe(dir, ''), 'unknown');
  assert.equal(native!.probe(dir, '../escape'), 'unknown');
  assert.equal(native!.probe(dir, 'UPPER-CASE'), 'unknown');
  assert.equal(native!.probe(dir, 'a'.repeat(97)), 'unknown');
  assert.equal((native!.probe as unknown as (d: string) => string)(dir), 'unknown');
  assert.equal((native!.probe as unknown as (d: number, id: number) => string)(1, 2), 'unknown');
  assert.deepEqual(fs.readdirSync(dir), ['.coordination.lock']);
});

test('probeThreadLock uses the real native prebuild when no test override is installed', {
  skip: !native,
}, async () => {
  const dir = freshLocksDir('wrapper');
  fs.writeFileSync(path.join(dir, '.coordination.lock'), '');
  fs.writeFileSync(path.join(dir, `${ID}.lock`), '');
  setWriterLockProbeForTests(null);
  clearWriterLockProbeCache();
  assert.equal(probeThreadLock(ID, { locksDir: dir, force: true }), 'free');

  const holder = await holdLock(path.join(dir, `${ID}.lock`));
  try {
    assert.equal(probeThreadLock(ID, { locksDir: dir, force: true }), 'held');
  } finally {
    await stopHolder(holder);
  }
  clearWriterLockProbeCache();
  assert.equal(probeThreadLock(ID, { locksDir: dir, force: true }), 'free');
});
