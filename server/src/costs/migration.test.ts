import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

/**
 * The ledger is a cache: an older schema is backed up and rebuilt, never
 * migrated in place. This also covers the upgrade from the first released
 * schema, which had no byte checkpoint columns.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-cost-migration-'));
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.CLAUDE_CONFIG_DIR = path.join(process.env.HOME, '.claude');

const costsDir = path.join(process.env.HERMIT_STATE_DIR, 'costs');
fs.mkdirSync(costsDir, { recursive: true });
const ledger = path.join(costsDir, 'ledger.sqlite');
const old = new DatabaseSync(ledger);
old.exec('PRAGMA user_version = 1');
old.exec('CREATE TABLE legacy_marker (value TEXT) STRICT');
old.close();

const projectDir = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', '-tmp-migration');
fs.mkdirSync(projectDir, { recursive: true });
const cwd = '/repo/migration';
const now = new Date().toISOString();
fs.writeFileSync(
  path.join(projectDir, 'migrated.jsonl'),
  `${JSON.stringify({
    type: 'assistant',
    uuid: 'm0',
    timestamp: now,
    cwd,
    message: {
      id: 'msg_m0',
      model: 'claude-haiku-4-5',
      usage: { input_tokens: 1_000_000, output_tokens: 0 },
      content: [{ type: 'text', text: 'ok' }],
    },
  })}\n`,
);

const { getCostSummary, shutdownCosts } = await import('./index.js');
const { SCHEMA_VERSION } = await import('./store/schema.js');

test.after(async () => {
  await shutdownCosts();
  fs.rmSync(root, { recursive: true, force: true });
});

test('an older ledger is backed up and rebuilt', async () => {
  const summary = await getCostSummary({ kind: 'all', projectPath: cwd, force: true });
  assert.equal(summary.totalMessages, 1);
  assert.equal(summary.totalCostUsd, 1);

  const backups = fs.readdirSync(costsDir).filter((name) => name.startsWith('ledger.sqlite.bak-'));
  assert.equal(backups.length, 1, `backups: ${backups.join(', ')}`);

  const rebuilt = new DatabaseSync(ledger, { readOnly: true });
  try {
    const version = (rebuilt.prepare('PRAGMA user_version').get() as { user_version?: number }).user_version;
    assert.equal(version, SCHEMA_VERSION);
    const marker = rebuilt
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'legacy_marker'`)
      .get();
    assert.equal(marker, undefined);
  } finally {
    rebuilt.close();
  }
});
