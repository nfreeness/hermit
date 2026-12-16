import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * The prompt store is the one owner of the prompt library and the per-session
 * bindings. These tests run against a private state dir: the module resolves
 * its paths at import time, so the env must be set before the import.
 */
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-prompts-test-'));
process.env.HERMIT_STATE_DIR = dataDir;
// A dev/app shell exports HERMIT_CONFIG_FILE to the production file; it outranks
// HERMIT_STATE_DIR, so without this the tests would write real preferences.
process.env.HERMIT_CONFIG_FILE = path.join(dataDir, 'config.json');

const { PromptStore, PromptStoreError } = await import('./system-prompts.js');
const { getPreferences, initializeConfigRecovery } = await import('../config.js');
await initializeConfigRecovery();
// 内置提示词的白名单由注册表派生；这里注册真实的 harness，不 mock 后端名。
await import('../claude/backend.js');
await import('../codex/backend.js');

test.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

function store(): InstanceType<typeof PromptStore> {
  return new PromptStore(dataDir);
}

function failure(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof PromptStoreError, `expected PromptStoreError, got ${String(error)}`);
    return error.code;
  }
  assert.fail('expected a failure');
}

async function rejection(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (error) {
    assert.ok(error instanceof PromptStoreError, `expected PromptStoreError, got ${String(error)}`);
    return error.code;
  }
  assert.fail('expected a rejection');
}

test('an empty library still lists both builtin rows', () => {
  const listed = store().list();
  assert.equal(listed.backend, 'claude-code');
  assert.equal(listed.corrupt, undefined);
  assert.deepEqual(
    listed.prompts.map((prompt) => [prompt.id, prompt.kind, prompt.builtin]),
    [
      ['claude_code', 'preset', true],
      ['none', 'none', true],
    ],
  );
});

test('builtins are listed per backend instead of copying the Claude rows', () => {
  const prompts = store();
  const claude = prompts.list('claude-code');
  assert.deepEqual(
    claude.prompts.map((prompt) => [prompt.id, prompt.kind, prompt.builtin]),
    [
      ['claude_code', 'preset', true],
      ['none', 'none', true],
    ],
  );
  const codex = prompts.list('codex');
  assert.equal(codex.backend, 'codex');
  assert.deepEqual(
    codex.prompts.map((prompt) => [prompt.id, prompt.kind, prompt.builtin]),
    [['runtime_default', 'none', true]],
  );
});

test('create, read, update and delete a user prompt', async () => {
  const prompts = store();
  const created = await prompts.create({ name: '  研究  ', text: 'You are a careful researcher.' });
  assert.equal(created.name, '研究');
  assert.equal(created.kind, 'custom');
  assert.equal(created.charCount, 'You are a careful researcher.'.length);

  assert.equal(prompts.get(created.id).text, 'You are a careful researcher.');
  assert.ok(prompts.list().prompts.some((prompt) => prompt.id === created.id));

  const updated = await prompts.update(created.id, { text: 'New text.' });
  assert.equal(updated.charCount, 9);
  assert.equal(prompts.get(created.id).text, 'New text.');

  await prompts.delete(created.id);
  assert.equal(
    failure(() => prompts.get(created.id)),
    'system_prompt_unknown',
  );
});

test('validation rejects empty, oversized and reserved content', async () => {
  const prompts = store();
  assert.equal(await rejection(() => prompts.create({ name: '', text: 'x' })), 'system_prompt_name_invalid');
  assert.equal(await rejection(() => prompts.create({ name: 'x', text: '   ' })), 'system_prompt_text_empty');
  assert.equal(
    await rejection(() => prompts.create({ name: 'x', text: '__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__' })),
    'system_prompt_reserved_marker',
  );
  assert.equal(
    await rejection(() => prompts.create({ name: 'x', text: 'a'.repeat(64 * 1024 + 1) })),
    'system_prompt_too_large',
  );
  assert.equal(
    await rejection(() => prompts.create({ name: 'x'.repeat(81), text: 'x' })),
    'system_prompt_name_invalid',
  );
  assert.equal(
    failure(() => prompts.get('missing')),
    'system_prompt_unknown',
  );
  assert.equal(
    failure(() => prompts.get('claude_code')),
    'system_prompt_builtin',
  );
});

test('a user prompt that is the configured default cannot be deleted', async () => {
  const prompts = store();
  const created = await prompts.create({ name: 'Default', text: 'Prompt text.' });
  await prompts.updateDefaults({ 'claude-code': created.id });
  assert.equal(await rejection(() => prompts.delete(created.id)), 'system_prompt_is_default');
  // Replacing the default releases it.
  await prompts.updateDefaults({ 'claude-code': 'none' });
  await prompts.delete(created.id);
});

test('defaults accept builtins and reject unknown user ids', async () => {
  const prompts = store();
  await prompts.updateDefaults({ 'claude-code': 'claude_code' });
  assert.equal(getPreferences().defaultSystemPromptIds?.['claude-code'], 'claude_code');
  await prompts.updateDefaults({ 'claude-code': 'none' });
  assert.equal(getPreferences().defaultSystemPromptIds?.['claude-code'], 'none');
  assert.equal(
    await rejection(() => prompts.updateDefaults({ 'claude-code': 'does-not-exist' })),
    'system_prompt_unknown',
  );
  await prompts.updateDefaults({ 'claude-code': null });
  assert.equal(getPreferences().defaultSystemPromptIds?.['claude-code'], undefined);
  await prompts.updateDefaults({ 'claude-code': 'claude_code' });
});

test('a draft resolves the explicit id, then the configured default', async () => {
  const prompts = store();
  await prompts.updateDefaults({ 'claude-code': 'none' });
  assert.deepEqual(prompts.bindingForRun({ sessionId: null }).resolved, { kind: 'none' });
  assert.deepEqual(prompts.bindingForRun({ sessionId: null, draftSystemPromptId: 'claude_code' }).resolved, {
    kind: 'preset',
  });

  const created = await prompts.create({ name: 'Custom', text: 'Custom system prompt.' });
  await prompts.updateDefaults({ 'claude-code': created.id });
  const resolved = prompts.bindingForRun({ sessionId: null });
  assert.deepEqual(resolved.resolved, { kind: 'custom', text: 'Custom system prompt.' });
  assert.equal(resolved.binding?.kind, 'custom');
  assert.equal(resolved.binding?.promptId, created.id);
  assert.match(resolved.binding?.textHash ?? '', /^[0-9a-f]{64}$/);

  assert.equal(
    failure(() => prompts.bindingForRun({ sessionId: null, draftSystemPromptId: 'gone' })),
    'system_prompt_unknown',
  );
  await prompts.updateDefaults({ 'claude-code': 'claude_code' });
});

test('a Codex draft falls back to the runtime default and records the real backend', async () => {
  const prompts = store();
  const run = prompts.bindingForRun({ sessionId: null, backend: 'codex' });
  assert.deepEqual(run.resolved, { kind: 'none' });
  assert.equal(run.source, 'default');
  assert.equal(run.binding?.backend, 'codex');
  assert.equal(run.binding?.kind, 'none');

  await prompts.updateDefaults({ codex: 'runtime_default' });
  assert.equal(getPreferences().defaultSystemPromptIds?.codex, 'runtime_default');
  // 内置值属于各自后端，不能把 Claude 的 preset 记成 Codex 的默认。
  assert.equal(await rejection(() => prompts.updateDefaults({ codex: 'claude_code' })), 'system_prompt_unknown');
  assert.equal(
    await rejection(() => prompts.updateDefaults({ 'claude-code': 'runtime_default' })),
    'system_prompt_unknown',
  );
  await prompts.updateDefaults({ codex: null });
});

test('a Codex draft resolves a custom prompt and keeps it across restarts', async () => {
  const prompts = store();
  const created = await prompts.create({ name: 'Codex custom', text: 'Codex prompt.' });
  const run = prompts.bindingForRun({ sessionId: null, backend: 'codex', draftSystemPromptId: created.id });
  assert.deepEqual(run.resolved, { kind: 'custom', text: 'Codex prompt.' });
  assert.equal(run.binding?.backend, 'codex');
  assert.equal(run.binding?.promptId, created.id);

  assert.ok(run.binding);
  prompts.saveBinding('session-codex', run.binding);
  const reopened = store();
  assert.deepEqual(reopened.bindingForRun({ sessionId: 'session-codex', backend: 'codex' }).resolved, {
    kind: 'custom',
    text: 'Codex prompt.',
  });

  await prompts.updateDefaults({ codex: created.id });
  assert.equal(await rejection(() => prompts.delete(created.id)), 'system_prompt_is_default');
  await prompts.updateDefaults({ codex: 'runtime_default' });
  await prompts.delete(created.id);
});

test('a binding recorded before backend awareness still reads for Codex', async () => {
  const prompts = store();
  // 旧绑定总是写 backend: 'claude-code'；Codex 会话创建时可能已经带着它。
  prompts.saveBinding('session-legacy-preset', { backend: 'claude-code', kind: 'preset', createdAt: 'now' });
  const preset = prompts.bindingForRun({ sessionId: 'session-legacy-preset', backend: 'codex' });
  assert.deepEqual(preset.resolved, { kind: 'preset' });
  assert.equal(preset.binding?.backend, 'claude-code');
  // 显示按会话后端归类：Codex 上 preset 实际就是运行时默认。
  assert.deepEqual(prompts.bindingForSummary('session-legacy-preset', 'codex'), {
    id: 'runtime_default',
    kind: 'preset',
  });

  const created = await prompts.create({ name: 'Legacy custom', text: 'Legacy text.' });
  const built = prompts.bindingForRun({ sessionId: null, draftSystemPromptId: created.id }).binding;
  assert.ok(built);
  prompts.saveBinding('session-legacy-custom', built);
  assert.deepEqual(prompts.bindingForRun({ sessionId: 'session-legacy-custom', backend: 'codex' }).resolved, {
    kind: 'custom',
    text: 'Legacy text.',
  });
});

test('an existing session never follows the current default', async () => {
  const prompts = store();
  const created = await prompts.create({ name: 'One', text: 'First prompt.' });
  const run = prompts.bindingForRun({ sessionId: null, draftSystemPromptId: created.id });
  assert.ok(run.binding);
  prompts.saveBinding('session-a', run.binding);

  await prompts.updateDefaults({ 'claude-code': 'none' });
  const again = prompts.bindingForRun({ sessionId: 'session-a' });
  assert.deepEqual(again.resolved, { kind: 'custom', text: 'First prompt.' });
  assert.equal(again.source, 'session');

  // A session created before the feature has no binding and keeps the CLI's
  // minimal default instead of silently adopting today's preference.
  assert.deepEqual(prompts.bindingForRun({ sessionId: 'session-old' }), {
    resolved: { kind: 'none' },
    source: 'absent',
  });
  assert.equal(prompts.bindingForSummary('session-old'), undefined);
  await prompts.updateDefaults({ 'claude-code': 'claude_code' });
});

test('a session id that could address another path is treated as absent', () => {
  const prompts = store();
  assert.equal(prompts.bindingForCopy('../../etc/passwd'), undefined);
  assert.equal(prompts.bindingForSummary('../outside'), undefined);
});

test('a binding blob is verified, not trusted', async () => {
  const prompts = store();
  const created = await prompts.create({ name: 'Blob', text: 'Blob text.' });
  const binding = prompts.bindingForRun({ sessionId: null, draftSystemPromptId: created.id }).binding;
  assert.ok(binding?.textHash);

  const blob = path.join(prompts.blobsDir, `${binding.textHash}.txt`);
  assert.equal(fs.readFileSync(blob, 'utf8'), 'Blob text.');
  assert.equal(fs.statSync(blob).mode & 0o777, 0o600);

  fs.writeFileSync(blob, 'tampered');
  assert.equal(
    failure(() => prompts.bindingForRun({ sessionId: null, explicit: binding })),
    'system_prompt_blob_corrupt',
  );

  fs.rmSync(blob);
  assert.equal(
    failure(() => prompts.bindingForRun({ sessionId: null, explicit: binding })),
    'system_prompt_blob_missing',
  );
});

test('a malformed binding is corrupt, while a missing file is absent', () => {
  const prompts = store();
  prompts.saveBinding('session-b', { backend: 'claude-code', kind: 'preset', createdAt: 'now' });
  assert.deepEqual(prompts.bindingForSummary('session-b'), { id: 'claude_code', kind: 'preset' });

  fs.writeFileSync(path.join(prompts.bindingsDir, 'session-c.json'), '{not json');
  assert.equal(prompts.bindingForSummary('session-c'), undefined);
  assert.equal(
    failure(() => prompts.bindingForCopy('session-c')),
    'system_prompt_binding_corrupt',
  );

  // A custom binding without a hash is missing its text, not a different prompt.
  fs.writeFileSync(
    path.join(prompts.bindingsDir, 'session-d.json'),
    JSON.stringify({ backend: 'claude-code', kind: 'custom', createdAt: 'now' }),
  );
  assert.equal(
    failure(() => prompts.bindingForCopy('session-d')),
    'system_prompt_blob_missing',
  );
});

test('bindings survive a restart and copies carry the same text hash', () => {
  const prompts = store();
  const created = prompts.bindingForRun({ sessionId: null, draftSystemPromptId: 'none' }).binding;
  assert.ok(created);
  prompts.saveBinding('session-e', created);

  const reopened = store();
  assert.deepEqual(reopened.bindingForSummary('session-e'), { id: 'none', kind: 'none' });
  reopened.copyBinding('session-e', 'session-f');
  assert.deepEqual(reopened.bindingForSummary('session-f'), { id: 'none', kind: 'none' });
});

test('a copy refuses a binding whose text no longer resolves', async () => {
  const prompts = store();
  const created = await prompts.create({ name: 'Copy', text: 'Copy text.' });
  const built = prompts.bindingForRun({ sessionId: null, draftSystemPromptId: created.id });
  assert.ok(built.binding?.textHash);
  prompts.saveBinding('session-g', built.binding);
  fs.rmSync(path.join(prompts.blobsDir, `${built.binding.textHash}.txt`));
  // Fork fails before anything is written rather than creating a session whose
  // first turn cannot start.
  assert.equal(
    failure(() => prompts.bindingForCopy('session-g')),
    'system_prompt_blob_missing',
  );
});

test('a corrupt library keeps builtins usable and refuses user writes', async () => {
  const prompts = store();
  const original = fs.existsSync(prompts.promptsFile) ? fs.readFileSync(prompts.promptsFile, 'utf8') : null;
  fs.writeFileSync(prompts.promptsFile, '{broken');
  try {
    const listed = prompts.list();
    assert.equal(listed.corrupt, true);
    assert.equal(listed.prompts.length, 2);
    assert.equal(await rejection(() => prompts.create({ name: 'x', text: 'x' })), 'system_prompt_store_corrupt');
    const backups = fs.readdirSync(path.dirname(prompts.promptsFile)).filter((name) => name.includes('.corrupt-'));
    assert.equal(backups.length, 1);

    // Builtin defaults do not read the library, so they still work.
    await prompts.updateDefaults({ 'claude-code': 'none' });
    // A user default cannot be validated while the library is corrupt.
    assert.equal(
      await rejection(() => prompts.updateDefaults({ 'claude-code': 'some-id' })),
      'system_prompt_store_corrupt',
    );
    await prompts.updateDefaults({ 'claude-code': 'claude_code' });
  } finally {
    if (original === null) fs.rmSync(prompts.promptsFile, { force: true });
    else fs.writeFileSync(prompts.promptsFile, original);
  }
});

test('a failed binding write is retried instead of becoming absent', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-prompts-write-'));
  try {
    const prompts = new PromptStore(dir);
    const binding = { backend: 'claude-code' as const, kind: 'none' as const, createdAt: 'now' };
    fs.chmodSync(prompts.bindingsDir, 0o500);
    try {
      assert.equal(
        failure(() => prompts.saveBinding('session-write-fail', binding)),
        'system_prompt_binding_write_failed',
      );
      // The in-memory copy must produce a write error, not the legacy absent
      // path that would silently run with the CLI minimum prompt.
      assert.equal(
        failure(() => prompts.bindingForRun({ sessionId: 'session-write-fail' })),
        'system_prompt_binding_write_failed',
      );
    } finally {
      fs.chmodSync(prompts.bindingsDir, 0o700);
    }
    const resolved = prompts.bindingForRun({ sessionId: 'session-write-fail' });
    assert.equal(resolved.source, 'session');
    assert.deepEqual(resolved.resolved, { kind: 'none' });
    prompts.deleteBinding('session-write-fail');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a repaired binding file is re-read without a restart', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-prompts-repair-'));
  try {
    const prompts = new PromptStore(dir);
    const file = path.join(prompts.bindingsDir, 'session-repair.json');
    fs.writeFileSync(file, '{broken');
    assert.equal(
      failure(() => prompts.bindingForRun({ sessionId: 'session-repair' })),
      'system_prompt_binding_corrupt',
    );
    fs.writeFileSync(file, JSON.stringify({ backend: 'claude-code', kind: 'preset', createdAt: 'now' }));
    assert.deepEqual(prompts.bindingForRun({ sessionId: 'session-repair' }).resolved, { kind: 'preset' });
    prompts.deleteBinding('session-repair');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a transient binding directory read error recovers on the next read', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-prompts-dir-'));
  const prompts = new PromptStore(dir);
  try {
    fs.chmodSync(prompts.bindingsDir, 0o000);
    try {
      const reopened = new PromptStore(dir);
      assert.equal(
        failure(() => reopened.bindingForRun({ sessionId: 'session-dir' })),
        'system_prompt_binding_corrupt',
      );
      fs.chmodSync(prompts.bindingsDir, 0o700);
      assert.deepEqual(reopened.bindingForRun({ sessionId: 'session-dir' }), {
        resolved: { kind: 'none' },
        source: 'absent',
      });
    } finally {
      fs.chmodSync(prompts.bindingsDir, 0o700);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('deleting bindings removes the file and an unreferenced blob', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-prompts-gc-'));
  try {
    const prompts = new PromptStore(dir);
    const created = await prompts.create({ name: 'GC', text: 'GC text.' });
    const built = prompts.bindingForRun({ sessionId: null, draftSystemPromptId: created.id });
    const binding = built.binding!;
    assert.ok(binding.textHash);
    prompts.saveBinding('session-gc-a', binding);
    prompts.saveBinding('session-gc-b', binding);
    const blob = path.join(prompts.blobsDir, `${binding.textHash}.txt`);
    assert.ok(fs.existsSync(blob));

    prompts.deleteBinding('session-gc-a');
    assert.equal(fs.existsSync(path.join(prompts.bindingsDir, 'session-gc-a.json')), false);
    assert.ok(fs.existsSync(blob), 'the other binding still references the blob');

    prompts.deleteBinding('session-gc-b');
    assert.equal(fs.existsSync(blob), false);
    await prompts.delete(created.id);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('GC treats a pending binding as a live reference', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-prompts-gc-pending-'));
  try {
    const prompts = new PromptStore(dir);
    const created = await prompts.create({ name: 'Pending', text: 'Pending text.' });
    const binding = prompts.bindingForRun({ sessionId: null, draftSystemPromptId: created.id }).binding!;
    const blob = path.join(prompts.blobsDir, `${binding.textHash}.txt`);
    fs.chmodSync(prompts.bindingsDir, 0o500);
    try {
      assert.equal(
        failure(() => prompts.saveBinding('session-pending', binding)),
        'system_prompt_binding_write_failed',
      );
    } finally {
      fs.chmodSync(prompts.bindingsDir, 0o700);
    }
    prompts.saveBinding('session-other', binding);
    prompts.deleteBinding('session-other');
    assert.ok(fs.existsSync(blob), 'the pending binding still needs this blob');

    // The next read retries the pending write; only then may GC collect it.
    assert.deepEqual(prompts.bindingForRun({ sessionId: 'session-pending' }).resolved, {
      kind: 'custom',
      text: 'Pending text.',
    });
    prompts.deleteBinding('session-pending');
    assert.equal(fs.existsSync(blob), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('deleting a pending-only binding releases its blob', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-prompts-delete-pending-'));
  try {
    const prompts = new PromptStore(dir);
    const created = await prompts.create({ name: 'Delete pending', text: 'Delete pending text.' });
    const binding = prompts.bindingForRun({ sessionId: null, draftSystemPromptId: created.id }).binding!;
    const blob = path.join(prompts.blobsDir, `${binding.textHash}.txt`);
    fs.chmodSync(prompts.bindingsDir, 0o500);
    try {
      assert.equal(
        failure(() => prompts.saveBinding('session-pending-delete', binding)),
        'system_prompt_binding_write_failed',
      );
    } finally {
      fs.chmodSync(prompts.bindingsDir, 0o700);
    }
    assert.ok(fs.existsSync(blob));
    assert.equal(fs.existsSync(path.join(prompts.bindingsDir, 'session-pending-delete.json')), false);

    prompts.deleteBinding('session-pending-delete');
    assert.equal(fs.existsSync(blob), false);
    assert.deepEqual(prompts.bindingForRun({ sessionId: 'session-pending-delete' }), {
      resolved: { kind: 'none' },
      source: 'absent',
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('GC never deletes a blob while the binding directory could not be scanned', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-prompts-gc-load-'));
  try {
    const seed = new PromptStore(dir);
    const created = await seed.create({ name: 'Shared', text: 'Shared text.' });
    const binding = seed.bindingForRun({ sessionId: null, draftSystemPromptId: created.id }).binding!;
    seed.saveBinding('session-old', binding);
    const blob = path.join(seed.blobsDir, `${binding.textHash}.txt`);
    assert.ok(fs.existsSync(blob));

    // The constructor cannot list the directory, so it cannot know about
    // `session-old` when a new binding is deleted moments later.
    fs.chmodSync(seed.bindingsDir, 0o000);
    let prompts: InstanceType<typeof PromptStore>;
    try {
      prompts = new PromptStore(dir);
    } finally {
      fs.chmodSync(seed.bindingsDir, 0o700);
    }
    prompts!.saveBinding('session-new', binding);
    prompts!.deleteBinding('session-new');

    assert.ok(fs.existsSync(blob), 'the old session still references this blob');
    assert.deepEqual(prompts!.bindingForRun({ sessionId: 'session-old' }).resolved, {
      kind: 'custom',
      text: 'Shared text.',
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a failed binding unlink leaves the cached binding in place', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-prompts-unlink-'));
  try {
    const prompts = new PromptStore(dir);
    prompts.saveBinding('session-unlink', { backend: 'claude-code', kind: 'preset', createdAt: 'now' });
    const file = path.join(prompts.bindingsDir, 'session-unlink.json');
    fs.rmSync(file);
    fs.mkdirSync(file);

    assert.equal(
      failure(() => prompts.deleteBinding('session-unlink')),
      'system_prompt_binding_write_failed',
    );
    // The file is still on disk, so the session must keep using its prompt.
    assert.deepEqual(prompts.bindingForSummary('session-unlink'), { id: 'claude_code', kind: 'preset' });

    fs.rmdirSync(file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('GC ignores a text hash that would leave the blob directory', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-prompts-gc-path-'));
  const sentinel = path.join(dir, '..', `hermit-escape-${process.pid}.txt`);
  try {
    const prompts = new PromptStore(dir);
    const hash = `../../hermit-escape-${process.pid}`;
    fs.writeFileSync(sentinel, 'must survive');
    fs.writeFileSync(
      path.join(prompts.bindingsDir, 'session-escape.json'),
      JSON.stringify({ backend: 'claude-code', kind: 'custom', textHash: hash, createdAt: 'now' }),
    );
    // Populate the binding cache through the normal read path first.
    assert.ok(prompts.bindingForSummary('session-escape'));

    prompts.deleteBinding('session-escape');
    assert.ok(fs.existsSync(sentinel), 'the path outside prompt-blobs must not be unlinked');
  } finally {
    fs.rmSync(sentinel, { force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a corrupt library falls back to the preset for an implicit default', async () => {
  const prompts = store();
  const created = await prompts.create({ name: 'Implicit', text: 'Implicit text.' });
  await prompts.updateDefaults({ 'claude-code': created.id });
  const original = fs.readFileSync(prompts.promptsFile, 'utf8');
  fs.writeFileSync(prompts.promptsFile, '{broken');
  try {
    const built = prompts.bindingForRun({ sessionId: null });
    assert.deepEqual(built.resolved, { kind: 'preset' });
    assert.equal(built.source, 'default');
  } finally {
    fs.writeFileSync(prompts.promptsFile, original);
    await prompts.updateDefaults({ 'claude-code': 'claude_code' });
    await prompts.delete(created.id);
  }
});
