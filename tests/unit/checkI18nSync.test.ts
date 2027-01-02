import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

/**
 * `--sync` makes the local i18n check fail on source/catalog drift before CI.
 * It extracts into a temporary copy so the real catalogs are never rewritten.
 */

const repoRoot = process.cwd();
const checkScript = path.join(repoRoot, 'web', 'scripts', 'check-i18n.mjs');
const lingui = path.join(repoRoot, 'web', 'node_modules', '.bin', 'lingui');

function makeFixture(): string {
  const dir = fs.mkdtempSync(path.join(repoRoot, 'web', '.i18n-check-test-'));
  fs.mkdirSync(path.join(dir, 'src', 'locales'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'lingui.config.ts'),
    [
      "import { defineConfig } from '@lingui/cli';",
      "import { formatter } from '@lingui/format-po';",
      '',
      'export default defineConfig({',
      "  sourceLocale: 'zh-CN',",
      "  locales: ['zh-CN', 'en', 'zh-TW'],",
      '  catalogs: [',
      '    {',
      "      path: '<rootDir>/src/locales/{locale}',",
      "      include: ['<rootDir>/src'],",
      "      exclude: ['<rootDir>/src/locales'],",
      '    },',
      '  ],',
      '  format: formatter({ lineNumbers: false, origins: true }),',
      '});',
      '',
    ].join('\n'),
  );
  fs.writeFileSync(path.join(dir, 'src', 'app.ts'), 'export const ready = true;\n');
  const init = spawnSync(lingui, ['extract'], { cwd: dir, encoding: 'utf8' });
  assert.equal(init.status, 0, init.stdout + init.stderr);
  return dir;
}

function runCheck(dir: string, args: string[] = []) {
  return spawnSync(process.execPath, [checkScript, '--root', dir, '--name', 'fixture', ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
}

test('the checked-in web catalogs are in sync with source', () => {
  const result = spawnSync(process.execPath, [checkScript, '--sync'], { cwd: repoRoot, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /i18n check passed \(web\)/);
});

test('--sync fails when source messages changed without extract, without touching the catalogs', () => {
  const dir = makeFixture();
  try {
    const before = fs.readFileSync(path.join(dir, 'src', 'locales', 'zh-CN.po'), 'utf8');
    const baseline = runCheck(dir, ['--sync']);
    assert.equal(baseline.status, 0, baseline.stdout + baseline.stderr);

    fs.writeFileSync(
      path.join(dir, 'src', 'app.ts'),
      ["import { t } from '@lingui/core/macro';", 'export const title = t`你好`;', ''].join('\n'),
    );
    const stale = runCheck(dir, ['--sync']);
    assert.equal(stale.status, 1, stale.stdout + stale.stderr);
    assert.match(stale.stderr, /catalog 与源码不同步/);
    assert.equal(fs.readFileSync(path.join(dir, 'src', 'locales', 'zh-CN.po'), 'utf8'), before);

    const extract = spawnSync(lingui, ['extract', '--clean'], { cwd: dir, encoding: 'utf8' });
    assert.equal(extract.status, 0, extract.stdout + extract.stderr);
    const afterExtract = runCheck(dir, ['--sync']);
    assert.doesNotMatch(afterExtract.stderr, /catalog 与源码不同步/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
