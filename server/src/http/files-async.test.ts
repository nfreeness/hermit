import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const { fileSearchCacheStats, invalidateFileSearchCache, resolveFileTargetAsync, searchFilesAsync } = await import(
  './files.js'
);

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-files-async-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

function write(relative: string, content = 'x'): void {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

test('async search uses the bounded runner and the snapshot/TTL cache', async () => {
  write('src/app.ts');
  write('docs/readme.md');
  invalidateFileSearchCache(root);
  const before = fileSearchCacheStats().runner.runs;
  const first = await searchFilesAsync(root, 'app', 20);
  assert.equal(first.files[0]?.path, 'src/app.ts');
  assert.equal(fileSearchCacheStats().runner.runs, before + 1);

  const second = await searchFilesAsync(root, 'readme', 20);
  assert.equal(second.files[0]?.path, 'docs/readme.md');
  assert.equal(fileSearchCacheStats().runner.runs, before + 1);
  assert.ok(fileSearchCacheStats().hits >= 1);

  // A changed root snapshot is a miss; explicit invalidation is too.
  write('new-file.ts');
  const future = new Date(Date.now() + 2000);
  fs.utimesSync(root, future, future);
  const third = await searchFilesAsync(root, 'new-file', 20);
  assert.equal(third.files[0]?.path, 'new-file.ts');
  assert.equal(fileSearchCacheStats().runner.runs, before + 2);

  invalidateFileSearchCache(root);
  await searchFilesAsync(root, 'new-file', 20);
  assert.equal(fileSearchCacheStats().runner.runs, before + 3);
  assert.ok(fileSearchCacheStats().bytes >= 0);
});

test('async suffix resolution matches one file and reports ambiguity', async () => {
  write('nested/2-hover.png');
  const one = await resolveFileTargetAsync(root, '2-hover.png');
  assert.ok('target' in one);
  assert.equal(one.target, fs.realpathSync(path.join(root, 'nested/2-hover.png')));

  write('other/2-hover.png');
  const ambiguous = await resolveFileTargetAsync(root, '2-hover.png');
  assert.ok('error' in ambiguous);
  assert.equal(ambiguous.error.code, 'file_ambiguous');

  const missing = await resolveFileTargetAsync(root, 'missing.png');
  assert.ok('error' in missing);
  assert.equal(missing.error.code, 'file_missing');
});

test('a timed-out async rg search falls back to walking instead of using partial stdout', {
  timeout: 20_000,
}, async () => {
  const timeoutRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-files-rg-timeout-'));
  const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-files-rg-shim-'));
  const previousPath = process.env.PATH;
  try {
    fs.writeFileSync(path.join(timeoutRoot, 'partial.ts'), 'x');
    fs.writeFileSync(path.join(timeoutRoot, 'only-walk.ts'), 'x');
    // A fake rg that prints partial output and outlives the runner's 4s timeout.
    const script = path.join(shimDir, 'rg-timeout.cjs');
    fs.writeFileSync(script, "process.stdout.write('partial.ts\\n'); setTimeout(() => {}, 10000);\n");
    fs.writeFileSync(path.join(shimDir, 'rg'), `#!/bin/sh\nexec "${process.execPath}" "${script}"\n`, { mode: 0o755 });
    process.env.PATH = `${shimDir}${path.delimiter}${previousPath ?? ''}`;

    const before = fileSearchCacheStats().runner.timedOut;
    invalidateFileSearchCache(timeoutRoot);
    const result = await searchFilesAsync(timeoutRoot, 'only-walk', 20);
    assert.equal(result.files[0]?.path, 'only-walk.ts');
    assert.ok(fileSearchCacheStats().runner.timedOut > before, 'the timed-out rg run is counted');
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    fs.rmSync(timeoutRoot, { recursive: true, force: true });
    fs.rmSync(shimDir, { recursive: true, force: true });
  }
});
