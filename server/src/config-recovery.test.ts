import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-config-recovery-'));
process.env.HERMIT_DATA_DIR = root;
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.HERMIT_CONFIG_FILE = path.join(root, 'config.json');
process.env.HERMIT_LOG_FILE = path.join(root, 'server.jsonl');

const {
  CONFIG_FILE,
  CONFIG_BACKUPS_DIR,
  LAST_GOOD_FILE,
  CONFIG_INTENT_FILE,
  CONFIG_FLOOR_FILE,
  MAX_RECOVERY_BACKUPS,
  MAX_RECOVERY_BACKUP_BYTES,
  ConfigRevisionLimitError,
  ConfigRecoveryPendingError,
  ConfigRecoveryStaleError,
  ConfigNotAdoptableError,
  ConfigBackupUnavailableError,
  normalizeStoredRevision,
  normalizeExternalRevision,
  incrementRevision,
  readConfigState,
  inspectAndRepairConfigLocked,
  updateConfig,
  assertConfigWritable,
  initializeConfigRecovery,
  applyConfigRecovery,
  getPreferences,
  loadConfig,
  savePreferences,
  withFileLock,
  __resetConfigRecoveryForTests,
  reloadConfigFromDisk,
} = await import('./config.js');
import type { PreferencesPatch } from './config.js';

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

function removePath(target: string): void {
  try {
    const stat = fs.lstatSync(target);
    if (stat.isDirectory()) fs.rmSync(target, { recursive: true, force: true });
    else fs.unlinkSync(target);
  } catch {
    /* already absent */
  }
}

function clean(): void {
  __resetConfigRecoveryForTests();
  removePath(CONFIG_FILE);
  removePath(CONFIG_BACKUPS_DIR);
  removePath(CONFIG_INTENT_FILE);
  removePath(CONFIG_FLOOR_FILE);
}

function patch(value: Record<string, unknown>): PreferencesPatch {
  return value as unknown as PreferencesPatch;
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) out[key] = canonical(record[key]);
    return out;
  }
  return value;
}

function semanticHash(value: unknown): string {
  return sha256(JSON.stringify(canonical(value)));
}

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
}

function readConfigText(): string {
  return fs.readFileSync(CONFIG_FILE, 'utf8');
}

const projectA = { path: '/repo/a', name: 'A', addedAt: '2026-01-01T00:00:00.000Z' };
const projectB = { path: '/repo/b', name: 'B', addedAt: '2026-01-01T00:00:00.000Z' };
const projectC = { path: '/repo/c', name: 'C', addedAt: '2026-01-01T00:00:00.000Z' };

test('revision values are bounded and overflow is rejected', () => {
  assert.equal(normalizeStoredRevision(0), 0);
  assert.equal(normalizeStoredRevision(999_999_999), 999_999_999);
  assert.equal(normalizeStoredRevision(1_000_000_000), 0);
  assert.equal(normalizeStoredRevision(-1), 0);
  assert.equal(normalizeStoredRevision('1'), 0);
  assert.equal(normalizeExternalRevision(100_000_000), 100_000_000);
  assert.equal(normalizeExternalRevision(100_000_001), 0);
  assert.equal(normalizeExternalRevision(999_999_999), 0);
  assert.equal(normalizeExternalRevision(1_000_000_000), 0);
  assert.equal(incrementRevision(0), 1);
  assert.equal(incrementRevision(999_999_998), 999_999_999);
  assert.throws(
    () => incrementRevision(999_999_999),
    (error: unknown) => error instanceof ConfigRevisionLimitError && error.code === 'config_revision_limit_reached',
  );
});

test('a fresh install creates an empty baseline and persists committed writes', async () => {
  clean();
  await initializeConfigRecovery();
  assert.deepEqual(readJson(CONFIG_FILE).projects, []);
  assert.equal(fs.existsSync(LAST_GOOD_FILE), true);
  const before = getPreferences();
  assert.equal(before.configRecovery, undefined);
  assert.equal(before.preferencesRevision, 0);

  const saved = await savePreferences(patch({ defaultModel: 'test-model' }));
  assert.equal(saved.defaultModel, 'test-model');
  assert.ok((saved.preferencesRevision ?? 0) > (before.preferencesRevision ?? 0));
  const onDisk = readJson(CONFIG_FILE);
  assert.equal(onDisk.defaultModel, 'test-model');
  assert.equal(onDisk.preferencesRevision, saved.preferencesRevision);
  const lastGood = readJson(LAST_GOOD_FILE);
  assert.equal((JSON.parse(String(lastGood.text)) as Record<string, unknown>).defaultModel, 'test-model');
  assert.equal(readJson(CONFIG_FLOOR_FILE).revision, saved.preferencesRevision);
  assert.equal(fs.existsSync(CONFIG_INTENT_FILE), false);
});

test('upgrading a valid legacy config keeps its bytes, projects and unknown fields', async () => {
  clean();
  const raw = `${JSON.stringify(
    {
      projects: [projectA],
      customField: { keep: true },
      projectVisibility: 'manual',
      projectOrder: 42,
    },
    null,
    2,
  )}\n`;
  fs.writeFileSync(CONFIG_FILE, raw);
  await initializeConfigRecovery();
  assert.equal(readConfigText(), raw);
  assert.equal(fs.existsSync(LAST_GOOD_FILE), true);
  const config = loadConfig() as unknown as Record<string, unknown>;
  assert.deepEqual(config.projects, [projectA]);
  assert.deepEqual(config.customField, { keep: true });
  assert.equal(config.projectVisibility, 'manual');
  assert.equal(getPreferences().configRecovery, undefined);
});

test('a valid config without projects still initializes without rewriting', async () => {
  clean();
  const raw = '{"customField":1}';
  fs.writeFileSync(CONFIG_FILE, raw);
  await initializeConfigRecovery();
  assert.equal(readConfigText(), raw);
  assert.deepEqual(loadConfig().projects, []);
  assert.equal(getPreferences().projectVisibility, 'manual');
  assert.equal(readConfigState().state, 'normal');
});

test('a corrupt config without a baseline is backed up and recovered into an empty config', async () => {
  clean();
  const broken = '{"projects": [';
  fs.writeFileSync(CONFIG_FILE, broken);
  await initializeConfigRecovery();
  assert.equal(readConfigText(), broken);
  const orphan = path.join(CONFIG_BACKUPS_DIR, `orphan-${sha256(broken)}.json`);
  assert.equal(fs.readFileSync(orphan, 'utf8'), broken);

  const pending = getPreferences();
  assert.equal(pending.configRecovery?.reason, 'unreadable');
  assert.equal(pending.configRecovery?.adoptable, false);
  assert.equal(pending.configRecovery?.externalHash, `raw:${sha256(broken)}`);
  assert.equal(pending.configRecovery?.backupPath, orphan);
  assert.equal(readConfigState().state, 'unreadable');

  await assert.rejects(
    () => savePreferences(patch({ defaultModel: 'x' })),
    (error: unknown) => error instanceof ConfigRecoveryPendingError,
  );
  assert.equal(readConfigText(), broken);

  await assert.rejects(
    () => applyConfigRecovery('reset', 'wrong-hash'),
    (error: unknown) => error instanceof ConfigRecoveryStaleError,
  );
  assert.equal(readConfigText(), broken);

  const recovered = await applyConfigRecovery('reset', pending.configRecovery!.externalHash);
  assert.equal(recovered.configRecovery, undefined);
  assert.ok((recovered.preferencesRevision ?? 0) > (pending.preferencesRevision ?? 0));
  assert.deepEqual(readJson(CONFIG_FILE).projects, []);
  assert.deepEqual((JSON.parse(String(readJson(LAST_GOOD_FILE).text)) as Record<string, unknown>).projects, []);
  assert.equal(fs.readFileSync(orphan, 'utf8'), broken);
});

test('a corrupt config that cannot be backed up refuses startup and keeps its bytes', async () => {
  clean();
  const broken = '{"projects": [';
  fs.writeFileSync(CONFIG_FILE, broken);
  fs.writeFileSync(CONFIG_BACKUPS_DIR, 'not-a-directory');
  await assert.rejects(() => initializeConfigRecovery(), /无法写入备份/);
  assert.equal(readConfigText(), broken);
  assert.equal(fs.existsSync(LAST_GOOD_FILE), false);
  assert.equal(fs.existsSync(CONFIG_INTENT_FILE), false);
});

test('an empty corrupt config can be backed up and reset', async () => {
  clean();
  fs.writeFileSync(CONFIG_FILE, '');
  await initializeConfigRecovery();
  const orphan = path.join(CONFIG_BACKUPS_DIR, `orphan-${sha256('')}.json`);
  assert.equal(fs.existsSync(orphan), true);
  const pending = getPreferences();
  assert.equal(pending.configRecovery?.reason, 'unreadable');
  assert.equal(pending.configRecovery?.backupPath, orphan);
  await applyConfigRecovery('reset', pending.configRecovery!.externalHash);
  assert.deepEqual(readJson(CONFIG_FILE).projects, []);
  assert.equal(getPreferences().configRecovery, undefined);
});

test('reading a missing config is side-effect free until the user resets it', async () => {
  clean();
  const first = getPreferences();
  assert.equal(first.configRecovery?.reason, 'unreadable');
  assert.equal(first.configRecovery?.externalHash, 'missing');
  assert.equal(first.configRecovery?.adoptable, false);
  assert.equal(first.configRecovery?.backupPath, undefined);
  const second = getPreferences();
  assert.deepEqual(second.configRecovery, first.configRecovery);
  assert.equal(second.preferencesRevision, first.preferencesRevision);
  assert.equal(fs.existsSync(CONFIG_FILE), false);
  assert.equal(fs.existsSync(CONFIG_FLOOR_FILE), false);

  await assert.rejects(
    () => savePreferences(patch({ defaultModel: 'x' })),
    (error: unknown) => error instanceof ConfigRecoveryPendingError,
  );
  await assert.rejects(
    () => assertConfigWritable(),
    (error: unknown) => error instanceof ConfigRecoveryPendingError,
  );
  assert.equal(fs.existsSync(CONFIG_FILE), false);

  await assert.rejects(
    () => applyConfigRecovery('reset', 'not-missing'),
    (error: unknown) => error instanceof ConfigRecoveryStaleError,
  );
  const recovered = await applyConfigRecovery('reset', 'missing');
  assert.equal(recovered.configRecovery, undefined);
  assert.ok((recovered.preferencesRevision ?? 0) > (first.preferencesRevision ?? 0));
  assert.deepEqual(readJson(CONFIG_FILE).projects, []);
  assert.equal(fs.existsSync(LAST_GOOD_FILE), true);
});

test('an external config change is reported as pending and restore keeps the last good config', async () => {
  clean();
  fs.writeFileSync(
    CONFIG_FILE,
    JSON.stringify({
      projects: [projectA, projectB],
      sidebarSections: [{ id: 'one', name: 'One', sessionIds: [] }],
      sidebarBlockOrder: ['@pinned', 'one', '@projects'],
      customField: 'keep',
    }),
  );
  await initializeConfigRecovery();
  await savePreferences(patch({ defaultModel: 'before' }));
  const normal = getPreferences();
  const normalRevision = normal.preferencesRevision ?? 0;

  const externalObject = { projects: [], projectVisibility: 'all' };
  const externalText = JSON.stringify(externalObject);
  fs.writeFileSync(CONFIG_FILE, externalText);
  reloadConfigFromDisk();

  // A pure read reports pending without creating backups or rewriting config.
  const pure = getPreferences();
  assert.equal(pure.configRecovery?.reason, 'external_change');
  assert.equal(pure.configRecovery?.backupPath, undefined);
  assert.equal(readConfigText(), externalText);
  assert.equal(fs.existsSync(path.join(CONFIG_BACKUPS_DIR, `external-${semanticHash(externalObject)}.json`)), false);

  await withFileLock(CONFIG_FILE, () => inspectAndRepairConfigLocked());
  const pending = getPreferences();
  const recovery = pending.configRecovery!;
  assert.equal(recovery.reason, 'external_change');
  assert.equal(recovery.adoptable, true);
  assert.equal(recovery.externalHash, semanticHash(externalObject));
  assert.equal(recovery.candidate!.projectCount, 2);
  assert.equal(recovery.candidate!.sectionCount, 1);
  assert.equal(recovery.candidate!.savedAt, readJson(LAST_GOOD_FILE).savedAt);
  assert.ok((pending.preferencesRevision ?? 0) > normalRevision);
  assert.equal(pending.preferencesEpoch, normal.preferencesEpoch);
  const backupPath = path.join(CONFIG_BACKUPS_DIR, `external-${recovery.externalHash}.json`);
  assert.equal(recovery.backupPath, backupPath);
  assert.equal(fs.readFileSync(backupPath, 'utf8'), externalText);

  const fallback = loadConfig() as unknown as Record<string, unknown>;
  assert.deepEqual(
    (fallback.projects as Array<{ path: string }>).map((item) => item.path),
    ['/repo/a', '/repo/b'],
  );
  assert.equal(fallback.defaultModel, 'before');
  assert.equal(fallback.customField, 'keep');

  await assert.rejects(
    () => savePreferences(patch({ defaultModel: 'blocked' })),
    (error: unknown) => error instanceof ConfigRecoveryPendingError,
  );
  assert.equal(readConfigText(), externalText);

  // Settle the revision floor once, then repeated reads/inspections are stable
  // and must not rewrite the floor file.
  await withFileLock(CONFIG_FILE, () => inspectAndRepairConfigLocked());
  const settled = getPreferences();
  const floorText = fs.readFileSync(CONFIG_FLOOR_FILE, 'utf8');
  const floorMtime = fs.statSync(CONFIG_FLOOR_FILE).mtimeMs;
  for (let index = 0; index < 3; index += 1) {
    await withFileLock(CONFIG_FILE, () => inspectAndRepairConfigLocked());
    const again = getPreferences();
    assert.deepEqual(again.configRecovery, settled.configRecovery);
    assert.equal(again.preferencesRevision, settled.preferencesRevision);
    assert.equal(fs.readFileSync(CONFIG_FLOOR_FILE, 'utf8'), floorText);
    assert.equal(fs.statSync(CONFIG_FLOOR_FILE).mtimeMs, floorMtime);
  }

  await assert.rejects(
    () => applyConfigRecovery('restore', 'stale-hash'),
    (error: unknown) => error instanceof ConfigRecoveryStaleError,
  );
  assert.equal(readConfigText(), externalText);

  const restored = await applyConfigRecovery('restore', recovery.externalHash);
  assert.equal(restored.configRecovery, undefined);
  assert.ok((restored.preferencesRevision ?? 0) > (settled.preferencesRevision ?? 0));
  assert.equal(readConfigState().state, 'normal');
  assert.equal(readConfigState().trusted, true);
  const restoredConfig = loadConfig() as unknown as Record<string, unknown>;
  assert.deepEqual(
    (restoredConfig.projects as Array<{ path: string }>).map((item) => item.path),
    ['/repo/a', '/repo/b'],
  );
  assert.equal(restoredConfig.defaultModel, 'before');
  assert.equal(restoredConfig.customField, 'keep');
  assert.equal(fs.readFileSync(backupPath, 'utf8'), externalText);

  const idempotent = await applyConfigRecovery('restore', 'stale-hash');
  assert.equal(idempotent.preferencesRevision, restored.preferencesRevision);
});

test('adopt keeps an external valid config, rejects raw and missing configs, and restore handles them', async () => {
  clean();
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ projects: [projectA] }));
  await initializeConfigRecovery();
  getPreferences();

  const externalObject = {
    projects: [projectC],
    extraField: { nested: 1 },
    defaultModel: 'external',
  };
  const externalText = JSON.stringify(externalObject);
  fs.writeFileSync(CONFIG_FILE, externalText);

  await withFileLock(CONFIG_FILE, () => inspectAndRepairConfigLocked());
  const pending = getPreferences();
  const externalHash = semanticHash(externalObject);
  assert.equal(pending.configRecovery?.externalHash, externalHash);
  assert.equal(pending.configRecovery?.adoptable, true);

  await assert.rejects(
    () => applyConfigRecovery('adopt', 'stale-hash'),
    (error: unknown) => error instanceof ConfigRecoveryStaleError,
  );
  assert.equal(readConfigText(), externalText);

  const adopted = await applyConfigRecovery('adopt', externalHash);
  assert.equal(adopted.configRecovery, undefined);
  assert.ok((adopted.preferencesRevision ?? 0) > (pending.preferencesRevision ?? 0));
  const adoptedConfig = loadConfig() as unknown as Record<string, unknown>;
  assert.deepEqual(
    (adoptedConfig.projects as Array<{ path: string }>).map((item) => item.path),
    ['/repo/c'],
  );
  assert.deepEqual(adoptedConfig.extraField, { nested: 1 });
  assert.equal(readJson(CONFIG_FILE).extraField !== undefined, true);
  assert.equal(
    (JSON.parse(String(readJson(LAST_GOOD_FILE).text)) as Record<string, unknown>).extraField !== undefined,
    true,
  );

  const broken = '{broken';
  fs.writeFileSync(CONFIG_FILE, broken);
  await withFileLock(CONFIG_FILE, () => inspectAndRepairConfigLocked());
  const rawPending = getPreferences();
  assert.equal(rawPending.configRecovery?.reason, 'external_change');
  assert.equal(rawPending.configRecovery?.adoptable, false);
  assert.equal(rawPending.configRecovery?.externalHash, `raw:${sha256(broken)}`);
  assert.equal(
    rawPending.configRecovery?.backupPath,
    path.join(CONFIG_BACKUPS_DIR, `external-raw-${sha256(broken)}.json`),
  );
  assert.equal(fs.readFileSync(rawPending.configRecovery!.backupPath!, 'utf8'), broken);
  await assert.rejects(
    () => applyConfigRecovery('adopt', rawPending.configRecovery!.externalHash),
    (error: unknown) => error instanceof ConfigNotAdoptableError,
  );
  await applyConfigRecovery('restore', rawPending.configRecovery!.externalHash);
  assert.deepEqual((loadConfig() as unknown as Record<string, unknown>).extraField, { nested: 1 });

  fs.rmSync(CONFIG_FILE);
  await withFileLock(CONFIG_FILE, () => inspectAndRepairConfigLocked());
  const missingPending = getPreferences();
  assert.equal(missingPending.configRecovery?.reason, 'external_change');
  assert.equal(missingPending.configRecovery?.externalHash, 'missing');
  assert.equal(missingPending.configRecovery?.adoptable, false);
  assert.equal(missingPending.configRecovery?.backupPath, undefined);
  assert.equal(missingPending.configRecovery?.candidate?.projectCount, 1);
  assert.equal(missingPending.configRecovery?.detectedAt, missingPending.configRecovery?.candidate?.savedAt);
  await assert.rejects(
    () => applyConfigRecovery('adopt', 'missing'),
    (error: unknown) => error instanceof ConfigNotAdoptableError,
  );
  const restoredMissing = await applyConfigRecovery('restore', 'missing');
  assert.equal(restoredMissing.configRecovery, undefined);
  assert.ok((restoredMissing.preferencesRevision ?? 0) > (missingPending.preferencesRevision ?? 0));
  assert.equal((loadConfig() as unknown as Record<string, unknown>).defaultModel, 'external');
});

test('a restore whose external backup cannot be written leaves config unchanged', async () => {
  clean();
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ projects: [projectA] }));
  await initializeConfigRecovery();
  await savePreferences(patch({ defaultModel: 'before' }));

  const externalObject = { projects: [projectB] };
  const externalText = JSON.stringify(externalObject);
  fs.writeFileSync(CONFIG_FILE, externalText);
  const externalHash = semanticHash(externalObject);
  const backupPath = path.join(CONFIG_BACKUPS_DIR, `external-${externalHash}.json`);
  fs.mkdirSync(backupPath);

  await withFileLock(CONFIG_FILE, () => inspectAndRepairConfigLocked());
  const pending = getPreferences();
  assert.equal(pending.configRecovery?.externalHash, externalHash);
  assert.equal(pending.configRecovery?.backupPath, undefined);

  await assert.rejects(
    () => applyConfigRecovery('restore', externalHash),
    (error: unknown) =>
      error instanceof ConfigBackupUnavailableError &&
      error.code === 'config_backup_unavailable' &&
      error.backupDir === CONFIG_BACKUPS_DIR,
  );
  assert.equal(readConfigText(), externalText);

  fs.rmSync(backupPath, { recursive: true });
  const restored = await applyConfigRecovery('restore', externalHash);
  assert.equal(restored.configRecovery, undefined);
  assert.equal(fs.readFileSync(backupPath, 'utf8'), externalText);
  assert.deepEqual(
    (loadConfig().projects as Array<{ path: string }>).map((item) => item.path),
    ['/repo/a'],
  );
});

test('reset refuses to discard a corrupt config when its backup cannot be written', async () => {
  clean();
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ projects: [projectA] }));
  await initializeConfigRecovery();
  getPreferences();

  // Lose the baseline and make the backup directory unwritable.
  fs.rmSync(CONFIG_BACKUPS_DIR, { recursive: true, force: true });
  const broken = '{broken';
  fs.writeFileSync(CONFIG_FILE, broken);
  fs.writeFileSync(CONFIG_BACKUPS_DIR, 'blocker');

  await withFileLock(CONFIG_FILE, () => inspectAndRepairConfigLocked());
  const pending = getPreferences();
  assert.equal(pending.configRecovery?.reason, 'unreadable');
  assert.equal(pending.configRecovery?.backupPath, undefined);
  await assert.rejects(
    () => applyConfigRecovery('reset', pending.configRecovery!.externalHash),
    (error: unknown) => error instanceof ConfigBackupUnavailableError,
  );
  assert.equal(readConfigText(), broken);

  fs.rmSync(CONFIG_BACKUPS_DIR, { recursive: true, force: true });
  const recovered = await applyConfigRecovery('reset', pending.configRecovery!.externalHash);
  assert.equal(recovered.configRecovery, undefined);
  assert.ok((recovered.preferencesRevision ?? 0) > (pending.preferencesRevision ?? 0));
  assert.deepEqual(readJson(CONFIG_FILE).projects, []);
  const orphan = path.join(CONFIG_BACKUPS_DIR, `orphan-${sha256(broken)}.json`);
  assert.equal(fs.readFileSync(orphan, 'utf8'), broken);
});

test('a write intent recorded before a crash is repaired on the next locked inspection', async () => {
  clean();
  const initialObject = { projects: [projectA] };
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(initialObject));
  await initializeConfigRecovery();

  const targetObject = { projects: [projectB], preferencesRevision: 2 };
  const targetText = `${JSON.stringify(targetObject, null, 2)}\n`;
  fs.writeFileSync(CONFIG_FILE, targetText);
  fs.writeFileSync(
    CONFIG_INTENT_FILE,
    JSON.stringify({
      targetHash: semanticHash(targetObject),
      previousHash: semanticHash(initialObject),
      at: new Date().toISOString(),
    }),
  );
  const duringCrash = readConfigState();
  assert.equal(duringCrash.state, 'normal');
  assert.equal((duringCrash.config.projects[0] as { path: string }).path, '/repo/b');

  await withFileLock(CONFIG_FILE, () => inspectAndRepairConfigLocked());
  assert.equal(fs.existsSync(CONFIG_INTENT_FILE), false);
  const lastGood = JSON.parse(String(readJson(LAST_GOOD_FILE).text)) as { projects: Array<{ path: string }> };
  assert.equal(lastGood.projects[0]?.path, '/repo/b');
  assert.equal(readConfigText(), targetText);
  assert.equal(readConfigState().trusted, true);

  // A stale intent no longer matching config or baseline is dropped, and the
  // unexplained current config becomes pending instead of being trusted.
  const otherText = JSON.stringify({ projects: [projectC] });
  fs.writeFileSync(CONFIG_FILE, otherText);
  fs.writeFileSync(
    CONFIG_INTENT_FILE,
    JSON.stringify({ targetHash: 'stale-target', previousHash: 'stale-previous', at: new Date().toISOString() }),
  );
  await withFileLock(CONFIG_FILE, () => inspectAndRepairConfigLocked());
  assert.equal(fs.existsSync(CONFIG_INTENT_FILE), false);
  assert.equal(readConfigText(), otherText);
  const state = readConfigState();
  assert.equal(state.state, 'pending');
  assert.equal(state.recovery?.reason, 'external_change');
});

test('an external change during an async mutator discards the mutation', async () => {
  clean();
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ projects: [projectA] }));
  await initializeConfigRecovery();

  const externalObject = { projects: [projectB] };
  const externalText = JSON.stringify(externalObject);
  await assert.rejects(
    () =>
      updateConfig((config) => {
        config.defaultModel = 'race';
        fs.writeFileSync(CONFIG_FILE, externalText);
      }),
    (error: unknown) => error instanceof ConfigRecoveryPendingError,
  );
  assert.equal(readConfigText(), externalText);
  const restored = await applyConfigRecovery('restore', semanticHash(externalObject));
  assert.equal(restored.configRecovery, undefined);
  assert.equal(loadConfig().defaultModel, undefined);
});

test('writes keep working when last-good backup writes fail and repair later', async () => {
  clean();
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ projects: [projectA] }));
  fs.writeFileSync(CONFIG_BACKUPS_DIR, 'blocker');
  await initializeConfigRecovery();
  assert.equal(fs.existsSync(LAST_GOOD_FILE), false);

  await updateConfig((config) => {
    config.defaultModel = 'one';
  });
  assert.equal(readJson(CONFIG_FILE).defaultModel, 'one');
  const firstRevision = readJson(CONFIG_FILE).preferencesRevision as number;
  assert.equal(firstRevision, 1);
  assert.equal(fs.existsSync(CONFIG_INTENT_FILE), true);
  getPreferences();

  await updateConfig((config) => {
    config.defaultModel = 'two';
  });
  assert.equal(readJson(CONFIG_FILE).defaultModel, 'two');
  assert.equal(readJson(CONFIG_FILE).preferencesRevision, 2);
  assert.equal(readJson(CONFIG_FLOOR_FILE).revision, 2);
  assert.equal(fs.existsSync(CONFIG_INTENT_FILE), true);

  fs.rmSync(CONFIG_BACKUPS_DIR, { recursive: true, force: true });
  await withFileLock(CONFIG_FILE, () => inspectAndRepairConfigLocked());
  assert.equal(fs.existsSync(CONFIG_INTENT_FILE), false);
  assert.equal(fs.existsSync(LAST_GOOD_FILE), true);
  const lastGood = JSON.parse(String(readJson(LAST_GOOD_FILE).text)) as Record<string, unknown>;
  assert.equal(lastGood.defaultModel, 'two');
  assert.equal(lastGood.preferencesRevision, 2);
  assert.equal(readConfigState().trusted, true);
});

test('the revision floor is a high watermark across reads and writes', async () => {
  clean();
  fs.mkdirSync(path.dirname(CONFIG_FLOOR_FILE), { recursive: true });
  fs.writeFileSync(CONFIG_FLOOR_FILE, JSON.stringify({ revision: 50 }));
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ projects: [] }));
  await initializeConfigRecovery();

  const initial = getPreferences();
  assert.equal(initial.preferencesRevision, 50);
  const saved = await savePreferences(patch({ defaultModel: 'x' }));
  assert.equal(saved.preferencesRevision, 51);
  assert.equal(readJson(CONFIG_FILE).preferencesRevision, 51);
  assert.equal(readJson(CONFIG_FLOOR_FILE).revision, 51);
});

test('an out-of-range stored revision is repaired to zero without losing config', async () => {
  clean();
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ projects: [projectA], preferencesRevision: 1_000_000_000 }));
  await initializeConfigRecovery();
  const config = readJson(CONFIG_FILE);
  assert.equal(config.preferencesRevision, 0);
  assert.deepEqual(config.projects, [projectA]);
  assert.equal(fs.existsSync(LAST_GOOD_FILE), true);
  assert.equal(getPreferences().preferencesRevision, 0);
});

test('an absurd external revision does not inflate pending revisions', async () => {
  clean();
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ projects: [projectA] }));
  await initializeConfigRecovery();
  await savePreferences(patch({ defaultModel: 'before' }));
  const normal = getPreferences();

  const externalObject = { projects: [], preferencesRevision: 999_999_999 };
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(externalObject));
  await withFileLock(CONFIG_FILE, () => inspectAndRepairConfigLocked());
  const pending = getPreferences();
  assert.equal(pending.configRecovery?.reason, 'external_change');
  assert.equal(pending.preferencesRevision, (normal.preferencesRevision ?? 0) + 1);
});

test('a config at the stored revision ceiling refuses writes instead of wrapping', async () => {
  clean();
  const configObject = { projects: [], preferencesRevision: 999_999_999 };
  const text = `${JSON.stringify(configObject, null, 2)}\n`;
  fs.mkdirSync(CONFIG_BACKUPS_DIR, { recursive: true });
  fs.writeFileSync(
    LAST_GOOD_FILE,
    JSON.stringify({ savedAt: new Date().toISOString(), hash: semanticHash(configObject), text }),
  );
  fs.writeFileSync(CONFIG_FILE, text);
  await initializeConfigRecovery();
  getPreferences();
  await assert.rejects(
    () => savePreferences(patch({ defaultModel: 'x' })),
    (error: unknown) => error instanceof ConfigRevisionLimitError,
  );
  assert.equal(readConfigText(), text);
  await assert.rejects(
    () =>
      updateConfig((config) => {
        config.defaultModel = 'y';
      }),
    (error: unknown) => error instanceof ConfigRevisionLimitError,
  );
  assert.equal(readConfigText(), text);
});

test('touching a pending external file bumps the snapshot revision once per content state', async () => {
  clean();
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ projects: [projectA] }));
  await initializeConfigRecovery();
  await savePreferences(patch({ defaultModel: 'before' }));
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ projects: [], projectVisibility: 'all' }));
  await withFileLock(CONFIG_FILE, () => inspectAndRepairConfigLocked());

  const first = getPreferences();
  assert.equal(first.configRecovery?.reason, 'external_change');
  const firstDetectedAt = first.configRecovery!.detectedAt;
  const future = new Date(Date.now() + 10_000);
  fs.utimesSync(CONFIG_FILE, future, future);
  reloadConfigFromDisk();

  const touched = getPreferences();
  assert.notEqual(touched.configRecovery!.detectedAt, firstDetectedAt);
  assert.equal(touched.configRecovery!.detectedAt, fs.statSync(CONFIG_FILE).mtime.toISOString());
  assert.ok((touched.preferencesRevision ?? 0) > (first.preferencesRevision ?? 0));

  const stable = getPreferences();
  assert.equal(stable.preferencesRevision, touched.preferencesRevision);
  assert.equal(stable.configRecovery!.detectedAt, touched.configRecovery!.detectedAt);
});

test('a permission-unreadable config with a baseline can be restored by quarantine', {
  skip: process.platform === 'win32',
}, async () => {
  clean();
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ projects: [projectA] }));
  await initializeConfigRecovery();
  await savePreferences(patch({ defaultModel: 'before' }));
  const originalText = readConfigText();
  fs.chmodSync(CONFIG_FILE, 0o000);
  try {
    reloadConfigFromDisk();
    const pending = getPreferences();
    assert.equal(pending.configRecovery?.reason, 'unreadable');
    assert.equal(pending.configRecovery?.adoptable, false);
    assert.equal(pending.configRecovery?.backupPath, undefined);
    assert.ok(pending.configRecovery?.candidate);

    const restored = await applyConfigRecovery('restore', pending.configRecovery!.externalHash);
    assert.equal(restored.configRecovery, undefined);
    assert.equal((loadConfig() as unknown as Record<string, unknown>).defaultModel, 'before');
    const quarantined = fs.readdirSync(CONFIG_BACKUPS_DIR).filter((name) => name.startsWith('external-unreadable-'));
    assert.equal(quarantined.length, 1);
    assert.equal(fs.readFileSync(path.join(CONFIG_BACKUPS_DIR, quarantined[0]!), 'utf8'), originalText);
  } finally {
    try {
      fs.chmodSync(CONFIG_FILE, 0o600);
    } catch {
      /* restored file already has its own mode */
    }
  }
});

test('a permission-unreadable config without a baseline is quarantined at startup and can reset', {
  skip: process.platform === 'win32',
}, async () => {
  clean();
  const originalText = JSON.stringify({ projects: [projectA] });
  fs.writeFileSync(CONFIG_FILE, originalText);
  fs.chmodSync(CONFIG_FILE, 0o000);
  try {
    await initializeConfigRecovery();
    assert.equal(fs.existsSync(CONFIG_FILE), false);
    const quarantined = fs.readdirSync(CONFIG_BACKUPS_DIR).filter((name) => name.startsWith('orphan-unreadable-'));
    assert.equal(quarantined.length, 1);
    assert.equal(fs.readFileSync(path.join(CONFIG_BACKUPS_DIR, quarantined[0]!), 'utf8'), originalText);
    const pending = getPreferences();
    assert.equal(pending.configRecovery?.reason, 'unreadable');
    assert.equal(pending.configRecovery?.externalHash, 'missing');
    const recovered = await applyConfigRecovery('reset', 'missing');
    assert.equal(recovered.configRecovery, undefined);
    assert.deepEqual(readJson(CONFIG_FILE).projects, []);
  } finally {
    try {
      fs.chmodSync(CONFIG_FILE, 0o600);
    } catch {
      /* config may have been replaced by reset */
    }
  }
});

test('recovery backups are pruned to the newest bounded set', async () => {
  clean();
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ projects: [projectA] }));
  await initializeConfigRecovery();
  fs.mkdirSync(CONFIG_BACKUPS_DIR, { recursive: true });
  const total = MAX_RECOVERY_BACKUPS + 6;
  for (let index = 0; index < total; index += 1) {
    const file = path.join(CONFIG_BACKUPS_DIR, `external-history-${String(index).padStart(2, '0')}.json`);
    fs.writeFileSync(file, `{"index":${index}}`);
    const age = new Date(Date.now() - (total - index) * 60_000);
    fs.utimesSync(file, age, age);
  }
  const oldest = path.join(CONFIG_BACKUPS_DIR, 'external-history-00.json');

  const externalObject = { projects: [projectB] };
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(externalObject));
  await withFileLock(CONFIG_FILE, () => inspectAndRepairConfigLocked());
  const kept = fs.readdirSync(CONFIG_BACKUPS_DIR).filter((name) => name.startsWith('external-'));
  assert.equal(kept.length, MAX_RECOVERY_BACKUPS);
  assert.equal(fs.existsSync(oldest), false);
  assert.equal(fs.existsSync(path.join(CONFIG_BACKUPS_DIR, `external-${semanticHash(externalObject)}.json`)), true);
  assert.equal(fs.existsSync(LAST_GOOD_FILE), true);
});

test('an oversized newer backup evicts every older backup instead of keeping smaller ones', async () => {
  clean();
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ projects: [projectA] }));
  await initializeConfigRecovery();
  fs.mkdirSync(CONFIG_BACKUPS_DIR, { recursive: true });
  const olderSmall = path.join(CONFIG_BACKUPS_DIR, 'external-history-old.json');
  fs.writeFileSync(olderSmall, '{"old":true}');
  const olderAge = new Date(Date.now() - 10 * 60_000);
  fs.utimesSync(olderSmall, olderAge, olderAge);

  const oversized = path.join(CONFIG_BACKUPS_DIR, 'external-history-huge.json');
  const fd = fs.openSync(oversized, 'w');
  try {
    fs.ftruncateSync(fd, MAX_RECOVERY_BACKUP_BYTES + 1);
  } finally {
    fs.closeSync(fd);
  }
  const middleAge = new Date(Date.now() - 5 * 60_000);
  fs.utimesSync(oversized, middleAge, middleAge);

  const externalObject = { projects: [projectB] };
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(externalObject));
  await withFileLock(CONFIG_FILE, () => inspectAndRepairConfigLocked());
  const kept = fs.readdirSync(CONFIG_BACKUPS_DIR).filter((name) => name.startsWith('external-'));
  assert.deepEqual(kept, [`external-${semanticHash(externalObject)}.json`]);
});

test('an interrupted restore/adopt intent never installs the external config as baseline', async () => {
  clean();
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ projects: [projectA], defaultModel: 'before' }));
  await initializeConfigRecovery();
  const originalLastGood = String(readJson(LAST_GOOD_FILE).text);

  const externalObject = { projects: [], projectVisibility: 'all' };
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(externalObject));
  await withFileLock(CONFIG_FILE, () => inspectAndRepairConfigLocked());
  const pending = getPreferences();
  assert.equal(pending.configRecovery?.reason, 'external_change');

  // Legacy shape: previousHash named the external file that was being replaced.
  fs.writeFileSync(
    CONFIG_INTENT_FILE,
    JSON.stringify({
      targetHash: 'restore-target',
      previousHash: semanticHash(externalObject),
      at: new Date().toISOString(),
    }),
  );
  await withFileLock(CONFIG_FILE, () => inspectAndRepairConfigLocked());
  assert.equal(readJson(LAST_GOOD_FILE).text, originalLastGood);
  assert.equal(readConfigState().state, 'pending');
  assert.equal(fs.existsSync(CONFIG_INTENT_FILE), false);

  // Current shape: previousHash is the baseline, but the file is still the
  // external one because the process died before replacing config.json.
  fs.writeFileSync(
    CONFIG_INTENT_FILE,
    JSON.stringify({
      targetHash: 'restore-target',
      previousHash: semanticHash(JSON.parse(originalLastGood)),
      at: new Date().toISOString(),
    }),
  );
  await withFileLock(CONFIG_FILE, () => inspectAndRepairConfigLocked());
  assert.equal(readJson(LAST_GOOD_FILE).text, originalLastGood);
  const stillPending = getPreferences();
  assert.equal(stillPending.configRecovery?.reason, 'external_change');
  assert.equal((loadConfig() as unknown as Record<string, unknown>).defaultModel, 'before');
  assert.deepEqual(
    (loadConfig().projects as Array<{ path: string }>).map((item) => item.path),
    ['/repo/a'],
  );

  const restored = await applyConfigRecovery('restore', stillPending.configRecovery!.externalHash);
  assert.equal(restored.configRecovery, undefined);
  assert.equal((loadConfig() as unknown as Record<string, unknown>).defaultModel, 'before');
  assert.deepEqual(
    (loadConfig().projects as Array<{ path: string }>).map((item) => item.path),
    ['/repo/a'],
  );
});
