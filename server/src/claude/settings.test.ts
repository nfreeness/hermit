import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * These tests cover the settings write path only. `server/src/config.ts` reads
 * CLAUDE_CONFIG_DIR at import time, so the env var has to be set before the
 * module graph is loaded — the test runner is started with a temp dir.
 */
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-settings-test-'));
process.env.HERMIT_STATE_DIR = stateDir;
process.env.CLAUDE_CONFIG_DIR = path.join(stateDir, 'claude');

const {
  SettingsConflictError,
  buildSettingsSnapshot,
  findInvalidKeys,
  mergeSettingsPatch,
  parseJsonc,
  readSettingsFile,
  restoreSettingsSnapshot,
  settingsFileVersion,
  writeSettingsObject,
  writeSettingsText,
} = await import('./settings.js');
const { listSnapshots, readSnapshot } = await import('./backups.js');

const { CLAUDE_CONFIG_DIR } = await import('../config.js');

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

function project(): string {
  const dir = fs.mkdtempSync(path.join(stateDir, 'proj-'));
  fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
  return dir;
}

test('mergeSettingsPatch writes dotted paths without replacing siblings', () => {
  const next = mergeSettingsPatch(
    { permissions: { allow: ['Bash'], deny: ['Read'] } },
    { 'permissions.allow': ['Edit'] },
  );
  assert.deepEqual(next, { permissions: { allow: ['Edit'], deny: ['Read'] } });
});

test('mergeSettingsPatch deletes a leaf and its emptied parent only', () => {
  const next = mergeSettingsPatch(
    { permissions: { allow: ['Bash'], deny: ['Read'] }, hooks: {} },
    { 'permissions.allow': null },
  );
  // `hooks` was not touched by the patch, so it survives even though it is empty.
  assert.deepEqual(next, { permissions: { deny: ['Read'] }, hooks: {} });
});

test('mergeSettingsPatch prunes a parent the patch itself emptied', () => {
  const next = mergeSettingsPatch({ statusLine: { type: 'command' } }, { 'statusLine.type': null });
  assert.deepEqual(next, {});
});

test('mergeSettingsPatch ignores prototype-polluting paths', () => {
  const next = mergeSettingsPatch({}, { '__proto__.polluted': 1, 'constructor.prototype.x': 2 });
  assert.deepEqual(next, {});
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test('mergeSettingsPatch rejects non-object patches', () => {
  assert.equal(mergeSettingsPatch({}, [] as unknown as Record<string, unknown>), null);
});

test('parseJsonc reports strict JSON separately from tolerant parses', () => {
  assert.deepEqual(parseJsonc('{"a":1}'), { value: { a: 1 } });
  const relaxed = parseJsonc('// note\n{"a":1}');
  assert.equal(relaxed.relaxed, true);
  assert.deepEqual(relaxed.value, { a: 1 });
  assert.equal(parseJsonc('{"a":').error !== undefined, true);
});

test('writeSettingsObject keeps a symlinked settings file linked', async () => {
  const cwd = project();
  const real = path.join(cwd, 'dotfiles-settings.json');
  fs.writeFileSync(real, '{"model":"old"}\n');
  const link = path.join(cwd, '.claude', 'settings.local.json');
  fs.symlinkSync(real, link);

  await writeSettingsObject('local', cwd, { model: 'new' });

  assert.equal(fs.lstatSync(link).isSymbolicLink(), true, 'link must stay a link');
  assert.equal(JSON.parse(fs.readFileSync(real, 'utf8')).model, 'new');
});

test('writeSettingsObject rolls back a value the CLI would drop', async () => {
  const cwd = project();
  const file = path.join(cwd, '.claude', 'settings.local.json');
  fs.writeFileSync(file, JSON.stringify({ permissions: { allow: ['Bash'] }, model: 'x' }, null, 2));

  // `claudeMd` is a string in the CLI schema; an array makes it drop the tier.
  await assert.rejects(
    () => writeSettingsObject('local', cwd, { permissions: { allow: ['Bash'] }, claudeMd: ['a'] }),
    /Claude Code 会丢弃/,
  );
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(after.permissions.allow, ['Bash'], 'the previous content must be restored');
  assert.equal(after.claudeMd, undefined);
});

test('writeSettingsObject accepts values the CLI accepts', async () => {
  const cwd = project();
  const file = path.join(cwd, '.claude', 'settings.local.json');
  const value = { claudeMd: 'a string', skillListingBudgetFraction: 0.5 };
  await writeSettingsObject('local', cwd, value);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), value);
});

test('writeSettingsObject does not roll back a file the CLI merely ignores', async () => {
  // `deniedModels` is honored from managed settings only. It never appears in
  // `sources` for a user file, which used to look exactly like a rejection —
  // so saving a file that sets it (and clearing down to just it) was refused.
  const value = { deniedModels: ['claude-opus-5'] };
  const written = await writeSettingsObject('user', null, value);
  assert.ok(written.version);
  const file = path.join(CLAUDE_CONFIG_DIR, 'settings.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), value);
  fs.rmSync(file, { force: true });
});

test('writeSettingsObject still rolls back an invalid value next to an ignored one', async () => {
  const value = { deniedModels: ['claude-opus-5'], statusLine: { padding: 2 } };
  await assert.rejects(() => writeSettingsObject('user', null, value), /Claude Code 会丢弃/);
  assert.equal(fs.existsSync(path.join(CLAUDE_CONFIG_DIR, 'settings.json')), false);
});

test('writeSettingsText rejects comments that the CLI would ignore', async () => {
  const cwd = project();
  await assert.rejects(() => writeSettingsText('local', cwd, '// note\n{"model":"x"}'), /只接受标准 JSON/);
  assert.equal(readSettingsFile('local', cwd).exists, false);
});

test('writeSettingsText flags a relaxed file so the UI can warn', async () => {
  const cwd = project();
  const file = path.join(cwd, '.claude', 'settings.local.json');
  fs.writeFileSync(file, '// note\n{"model":"x"}');
  const read = readSettingsFile('local', cwd);
  assert.equal(read.relaxed, true);
  assert.deepEqual(read.value, { model: 'x' });
});

test('a settings file that is not an object is reported, never treated as empty', async () => {
  // Reading `[1,2]` as `{}` let the patch path merge onto nothing and overwrite
  // the file, so a shape the CLI does not read must surface as an error.
  const cwd = project();
  const file = path.join(cwd, '.claude', 'settings.local.json');
  for (const text of ['[1,2]', '"hi"', '42', 'null']) {
    fs.writeFileSync(file, text);
    const read = readSettingsFile('local', cwd);
    assert.equal(read.exists, true);
    assert.equal(read.error !== undefined, true, `${text} should report an error`);
    assert.deepEqual(read.value, {});
  }
  fs.writeFileSync(file, '{"model":"x"}');
  assert.equal(readSettingsFile('local', cwd).error, undefined);
});

test('user settings are written under CLAUDE_CONFIG_DIR', async () => {
  const result = await writeSettingsObject('user', null, { model: 'x' });
  assert.equal(result.path, path.join(CLAUDE_CONFIG_DIR, 'settings.json'));
  assert.equal(fs.readFileSync(result.path, 'utf8').includes('"model": "x"'), true);
  assert.equal(fs.statSync(result.path).mode & 0o777, 0o600);
});

test('findInvalidKeys names the key that makes the CLI drop a file', async () => {
  assert.deepEqual(await findInvalidKeys('local', { model: 'm', claudeMd: ['x'] }), ['claudeMd']);
});

test('findInvalidKeys descends into nested objects', async () => {
  assert.deepEqual(
    await findInvalidKeys('local', {
      model: 'm',
      permissions: { defaultMode: 'bogus', allow: ['Bash'] },
    }),
    ['permissions.defaultMode'],
  );
});

test('findInvalidKeys reports every bad key, not just the first', async () => {
  const found = await findInvalidKeys('local', {
    model: 'm',
    claudeMd: ['x'],
    permissions: { defaultMode: 'bogus' },
  });
  assert.deepEqual(found?.sort(), ['claudeMd', 'permissions.defaultMode']);
});

test('findInvalidKeys returns an empty list for a file the CLI accepts', async () => {
  assert.deepEqual(await findInvalidKeys('local', { model: 'm', theme: 'dark' }), []);
});

test('findInvalidKeys stays within its probe budget on a large file', async () => {
  const huge: Record<string, unknown> = { claudeMd: ['x'] };
  for (let i = 0; i < 300; i += 1) huge[`unknownKey${i}`] = i;
  const found = await findInvalidKeys('local', huge);
  assert.deepEqual(found, ['claudeMd']);
});

test('findInvalidKeys leaves the real user settings file untouched', async () => {
  const file = path.join(CLAUDE_CONFIG_DIR, 'settings.json');
  const original = JSON.stringify({ claudeMd: ['x'], model: 'm' });
  fs.writeFileSync(file, original);
  const before = process.env.CLAUDE_CONFIG_DIR;
  try {
    assert.deepEqual(await findInvalidKeys('user', { claudeMd: ['x'], model: 'm' }), ['claudeMd']);
    assert.equal(fs.readFileSync(file, 'utf8'), original);
    // The user tier is probed in a worker; the server's own view of the config
    // dir must never move, or concurrent reads would resolve the sandbox.
    assert.equal(process.env.CLAUDE_CONFIG_DIR, before);
  } finally {
    fs.rmSync(file, { force: true });
  }
});

test('a user-tier probe does not move the config dir while it runs', async () => {
  const before = process.env.CLAUDE_CONFIG_DIR;
  const seen: (string | undefined)[] = [];
  const timer = setInterval(() => seen.push(process.env.CLAUDE_CONFIG_DIR), 0);
  try {
    await findInvalidKeys('user', { claudeMd: ['x'], model: 'm' });
  } finally {
    clearInterval(timer);
  }
  assert.ok(seen.length > 0, 'sampled the env while the probe was running');
  assert.deepEqual(
    [...new Set(seen)].filter((value) => value !== before),
    [],
    'CLAUDE_CONFIG_DIR stayed on the real directory during the probe',
  );
});

test('findInvalidKeys does not blame keys the CLI merely ignores', async () => {
  // deniedModels is honored from managed settings only. It makes the tier
  // unlisted without making it invalid, so it must not be reported as the
  // reason the file was dropped.
  assert.deepEqual(await findInvalidKeys('user', { deniedModels: ['claude-opus-5'] }), []);
  assert.deepEqual(await findInvalidKeys('local', { theme: 'dark', availableModelsMatch: 'exact' }), []);
});

test('findInvalidKeys still names a real error next to an ignored key', async () => {
  assert.deepEqual(
    await findInvalidKeys('user', {
      deniedModels: ['claude-opus-5'],
      statusLine: { padding: 2 },
    }),
    ['statusLine.padding'],
  );
});

test('findInvalidKeys reports an empty nested object at its parent path', async () => {
  // `claudeMd` must be a string; an empty object is rejected. Reporting
  // `claudeMd.` would be a path no field can match.
  const found = await findInvalidKeys('local', { model: 'm', claudeMd: {} });
  assert.deepEqual(found, ['claudeMd']);
});

test('buildSettingsSnapshot marks only the tier the CLI actually drops', async () => {
  const cwd = project();
  fs.writeFileSync(path.join(cwd, '.claude', 'settings.local.json'), '{"claudeMd":["x"]}');
  const snapshot = await buildSettingsSnapshot(cwd);
  const local = snapshot.files.find((file) => file.scope === 'local');
  assert.deepEqual(local?.invalidKeys, ['claudeMd']);
  const projectTier = snapshot.files.find((file) => file.scope === 'project');
  assert.equal(projectTier?.invalidKeys, undefined);
});

test('buildSettingsSnapshot leaves a healthy file unmarked', async () => {
  const cwd = project();
  fs.writeFileSync(path.join(cwd, '.claude', 'settings.local.json'), '{"model":"m"}');
  const snapshot = await buildSettingsSnapshot(cwd);
  assert.equal(snapshot.files.find((file) => file.scope === 'local')?.invalidKeys, undefined);
});

test('a snapshot carries the version of each existing file', async () => {
  const cwd = project();
  fs.writeFileSync(path.join(cwd, '.claude', 'settings.local.json'), '{"model":"m"}');
  const snapshot = await buildSettingsSnapshot(cwd);
  const local = snapshot.files.find((file) => file.scope === 'local');
  assert.equal(typeof local?.version, 'string');
  // Same bytes, same version — the probe must not have rewritten anything.
  assert.equal(local?.version, settingsFileVersion('local', cwd));
  assert.equal(snapshot.files.find((file) => file.scope === 'project')?.version, undefined);
});

test('writeSettingsObject refuses a version that no longer matches', async () => {
  const cwd = project();
  const file = path.join(cwd, '.claude', 'settings.local.json');
  fs.writeFileSync(file, '{"model":"m"}');
  const stale = settingsFileVersion('local', cwd);
  // Somebody else edits the file between the read and the write.
  fs.writeFileSync(file, '{"model":"other"}');
  await assert.rejects(() => writeSettingsObject('local', cwd, { model: 'mine' }, stale), SettingsConflictError);
  // The competing write survives untouched.
  assert.equal(fs.readFileSync(file, 'utf8'), '{"model":"other"}');
});

test('writeSettingsObject accepts the version it read', async () => {
  const cwd = project();
  const file = path.join(cwd, '.claude', 'settings.local.json');
  fs.writeFileSync(file, '{"model":"m"}');
  const version = settingsFileVersion('local', cwd);
  await writeSettingsObject('local', cwd, { model: 'mine' }, version);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).model, 'mine');
});

test('an absent file is a version of its own, so "create" is also guarded', async () => {
  const cwd = project();
  const file = path.join(cwd, '.claude', 'settings.local.json');
  assert.equal(settingsFileVersion('local', cwd), null);
  // Reading it as absent, then somebody else creates it first.
  fs.writeFileSync(file, '{"model":"theirs"}');
  await assert.rejects(() => writeSettingsObject('local', cwd, { model: 'mine' }, null), SettingsConflictError);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"model":"theirs"}');
});

test('writeSettingsText is guarded by the same version check', async () => {
  const cwd = project();
  const file = path.join(cwd, '.claude', 'settings.local.json');
  fs.writeFileSync(file, '{"model":"m"}');
  const stale = settingsFileVersion('local', cwd);
  fs.writeFileSync(file, '{"model":"other"}');
  await assert.rejects(() => writeSettingsText('local', cwd, '{"model":"mine"}', stale), SettingsConflictError);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"model":"other"}');
});

test('omitting the version keeps the unconditional write path', async () => {
  const cwd = project();
  const file = path.join(cwd, '.claude', 'settings.local.json');
  fs.writeFileSync(file, '{"model":"m"}');
  await writeSettingsObject('local', cwd, { model: 'mine' });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).model, 'mine');
});

/* ------------------------------- backups -------------------------------- */

function localFile(cwd: string): string {
  return path.join(cwd, '.claude', 'settings.local.json');
}

/** Finds the stored snapshot file under the state dir, wherever the key hashed to. */
function findSnapshotFile(id: string): string {
  const found = fs
    .readdirSync(path.join(stateDir, 'settings-backups'), { recursive: true })
    .map(String)
    .find((name) => name.endsWith(`${id}.json`));
  assert.ok(found, `snapshot ${id} not found`);
  return path.join(stateDir, 'settings-backups', found);
}

test('a successful write leaves a snapshot of what was there before', async () => {
  const cwd = project();
  const file = localFile(cwd);
  fs.writeFileSync(file, '{"model":"before"}');
  await writeSettingsObject('local', cwd, { model: 'after' });
  const [snapshot] = listSnapshots(file);
  assert.ok(snapshot, 'expected one snapshot');
  // The snapshot holds the *previous* content, which is the thing worth undo.
  assert.deepEqual(JSON.parse(readSnapshot(file, snapshot.id)!), { model: 'before' });
});

test('a rejected write leaves no snapshot', async () => {
  const cwd = project();
  const file = localFile(cwd);
  fs.writeFileSync(file, '{"model":"before"}');
  await assert.rejects(() => writeSettingsObject('local', cwd, { claudeMd: ['x'] }));
  assert.deepEqual(listSnapshots(file), []);
});

test('rewriting identical content records nothing', async () => {
  const cwd = project();
  const file = localFile(cwd);
  fs.writeFileSync(file, '{\n  "model": "same"\n}\n');
  await writeSettingsObject('local', cwd, { model: 'same' });
  assert.deepEqual(listSnapshots(file), []);
});

test('creating a file records nothing to undo', async () => {
  const cwd = project();
  await writeSettingsObject('local', cwd, { model: 'first' });
  assert.deepEqual(listSnapshots(localFile(cwd)), []);
});

test('snapshots are capped and the oldest goes first', async () => {
  const cwd = project();
  const file = localFile(cwd);
  for (let i = 0; i < 24; i += 1) {
    fs.writeFileSync(file, JSON.stringify({ model: `v${i}` }));
    await writeSettingsObject('local', cwd, { model: `v${i + 1}` });
  }
  assert.equal(listSnapshots(file).length, 20);
  // The surviving snapshots are the newest ones.
  const texts = listSnapshots(file).map((s) => JSON.parse(readSnapshot(file, s.id)!).model);
  assert.equal(texts[0], 'v23');
});

test('restoring puts the old text back', async () => {
  const cwd = project();
  const file = localFile(cwd);
  fs.writeFileSync(file, '{"model":"before"}');
  await writeSettingsObject('local', cwd, { model: 'after' });
  const [snapshot] = listSnapshots(file);
  await restoreSettingsSnapshot('local', cwd, snapshot.id);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { model: 'before' });
});

test('a restore the CLI would reject fails and leaves the file alone', async () => {
  const cwd = project();
  const file = localFile(cwd);
  fs.writeFileSync(file, '{"model":"good"}');
  await writeSettingsObject('local', cwd, { model: 'after' });
  const [snapshot] = listSnapshots(file);
  assert.ok(snapshot);

  // Rewrite that snapshot's stored text into something the CLI now refuses, as
  // an old snapshot meeting a stricter schema would.
  const stored = findSnapshotFile(snapshot.id);
  const body = JSON.parse(fs.readFileSync(stored, 'utf8'));
  body.text = '{"claudeMd":["x"]}';
  fs.writeFileSync(stored, JSON.stringify(body));

  await assert.rejects(() => restoreSettingsSnapshot('local', cwd, snapshot.id), /会丢弃这个文件里的全部设置/);
  // The rollback keeps whatever was on disk before the attempt.
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { model: 'after' });
});

test('an unknown or malformed snapshot id is refused', async () => {
  const cwd = project();
  const file = localFile(cwd);
  fs.writeFileSync(file, '{"model":"m"}');
  await assert.rejects(() => restoreSettingsSnapshot('local', cwd, '../../etc/passwd'), /找不到这个历史版本/);
  await assert.rejects(() => restoreSettingsSnapshot('local', cwd, '9999999999999-abcdef'), /找不到这个历史版本/);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { model: 'm' });
});
