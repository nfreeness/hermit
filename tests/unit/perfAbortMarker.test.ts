import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  mergeAbortFailedSide,
  readAbortMarker,
  writeFileNoClobber,
  writeJsonNoClobber,
} from '../../scripts/perf-abort-marker.mjs';

const moduleUrl = pathToFileURL(fileURLToPath(new URL('../../scripts/perf-abort-marker.mjs', import.meta.url))).href;

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('writeFileNoClobber creates a whole file once and preserves an existing target', () => {
  const dir = tempDir('hermit-no-clobber-');
  try {
    const file = path.join(dir, 'marker.json');
    assert.equal(writeFileNoClobber(file, '{"first":1}\n'), true);
    assert.equal(fs.readFileSync(file, 'utf8'), '{"first":1}\n');
    assert.equal(writeFileNoClobber(file, '{"second":2}\n'), false);
    assert.equal(fs.readFileSync(file, 'utf8'), '{"first":1}\n');
    assert.deepEqual(
      fs.readdirSync(dir).filter((name) => name.includes('.tmp')),
      [],
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writeJsonNoClobber returns the existing marker on EEXIST without touching it', () => {
  const dir = tempDir('hermit-no-clobber-json-');
  try {
    const file = path.join(dir, 'soak.abort');
    const first = writeJsonNoClobber(file, { source: 'ledger', reason: 'custom' });
    assert.equal(first.written, true);
    assert.deepEqual(first.marker, { source: 'ledger', reason: 'custom' });

    const second = writeJsonNoClobber(file, { source: 'desktop', reason: 'other' });
    assert.equal(second.written, false);
    assert.deepEqual(second.marker, { source: 'ledger', reason: 'custom' });
    assert.deepEqual(readAbortMarker(file), { source: 'ledger', reason: 'custom' });

    const badFile = path.join(dir, 'bad.abort');
    fs.writeFileSync(badFile, 'not-json-existing');
    const bad = writeJsonNoClobber(badFile, { source: 'desktop' });
    assert.equal(bad.written, false);
    assert.equal(bad.marker, null);
    assert.equal(fs.readFileSync(badFile, 'utf8'), 'not-json-existing');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('concurrent writers race without overwriting: exactly one wins and all observe the same marker', async () => {
  const dir = tempDir('hermit-no-clobber-race-');
  try {
    const target = path.join(dir, 'race.abort');
    const writers = Array.from({ length: 8 }, (_, index) => index);
    const results = await Promise.all(
      writers.map(
        (writer) =>
          new Promise<{
            status: number | null;
            result: { written: boolean; marker: Record<string, unknown> | null };
            stderr: string;
          }>((resolve) => {
            const script = `import { writeJsonNoClobber } from ${JSON.stringify(moduleUrl)};
const result = writeJsonNoClobber(${JSON.stringify(target)}, { source: 'side', writer: ${writer} });
console.log(JSON.stringify(result));`;
            const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
              stdio: ['ignore', 'pipe', 'pipe'],
            });
            let stdout = '';
            let stderr = '';
            child.stdout.on('data', (chunk) => {
              stdout += String(chunk);
            });
            child.stderr.on('data', (chunk) => {
              stderr += String(chunk);
            });
            child.on('close', (status) => {
              let result: { written: boolean; marker: Record<string, unknown> | null } = {
                written: false,
                marker: null,
              };
              try {
                result = JSON.parse(stdout.trim());
              } catch {
                /* reported through status/stderr */
              }
              resolve({ status, result, stderr });
            });
          }),
      ),
    );
    for (const entry of results) {
      assert.equal(entry.status, 0, entry.stderr);
    }
    const winners = results.filter((entry) => entry.result.written);
    assert.equal(winners.length, 1);
    const winner = winners[0].result.marker;
    assert.equal(winner?.writer !== undefined, true);
    for (const entry of results) {
      assert.deepEqual(entry.result.marker, winner);
    }
    assert.deepEqual(readAbortMarker(target), winner);
    assert.deepEqual(
      fs.readdirSync(dir).filter((name) => name.includes('.tmp')),
      [],
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mergeAbortFailedSide preserves source/reason and keeps original content on failure', () => {
  const dir = tempDir('hermit-abort-merge-');
  try {
    const file = path.join(dir, 'soak.abort');
    const original = { source: 'ledger', reason: 'custom', at: '2026-12-19T00:00:00.000Z' };
    fs.writeFileSync(file, JSON.stringify(original));
    const ok = mergeAbortFailedSide(file, 'desktop');
    assert.equal(ok.merged, true);
    assert.deepEqual(ok.marker, { ...original, failedSide: 'desktop' });
    assert.deepEqual(readAbortMarker(file), { ...original, failedSide: 'desktop' });

    const again = mergeAbortFailedSide(file, 'ledger');
    assert.equal(again.merged, false);
    assert.deepEqual(again.marker, { ...original, failedSide: 'desktop' });

    const raw = fs.readFileSync(file, 'utf8');
    const failed = mergeAbortFailedSide(file, 'ledger', () => {
      throw new Error('disk full');
    });
    assert.equal(failed.merged, false);
    assert.deepEqual(failed.marker, { ...original, failedSide: 'desktop' });
    assert.equal(fs.readFileSync(file, 'utf8'), raw);

    const badFile = path.join(dir, 'bad.abort');
    fs.writeFileSync(badFile, 'not-json');
    const bad = mergeAbortFailedSide(badFile, 'desktop');
    assert.equal(bad.merged, false);
    assert.equal(bad.marker, null);
    assert.equal(fs.readFileSync(badFile, 'utf8'), 'not-json');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
