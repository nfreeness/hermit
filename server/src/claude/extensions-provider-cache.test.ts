import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * `config.ts` resolves HOME, CLAUDE_CONFIG_DIR and state paths at import time,
 * so the sandbox is installed before the provider module graph loads.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-ext-provider-cache-'));
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.HERMIT_CONFIG_FILE = path.join(root, 'state', 'config.json');
process.env.CLAUDE_CONFIG_DIR = path.join(process.env.HOME, '.claude');
const projectDir = path.join(root, 'project');
fs.mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
fs.mkdirSync(path.join(process.env.HERMIT_STATE_DIR), { recursive: true });
fs.mkdirSync(path.join(projectDir, '.claude'), { recursive: true });
fs.writeFileSync(
  process.env.HERMIT_CONFIG_FILE,
  JSON.stringify({
    projects: [{ path: projectDir, name: 'Project', addedAt: '2026-01-01T00:00:00.000Z' }],
    projectVisibility: 'manual',
    hiddenProjects: [],
  }),
);

const { claudeExtensionProvider } = await import('./extensions-provider.js');
const { invalidateExtensionCache } = await import('../extensions/cache.js');
const { ensureLayoutReady } = await import('../read-model/model.js');

test.beforeEach(async () => {
  invalidateExtensionCache();
  await ensureLayoutReady();
});
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

test('an external settings edit misses the extension cache inside the TTL', async () => {
  const context = { cwd: projectDir, overview: true };
  const first = await claudeExtensionProvider.list(context);
  assert.equal(first.claude && 'disableAllHooks' in first.claude ? first.claude.disableAllHooks : null, false);

  // Same sources: the cached container is reused as-is.
  const cached = await claudeExtensionProvider.list(context);
  assert.equal(cached, first);

  // An edit made outside Hermit changes the source fingerprint, so the next
  // read scans again instead of serving the cached answer.
  writeJson(path.join(process.env.CLAUDE_CONFIG_DIR!, 'settings.json'), { disableAllHooks: true });
  const afterUserEdit = await claudeExtensionProvider.list(context);
  assert.notEqual(afterUserEdit, first);
  assert.equal(
    afterUserEdit.claude && 'disableAllHooks' in afterUserEdit.claude ? afterUserEdit.claude.disableAllHooks : null,
    true,
  );

  // A project-local settings edit invalidates the overview too; the project's
  // own group reflects it while the global group keeps the user setting.
  writeJson(path.join(projectDir, '.claude', 'settings.local.json'), { disableAllHooks: false });
  const afterProjectEdit = await claudeExtensionProvider.list(context);
  assert.notEqual(afterProjectEdit, afterUserEdit);
  const claude = afterProjectEdit.claude as {
    disableAllHooks?: boolean;
    projects?: Array<{ path: string; disableAllHooks?: boolean }>;
  } | null;
  assert.equal(claude?.disableAllHooks, true);
  assert.equal(claude?.projects?.find((project) => project.path === projectDir)?.disableAllHooks, false);
});
