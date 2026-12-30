import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SIDEBAR_BLOCK_PINNED, SIDEBAR_BLOCK_PROJECTS } from '@hermit/protocol';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-sidebar-commands-test-'));
process.env.HERMIT_DATA_DIR = dataDir;
process.env.HERMIT_STATE_DIR = path.join(dataDir, 'state');
process.env.HERMIT_CONFIG_FILE = path.join(dataDir, 'config.json');

const { CONFIG_FILE, applySidebarCommand, getPreferences, removePinnedOrderEntry, reloadConfigFromDisk } = await import(
  './config.js'
);

test.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

/** Start each case from an exact config file instead of leaking the last one. */
function reset(config: Record<string, unknown> = {}): void {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.rmSync(path.join(dataDir, 'config-backups'), { recursive: true, force: true });
  fs.rmSync(`${CONFIG_FILE}.intent.json`, { force: true });
  fs.rmSync(`${CONFIG_FILE}.revision-floor.json`, { force: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config));
  reloadConfigFromDisk();
}

const projectPath = '/work/hermit';

test('creating, renaming, reordering and deleting sections', async () => {
  reset();
  const first = await applySidebarCommand({ type: 'create-section', name: '  Todo  ' });
  assert.equal(first.ok, true);
  if (!first.ok) return;
  const todo = first.preferences.sidebarSections?.[0];
  assert.equal(todo?.name, 'Todo');
  assert.deepEqual(todo?.sessionIds, []);

  const duplicate = await applySidebarCommand({ type: 'create-section', name: 'todo' });
  assert.deepEqual(duplicate, { ok: false, error: 'section_duplicate' });

  await applySidebarCommand({ type: 'create-section', name: 'Review' });
  const created = getPreferences().sidebarSections ?? [];
  assert.equal(created.length, 2);

  const renamed = await applySidebarCommand({ type: 'rename-section', sectionId: todo!.id, name: 'Now' });
  assert.equal(renamed.ok, true);
  assert.deepEqual(
    getPreferences().sidebarSections?.map((section) => section.name),
    ['Now', 'Review'],
  );

  const moved = await applySidebarCommand({
    type: 'reorder-sections',
    order: [created[1]!.id, todo!.id],
  });
  assert.equal(moved.ok, true);
  assert.deepEqual(
    getPreferences().sidebarSections?.map((section) => section.name),
    ['Review', 'Now'],
  );

  const deleted = await applySidebarCommand({ type: 'delete-section', sectionId: todo!.id });
  assert.equal(deleted.ok, true);
  assert.deepEqual(
    getPreferences().sidebarSections?.map((section) => section.name),
    ['Review'],
  );
  assert.deepEqual(await applySidebarCommand({ type: 'delete-section', sectionId: todo!.id }), {
    ok: false,
    error: 'section_missing',
  });
});

test('reordering project sessions switches to manual and preserves hidden slots', async () => {
  reset({
    sessionSortMode: 'updated',
    projectSessionOrder: { [projectPath]: ['a', 'pinned', 'b', 'c'] },
  });
  const result = await applySidebarCommand({
    type: 'reorder-project-sessions',
    projectPath,
    order: ['c', 'a'],
  });
  assert.equal(result.ok, true);
  const preferences = getPreferences();
  assert.equal(preferences.sessionSortMode, 'manual');
  assert.deepEqual(preferences.projectSessionOrder?.[projectPath], ['c', 'pinned', 'b', 'a']);
});

test('restoring a project sort removes the snapshot and restores the mode', async () => {
  reset({
    sessionSortMode: 'manual',
    projectSessionOrder: { [projectPath]: ['a', 'b'] },
  });
  const result = await applySidebarCommand({
    type: 'restore-project-sort',
    projectPath,
    mode: 'updated',
    order: null,
  });
  assert.equal(result.ok, true);
  const preferences = getPreferences();
  assert.equal(preferences.sessionSortMode, 'updated');
  assert.equal(Object.hasOwn(preferences.projectSessionOrder ?? {}, projectPath), false);
});

test('moving a session into a section removes it from other sections and keeps pin state', async () => {
  reset({
    pinnedOrder: ['s1', 's2'],
    sidebarSections: [
      { id: 'one', name: 'One', sessionIds: ['s1', 's2'] },
      { id: 'two', name: 'Two', sessionIds: ['s3'] },
    ],
  });
  const result = await applySidebarCommand({
    type: 'move-session-to-section',
    sessionId: 's2',
    sectionId: 'two',
  });
  assert.equal(result.ok, true);
  const preferences = getPreferences();
  assert.deepEqual(preferences.pinnedOrder, ['s1', 's2']);
  assert.deepEqual(
    preferences.sidebarSections?.map((section) => section.sessionIds),
    [['s1'], ['s2', 's3']],
  );
});

test('moving a session back to its project leaves every section and keeps pin state', async () => {
  reset({
    pinnedOrder: ['s1', 's2'],
    sidebarSections: [{ id: 'one', name: 'One', sessionIds: ['s1', 's2'] }],
  });
  const result = await applySidebarCommand({ type: 'move-session-to-project', sessionId: 's1' });
  assert.equal(result.ok, true);
  const preferences = getPreferences();
  assert.deepEqual(preferences.pinnedOrder, ['s1', 's2']);
  assert.deepEqual(preferences.sidebarSections?.[0]?.sessionIds, ['s2']);
});

test('creating a section with a session places it there atomically and keeps pin state', async () => {
  reset({
    pinnedOrder: ['s1'],
    sidebarSections: [{ id: 'one', name: 'One', sessionIds: ['s1', 's2'] }],
    sidebarBlockOrder: [SIDEBAR_BLOCK_PINNED, 'one', SIDEBAR_BLOCK_PROJECTS],
  });
  const result = await applySidebarCommand({
    type: 'create-section',
    name: 'Fresh',
    id: 'fresh',
    sessionId: 's1',
  });
  assert.equal(result.ok, true);
  const preferences = getPreferences();
  assert.deepEqual(preferences.pinnedOrder, ['s1']);
  assert.deepEqual(
    preferences.sidebarSections?.map((section) => [section.id, section.sessionIds]),
    [
      ['one', ['s2']],
      ['fresh', ['s1']],
    ],
  );
  assert.deepEqual(preferences.sidebarBlockOrder, [SIDEBAR_BLOCK_PINNED, 'one', 'fresh', SIDEBAR_BLOCK_PROJECTS]);
});

test('a rejected create-section with a session leaves membership untouched', async () => {
  reset({ sidebarSections: [{ id: 'one', name: 'One', sessionIds: ['s1'] }] });
  assert.deepEqual(await applySidebarCommand({ type: 'create-section', name: 'one', sessionId: 's1' }), {
    ok: false,
    error: 'section_duplicate',
  });
  assert.deepEqual(await applySidebarCommand({ type: 'create-section', name: 'Two', sessionId: '' }), {
    ok: false,
    error: 'request_malformed',
  });
  assert.deepEqual(
    getPreferences().sidebarSections?.map((section) => [section.name, section.sessionIds]),
    [['One', ['s1']]],
  );
});

test('reordering a section keeps current-only members and drops stale submissions', async () => {
  reset({ sidebarSections: [{ id: 'one', name: 'One', sessionIds: ['a', 'hidden', 'b', 'c'] }] });
  const result = await applySidebarCommand({
    type: 'reorder-section-sessions',
    sectionId: 'one',
    order: ['c', 'gone', 'a'],
  });
  assert.equal(result.ok, true);
  assert.deepEqual(getPreferences().sidebarSections?.[0]?.sessionIds, ['c', 'hidden', 'b', 'a']);
});

test('reordering pinned sessions preserves pinned slots the client did not render', async () => {
  reset({ pinnedOrder: ['a', 'archived-pin', 'b'] });
  const result = await applySidebarCommand({ type: 'reorder-pinned', order: ['b', 'a'] });
  assert.equal(result.ok, true);
  assert.deepEqual(getPreferences().pinnedOrder, ['b', 'archived-pin', 'a']);
});

test('reordering pinned sessions inserts newly pinned ids only when the route vouches for them', async () => {
  reset({ pinnedOrder: [] });
  // Direct calls have no membership list, so they can only rearrange the
  // ranked subset; a rank-less pin or a forged id is never appended.
  await applySidebarCommand({ type: 'reorder-pinned', order: ['b', 'a', 'forged'] });
  assert.deepEqual(getPreferences().pinnedOrder, []);

  // The HTTP route passes the ids whose session state says they are pinned.
  const result = await applySidebarCommand(
    { type: 'reorder-pinned', order: ['b', 'a', 'forged'] },
    { pinnedIds: ['b', 'a'] },
  );
  assert.equal(result.ok, true);
  assert.deepEqual(getPreferences().pinnedOrder, ['b', 'a']);

  // Later drags still respect the submitted order and keep unrendered ranks.
  await applySidebarCommand({ type: 'reorder-pinned', order: ['a', 'b'] }, { pinnedIds: ['b', 'a'] });
  assert.deepEqual(getPreferences().pinnedOrder, ['a', 'b']);
});

test('a move that changes nothing does not bump the snapshot revision', async () => {
  reset({ sidebarSections: [{ id: 'one', name: 'One', sessionIds: ['s1'] }] });
  const before = getPreferences().preferencesRevision;
  assert.deepEqual(await applySidebarCommand({ type: 'move-session-to-section', sessionId: 's1', sectionId: 'one' }), {
    ok: true,
    preferences: getPreferences(),
    changed: false,
  });
  assert.equal(getPreferences().preferencesRevision, before);
});

test('moving a session to its own project leaves the revision alone', async () => {
  reset();
  const before = getPreferences().preferencesRevision;
  assert.deepEqual(await applySidebarCommand({ type: 'move-session-to-project', sessionId: 'unplaced' }), {
    ok: true,
    preferences: getPreferences(),
    changed: false,
  });
  assert.equal(getPreferences().preferencesRevision, before);
});

test('object-prototype project paths are rejected instead of reaching the order map', async () => {
  reset();
  for (const projectPath of ['__proto__', 'constructor', 'toString']) {
    assert.deepEqual(await applySidebarCommand({ type: 'reorder-project-sessions', projectPath, order: ['a'] }), {
      ok: false,
      error: 'request_malformed',
    });
  }
});

test('a command that changes nothing does not bump the snapshot revision', async () => {
  reset({ sessionSortMode: 'manual', projectSessionOrder: { [projectPath]: ['a', 'b'] } });
  const before = getPreferences().preferencesRevision;
  const result = await applySidebarCommand({
    type: 'reorder-project-sessions',
    projectPath,
    order: ['a', 'b'],
  });
  assert.deepEqual(result, {
    ok: true,
    preferences: getPreferences(),
    changed: false,
  });
  assert.equal(getPreferences().preferencesRevision, before);
});

test('malformed commands and section orders are rejected', async () => {
  reset({ sidebarSections: [{ id: 'one', name: 'One', sessionIds: [] }] });
  assert.deepEqual(await applySidebarCommand({ type: 'reorder-project-sessions', projectPath: '', order: [] }), {
    ok: false,
    error: 'request_malformed',
  });
  assert.deepEqual(await applySidebarCommand({ type: 'reorder-sections', order: ['one', 'missing'] }), {
    ok: false,
    error: 'section_order_invalid',
  });
  assert.deepEqual(await applySidebarCommand({ type: 'rename-section', sectionId: 'one', name: '   ' }), {
    ok: false,
    error: 'section_name_required',
  });
});

test('top-level blocks default to 置顶, sections, then 项目', async () => {
  reset();
  const first = await applySidebarCommand({ type: 'create-section', name: 'Todo' });
  assert.equal(first.ok, true);
  const todo = first.preferences.sidebarSections?.[0];
  assert.ok(todo);
  const second = await applySidebarCommand({ type: 'create-section', name: 'Review' });
  assert.equal(second.ok, true);
  const review = second.preferences.sidebarSections?.[1];
  assert.ok(review);
  assert.deepEqual(getPreferences().sidebarBlockOrder, [
    SIDEBAR_BLOCK_PINNED,
    todo.id,
    review.id,
    SIDEBAR_BLOCK_PROJECTS,
  ]);
});

test('a new section lands after the last section even when it ends the block order', async () => {
  reset({
    sidebarSections: [
      { id: 'one', name: 'One', sessionIds: [] },
      { id: 'two', name: 'Two', sessionIds: [] },
    ],
    sidebarBlockOrder: [SIDEBAR_BLOCK_PINNED, SIDEBAR_BLOCK_PROJECTS, 'one', 'two'],
  });
  const result = await applySidebarCommand({ type: 'create-section', name: 'Three' });
  assert.equal(result.ok, true);
  const three = result.preferences.sidebarSections?.find((section) => section.name === 'Three');
  assert.ok(three);
  assert.deepEqual(getPreferences().sidebarBlockOrder, [
    SIDEBAR_BLOCK_PINNED,
    SIDEBAR_BLOCK_PROJECTS,
    'one',
    'two',
    three.id,
  ]);
});

test('reordering top-level blocks keeps the section array in the same order', async () => {
  reset({
    sidebarSections: [
      { id: 'one', name: 'One', sessionIds: [] },
      { id: 'two', name: 'Two', sessionIds: [] },
    ],
  });
  const result = await applySidebarCommand({
    type: 'reorder-blocks',
    order: ['two', SIDEBAR_BLOCK_PROJECTS, 'one', SIDEBAR_BLOCK_PINNED],
  });
  assert.equal(result.ok, true);
  assert.deepEqual(getPreferences().sidebarBlockOrder, ['two', SIDEBAR_BLOCK_PROJECTS, 'one', SIDEBAR_BLOCK_PINNED]);
  // Every consumer that only knows the section array must still agree.
  assert.deepEqual(
    getPreferences().sidebarSections?.map((section) => section.id),
    ['two', 'one'],
  );
});

test('a block reorder tolerates sections created or removed on another device', async () => {
  reset({
    sidebarSections: [
      { id: 'one', name: 'One', sessionIds: [] },
      { id: 'new', name: 'New', sessionIds: [] },
      { id: 'two', name: 'Two', sessionIds: [] },
    ],
    sidebarBlockOrder: [SIDEBAR_BLOCK_PINNED, 'one', 'new', 'two', SIDEBAR_BLOCK_PROJECTS],
  });
  // This client never saw `new` and still mentions a section that was deleted.
  const result = await applySidebarCommand({
    type: 'reorder-blocks',
    order: [SIDEBAR_BLOCK_PROJECTS, 'gone', 'two', 'one', SIDEBAR_BLOCK_PINNED],
  });
  assert.equal(result.ok, true);
  // `new` keeps its slot; `gone` is dropped instead of resurrected.
  assert.deepEqual(getPreferences().sidebarBlockOrder, [
    SIDEBAR_BLOCK_PROJECTS,
    'two',
    'new',
    'one',
    SIDEBAR_BLOCK_PINNED,
  ]);
});

test('removing a section drops its block without moving the others', async () => {
  reset({
    sidebarSections: [
      { id: 'one', name: 'One', sessionIds: [] },
      { id: 'two', name: 'Two', sessionIds: [] },
    ],
    sidebarBlockOrder: [SIDEBAR_BLOCK_PINNED, 'one', SIDEBAR_BLOCK_PROJECTS, 'two'],
  });
  const result = await applySidebarCommand({ type: 'delete-section', sectionId: 'one' });
  assert.equal(result.ok, true);
  assert.deepEqual(getPreferences().sidebarBlockOrder, [SIDEBAR_BLOCK_PINNED, SIDEBAR_BLOCK_PROJECTS, 'two']);
});

test('the legacy section reorder maps into block slots and keeps reserved blocks', async () => {
  reset({
    sidebarSections: [
      { id: 'one', name: 'One', sessionIds: [] },
      { id: 'two', name: 'Two', sessionIds: [] },
    ],
    sidebarBlockOrder: ['one', SIDEBAR_BLOCK_PINNED, SIDEBAR_BLOCK_PROJECTS, 'two'],
  });
  const result = await applySidebarCommand({ type: 'reorder-sections', order: ['two', 'one'] });
  assert.equal(result.ok, true);
  assert.deepEqual(getPreferences().sidebarBlockOrder, ['two', SIDEBAR_BLOCK_PINNED, SIDEBAR_BLOCK_PROJECTS, 'one']);
  assert.deepEqual(
    getPreferences().sidebarSections?.map((section) => section.id),
    ['two', 'one'],
  );
});

test('an unchanged block order does not bump the snapshot revision', async () => {
  reset({ sidebarBlockOrder: ['@pinned', '@projects'] });
  const before = getPreferences().preferencesRevision;
  const result = await applySidebarCommand({
    type: 'reorder-blocks',
    order: ['@pinned', '@projects'],
  });
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.changed, false);
  assert.equal(getPreferences().preferencesRevision, before);
});

test('create-section accepts a valid client id and falls back to a server id otherwise', async () => {
  reset({
    sidebarSections: [{ id: 'taken', name: 'Taken', sessionIds: [] }],
    sidebarBlockOrder: ['taken', SIDEBAR_BLOCK_PINNED, SIDEBAR_BLOCK_PROJECTS],
  });
  const accepted = await applySidebarCommand({
    type: 'create-section',
    name: 'Client',
    id: 'client_1-A',
  });
  assert.equal(accepted.ok, true);
  if (accepted.ok) {
    assert.equal(
      accepted.preferences.sidebarSections?.some((s) => s.id === 'client_1-A'),
      true,
    );
  }
  const badIds = ['taken', '@pinned', '@projects', 'has space', 'x'.repeat(65), '', '../x'];
  for (const [index, bad] of badIds.entries()) {
    const name = `Fallback ${index}`;
    const result = await applySidebarCommand({ type: 'create-section', name, id: bad });
    assert.equal(result.ok, true, `fallback for ${JSON.stringify(bad)}`);
    if (result.ok) {
      const created = result.preferences.sidebarSections?.find((s) => s.name === name);
      assert.ok(created, 'section exists');
      assert.notEqual(created.id, bad);
      assert.match(created.id, /^[A-Za-z0-9_-]+$/);
    }
  }
});

test('removing an absent pinned rank skips the locked config write; a present one is removed', async () => {
  reset({ pinnedOrder: ['pin-1', 'pin-2'] });
  const before = fs.readFileSync(CONFIG_FILE, 'utf8');
  assert.equal(await removePinnedOrderEntry('not-ranked'), false);
  assert.equal(fs.readFileSync(CONFIG_FILE, 'utf8'), before, 'fast path leaves config untouched');
  assert.equal(await removePinnedOrderEntry('pin-1'), true);
  assert.deepEqual(getPreferences().pinnedOrder, ['pin-2']);
  assert.equal(await removePinnedOrderEntry('pin-1'), false);
  assert.deepEqual(getPreferences().pinnedOrder, ['pin-2']);
});

test('navigation preferences default to remote hidden and save as one set', async () => {
  reset();
  const initial = getPreferences();
  assert.deepEqual(initial.sidebarNavOrder, []);
  assert.deepEqual(initial.sidebarNavHidden, ['remote']);

  const saved = await applySidebarCommand({
    type: 'set-nav',
    order: ['remote', 'costs', 'extensions'],
    hidden: [],
  });
  assert.equal(saved.ok, true);
  if (saved.ok) {
    assert.deepEqual(saved.preferences.sidebarNavOrder, ['remote', 'costs', 'extensions']);
    assert.deepEqual(saved.preferences.sidebarNavHidden, []);
  }

  // Repeating the same set keeps the revision.
  const revision = getPreferences().preferencesRevision;
  const same = await applySidebarCommand({
    type: 'set-nav',
    order: ['remote', 'costs', 'extensions'],
    hidden: [],
  });
  assert.deepEqual(same, { ok: true, preferences: getPreferences(), changed: false });
  assert.equal(getPreferences().preferencesRevision, revision);

  // Saving the defaults restores the default order and hidden set.
  const resetResult = await applySidebarCommand({
    type: 'set-nav',
    order: ['extensions', 'costs', 'remote'],
    hidden: ['remote'],
  });
  assert.equal(resetResult.ok, true);
  if (resetResult.ok) {
    assert.deepEqual(resetResult.preferences.sidebarNavOrder, ['extensions', 'costs', 'remote']);
    assert.deepEqual(resetResult.preferences.sidebarNavHidden, ['remote']);
  }
});

test('navigation commands reject malformed input and sanitize ids', async () => {
  reset();
  assert.deepEqual(await applySidebarCommand({ type: 'set-nav', order: null as unknown as string[], hidden: [] }), {
    ok: false,
    error: 'request_malformed',
  });
  assert.deepEqual(await applySidebarCommand({ type: 'set-nav', order: [], hidden: null as unknown as string[] }), {
    ok: false,
    error: 'request_malformed',
  });
  const result = await applySidebarCommand({
    type: 'set-nav',
    order: [' costs ', 'extensions', 'x'.repeat(65), 'costs'],
    hidden: [' extensions ', 'x'.repeat(65), 'remote'],
  });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.deepEqual(result.preferences.sidebarNavOrder, ['costs', 'extensions', 'remote']);
    assert.deepEqual(result.preferences.sidebarNavHidden, ['extensions', 'remote']);
  }
});
