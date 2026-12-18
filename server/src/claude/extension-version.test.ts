import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { claudeExtensionVersion } from './extension-version.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-ext-version-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

test('a changed settings, plugin manifest or project file changes the version', () => {
  const configDir = path.join(root, 'config');
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  const userSettings = path.join(configDir, 'settings.json');
  const installedPlugins = path.join(configDir, 'plugins', 'installed_plugins.json');
  const claudeJson = path.join(home, '.claude.json');
  const projectSettings = path.join(project, '.claude', 'settings.local.json');
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  const input = { configDir, home, projects: [project] };

  const base = claudeExtensionVersion(input);
  assert.equal(claudeExtensionVersion(input), base, 'unchanged files keep the same version');

  write(userSettings, '{}');
  const afterUser = claudeExtensionVersion(input);
  assert.notEqual(afterUser, base);

  write(userSettings, '{"disableAllHooks":true}');
  const afterEdit = claudeExtensionVersion(input);
  assert.notEqual(afterEdit, afterUser, 'editing an existing settings file changes the version');

  write(installedPlugins, '{"version":2,"plugins":{}}');
  const afterPlugins = claudeExtensionVersion(input);
  assert.notEqual(afterPlugins, afterEdit);

  write(claudeJson, '{"mcpServers":{}}');
  const afterClaudeJson = claudeExtensionVersion(input);
  assert.notEqual(afterClaudeJson, afterPlugins);

  write(projectSettings, '{}');
  const afterProject = claudeExtensionVersion(input);
  assert.notEqual(afterProject, afterClaudeJson);

  const withAnotherProject = claudeExtensionVersion({ ...input, projects: [project, path.join(root, 'other')] });
  assert.notEqual(withAnotherProject, afterProject, 'the project set is part of the version');
});
