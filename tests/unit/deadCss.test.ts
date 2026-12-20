import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';

// The export document renders its own HTML with the shared stylesheet, so
// classes used only there must count as referenced; otherwise strict mode
// reports live selectors as dead and blocks deletions or CI.
const script = path.join(process.cwd(), 'scripts/check-dead-css.mjs');

test('dead CSS check counts export document classes as used', () => {
  const result = spawnSync(process.execPath, [script, '--strict'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /No unreferenced selectors found\./);
});
