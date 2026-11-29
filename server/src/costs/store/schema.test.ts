import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

/**
 * The ledger is a cache, but a half-created one must not become a permanent
 * failure: a crash between the DDL and `PRAGMA user_version` leaves tables
 * with version 0, which used to make `CREATE TABLE` fail on every start.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-cost-schema-'));
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.CLAUDE_CONFIG_DIR = path.join(process.env.HOME, '.claude');

const costsDir = path.join(process.env.HERMIT_STATE_DIR, 'costs');
fs.mkdirSync(costsDir, { recursive: true });
const ledger = path.join(costsDir, 'ledger.sqlite');

// Exactly what an interrupted first open leaves behind: a real table, no
// version stamp.
const partial = new DatabaseSync(ledger);
partial.exec('CREATE TABLE files (source TEXT NOT NULL, path TEXT NOT NULL) STRICT');
partial.exec('PRAGMA user_version = 0');
partial.close();

const { DB_PATH, SCHEMA_VERSION, openWriter } = await import('./schema.js');

test.after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

test('a partial first build is backed up and rebuilt', () => {
  assert.equal(DB_PATH, ledger);
  const db = openWriter();
  try {
    const version = Number((db.prepare('PRAGMA user_version').get() as { user_version?: number }).user_version);
    assert.equal(version, SCHEMA_VERSION);
    const columns = (db.prepare('PRAGMA table_info(files)').all() as unknown as { name: string }[]).map(
      (column) => column.name,
    );
    assert.ok(columns.includes('prefix_hash'), `columns: ${columns.join(', ')}`);
    const meta = db.prepare(`SELECT value FROM meta WHERE key = 'schema_version'`).get() as
      | { value?: string }
      | undefined;
    assert.equal(meta?.value, String(SCHEMA_VERSION));
  } finally {
    db.close();
  }

  const backups = fs.readdirSync(costsDir).filter((name) => name.startsWith('ledger.sqlite.bak-'));
  assert.equal(backups.length, 1, `backups: ${backups.join(', ')}`);

  // The rebuilt file is complete, so the next open must not replace it again.
  const again = openWriter();
  again.close();
  assert.equal(fs.readdirSync(costsDir).filter((name) => name.startsWith('ledger.sqlite.bak-')).length, 1);
});
