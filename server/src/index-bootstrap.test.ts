import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const source = readFileSync(fileURLToPath(new URL('./index.ts', import.meta.url)), 'utf8');

test('bootstrap runs before every other import', () => {
  // config.ts resolves CLAUDE_CONFIG_DIR and the SDK composes its child
  // environment at import/first-use time; a cleanup that runs after either has
  // read the environment leaves host values behind.
  const firstImport = source.split('\n').find((line) => line.startsWith('import '));
  assert.equal(firstImport, "import './bootstrap.js';");
});
