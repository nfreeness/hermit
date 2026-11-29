import assert from 'node:assert/strict';
import test from 'node:test';
import { needsOpenConfirmation, openCommandFor, revealCommandFor, shouldRevealInsteadOfOpen } from './shell.js';

const file = (mode = 0o644) => ({ isDirectory: () => false, mode });
const dir = (mode = 0o755) => ({ isDirectory: () => true, mode });

test('documents open with their default application', () => {
  assert.equal(shouldRevealInsteadOfOpen('/p/README.md', file()), false);
  assert.equal(shouldRevealInsteadOfOpen('/p/src/app.ts', file()), false);
  assert.equal(shouldRevealInsteadOfOpen('/p/photo.png', file()), false);
});

test('scripts, installers and application bundles are only revealed', () => {
  for (const name of [
    'setup.command',
    'install.pkg',
    'image.dmg',
    'run.bat',
    'tool.exe',
    'setup.msi',
    'launch.ps1',
    'app.desktop',
    'gradle-wrapper.jar',
  ]) {
    assert.equal(shouldRevealInsteadOfOpen(`/p/${name}`, file()), true, name);
  }
  // A bundle is a directory, but opening it would launch the application.
  assert.equal(shouldRevealInsteadOfOpen('/p/Tool.app', dir()), true);
});

test('an execute bit on a regular file is enough to reveal it', () => {
  assert.equal(shouldRevealInsteadOfOpen('/p/hooks/pre-commit', file(0o755)), true);
});

test('an extension that only executes on one platform is revealed there', () => {
  // Windows Script Host runs .js; elsewhere it stays a source document.
  assert.equal(shouldRevealInsteadOfOpen('/p/a.js', file(), 'win32'), true);
  assert.equal(shouldRevealInsteadOfOpen('/p/a.js', file(), 'darwin'), false);
  assert.equal(shouldRevealInsteadOfOpen('/p/a.js', file(), 'linux'), false);
  // Python Launcher runs .py on macOS and Windows; a Linux desktop association
  // does not.
  assert.equal(shouldRevealInsteadOfOpen('/p/a.py', file(), 'darwin'), true);
  assert.equal(shouldRevealInsteadOfOpen('/p/a.py', file(), 'win32'), true);
  assert.equal(shouldRevealInsteadOfOpen('/p/a.py', file(), 'linux'), false);
  assert.equal(shouldRevealInsteadOfOpen('/p/a.pyw', file(), 'darwin'), true);
  assert.equal(shouldRevealInsteadOfOpen('/p/a.pyw', file(), 'win32'), true);
  // A ClickOnce launcher only exists on Windows.
  assert.equal(shouldRevealInsteadOfOpen('/p/a.application', file(), 'win32'), true);
  assert.equal(shouldRevealInsteadOfOpen('/p/a.application', file(), 'darwin'), false);
});

test('a plain directory still opens in the file manager', () => {
  assert.equal(shouldRevealInsteadOfOpen('/p/docs', dir()), false);
});

test('web documents need a confirmed open', () => {
  for (const name of [
    'index.html',
    'page.HTM',
    'site.xhtml',
    'site.xht',
    'icon.svg',
    'icon.svgz',
    'page.shtml',
    'archive.mhtml',
    'archive.mht',
  ]) {
    assert.equal(needsOpenConfirmation(`/p/${name}`), true, name);
  }
  for (const name of ['README.md', 'app.tsx', 'photo.png', 'data.json']) {
    assert.equal(needsOpenConfirmation(`/p/${name}`), false, name);
  }
});

test('open uses the platform opener', () => {
  assert.deepEqual(openCommandFor('darwin', '/p/docs'), { command: 'open', args: ['/p/docs'] });
  assert.deepEqual(openCommandFor('win32', 'C:\\work'), { command: 'explorer.exe', args: ['C:\\work'] });
  assert.deepEqual(openCommandFor('linux', '/p/docs'), { command: 'xdg-open', args: ['/p/docs'] });
});

test('reveal selects the file where the platform can, and opens its parent otherwise', () => {
  assert.deepEqual(revealCommandFor('darwin', '/p/s.jsonl'), { command: 'open', args: ['-R', '/p/s.jsonl'] });
  assert.deepEqual(revealCommandFor('win32', 'C:\\p\\s.jsonl'), {
    command: 'explorer.exe',
    args: ['/select,"C:\\p\\s.jsonl"'],
    windowsVerbatimArguments: true,
  });
  // xdg-open has no select verb: Linux opens the containing directory.
  assert.deepEqual(revealCommandFor('linux', '/p/s.jsonl'), { command: 'xdg-open', args: ['/p'] });
});

test('Windows reveal keeps the switch outside the quotes for paths with spaces', () => {
  // Node's normal argument quoting would produce "/select,C:\...", which
  // Explorer does not recognise; the whole raw argument must be verbatim.
  assert.deepEqual(revealCommandFor('win32', 'C:\\Users\\Me\\My Files\\s.jsonl'), {
    command: 'explorer.exe',
    args: ['/select,"C:\\Users\\Me\\My Files\\s.jsonl"'],
    windowsVerbatimArguments: true,
  });
});
