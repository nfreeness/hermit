import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * Build-time export assets and package-owned catalogs. The rendered three-locale
 * output is covered by the server export tests (without vite/global Lingui);
 * this file covers the generators and the missing/stale failure paths.
 */
const repoRoot = process.cwd();
const exportPackage = path.join(repoRoot, 'packages/export');
const nodeBin = path.dirname(process.execPath);
const env = { ...process.env, PATH: `${nodeBin}:${process.env.PATH ?? ''}` };

function runNode(script: string, args: string[], cwd: string): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [script, ...args], { cwd, env, encoding: 'utf8', stdio: 'pipe' });
    return { status: 0, stdout, stderr: '' };
  } catch (error) {
    const failed = error as { status?: number; stdout?: string; stderr?: string };
    return { status: failed.status ?? 1, stdout: String(failed.stdout ?? ''), stderr: String(failed.stderr ?? '') };
  }
}

test('generated export assets and package catalogs are current', () => {
  const assets = runNode(path.join(exportPackage, 'scripts/build-assets.mjs'), ['--check'], repoRoot);
  assert.equal(assets.status, 0, assets.stderr);
  assert.match(assets.stdout, /已校验 copy\/locales\/styles/);

  const i18n = runNode(
    path.join(repoRoot, 'web/scripts/check-i18n.mjs'),
    ['--catalog-dir', './locales', '--name', '@hermit/export'],
    exportPackage,
  );
  assert.equal(i18n.status, 0, i18n.stderr);
});

test('build-assets --check fails when generated modules are missing or stale', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-export-assets-'));
  const tmpRepo = path.join(tmp, 'repo');
  const tmpPackage = path.join(tmpRepo, 'packages/export');
  try {
    fs.mkdirSync(path.dirname(tmpPackage), { recursive: true });
    fs.cpSync(exportPackage, tmpPackage, {
      recursive: true,
      filter: (source) => path.basename(source) !== 'node_modules',
    });
    fs.symlinkSync(path.join(exportPackage, 'node_modules'), path.join(tmpPackage, 'node_modules'), 'dir');
    fs.symlinkSync(path.join(repoRoot, 'web'), path.join(tmpRepo, 'web'), 'dir');
    const script = path.join(tmpPackage, 'scripts/build-assets.mjs');

    const ok = runNode(script, ['--check', '--root', tmpPackage], tmpRepo);
    assert.equal(ok.status, 0, ok.stderr);

    const styles = path.join(tmpPackage, 'src/generated/styles.ts');
    const originalStyles = fs.readFileSync(styles, 'utf8');
    fs.rmSync(styles);
    const missing = runNode(script, ['--check', '--root', tmpPackage], tmpRepo);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /生成物过期或缺失/);

    fs.writeFileSync(styles, `${originalStyles}\n// stale\n`);
    const stale = runNode(script, ['--check', '--root', tmpPackage], tmpRepo);
    assert.equal(stale.status, 1);
    assert.match(stale.stderr, /styles\.ts/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('export catalog check fails on an empty or missing translation', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-export-i18n-'));
  try {
    fs.cpSync(path.join(exportPackage, 'locales'), tmp, { recursive: true });
    const enPath = path.join(tmp, 'en.po');
    const original = fs.readFileSync(enPath, 'utf8');
    const emptied = original.replace(/msgstr "[^"]+"/, 'msgstr ""');
    assert.notEqual(emptied, original);
    fs.writeFileSync(enPath, emptied);
    const empty = runNode(
      path.join(repoRoot, 'web/scripts/check-i18n.mjs'),
      ['--catalog-dir', tmp, '--name', '@hermit/export'],
      repoRoot,
    );
    assert.equal(empty.status, 1);
    assert.match(empty.stderr, /empty translation/);

    fs.rmSync(enPath);
    const missing = runNode(
      path.join(repoRoot, 'web/scripts/check-i18n.mjs'),
      ['--catalog-dir', tmp, '--name', '@hermit/export'],
      repoRoot,
    );
    assert.notEqual(missing.status, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function copyExportRepo(): { tmp: string; tmpPackage: string; script: string } {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-export-gate-'));
  const tmpRepo = path.join(tmp, 'repo');
  const tmpPackage = path.join(tmpRepo, 'packages/export');
  fs.mkdirSync(path.dirname(tmpPackage), { recursive: true });
  fs.cpSync(exportPackage, tmpPackage, {
    recursive: true,
    filter: (source) => path.basename(source) !== 'node_modules',
  });
  fs.symlinkSync(path.join(exportPackage, 'node_modules'), path.join(tmpPackage, 'node_modules'), 'dir');
  fs.symlinkSync(path.join(repoRoot, 'web'), path.join(tmpRepo, 'web'), 'dir');
  return { tmp, tmpPackage, script: path.join(tmpPackage, 'scripts/build-assets.mjs') };
}

test('build-assets --check fails when copy.ts adds an unextracted message or catalogs drift', () => {
  const { tmp, tmpPackage, script } = copyExportRepo();
  try {
    const copyPath = path.join(tmpPackage, 'src/copy.ts');
    const originalCopy = fs.readFileSync(copyPath, 'utf8');
    fs.writeFileSync(
      copyPath,
      originalCopy.replace('export const copy = {', 'export const copy = {\n  newCopy: msg`新增未提取文案`,'),
    );
    const unextracted = runNode(script, ['--check', '--root', tmpPackage], path.dirname(tmp));
    assert.equal(unextracted.status, 1);
    assert.match(unextracted.stderr, /缺少文案/);
    assert.match(unextracted.stderr, /新增未提取文案/);
    fs.writeFileSync(copyPath, originalCopy);

    const enPath = path.join(tmpPackage, 'locales/en.po');
    const originalEn = fs.readFileSync(enPath, 'utf8');
    fs.writeFileSync(enPath, originalEn.replace(/msgstr "[^"]+"/, 'msgstr ""'));
    const empty = runNode(script, ['--check', '--root', tmpPackage], path.dirname(tmp));
    assert.equal(empty.status, 1);
    assert.match(empty.stderr, /译文为空/);

    fs.writeFileSync(enPath, `${originalEn}\nmsgid "copy.ts 里不存在的文案"\nmsgstr "extra"\n`);
    const extra = runNode(script, ['--check', '--root', tmpPackage], path.dirname(tmp));
    assert.equal(extra.status, 1);
    assert.match(extra.stderr, /多余文案/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function runNodeAsync(
  script: string,
  args: string[],
  cwd: string,
): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], { cwd, env });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    child.on('error', () => resolve({ status: 1, stdout, stderr }));
    child.on('close', (code) => resolve({ status: code ?? 1, stdout, stderr }));
  });
}

test('build-assets does not write locales.ts when catalog validation fails', () => {
  const { tmp, tmpPackage, script } = copyExportRepo();
  try {
    const generated = path.join(tmpPackage, 'src/generated/locales.ts');
    const before = fs.readFileSync(generated, 'utf8');
    const enPath = path.join(tmpPackage, 'locales/en.po');
    const originalEn = fs.readFileSync(enPath, 'utf8');
    fs.writeFileSync(enPath, originalEn.replace(/msgstr "[^"]+"/, 'msgstr ""'));
    const failed = runNode(script, ['--root', tmpPackage], path.dirname(tmp));
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /译文为空/);
    assert.equal(fs.readFileSync(generated, 'utf8'), before);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('build-assets --check is read-only and safe to run concurrently', async () => {
  const { tmp, tmpPackage, script } = copyExportRepo();
  const localesDir = path.join(tmpPackage, 'locales');
  const originalMode = fs.statSync(localesDir).mode & 0o777;
  try {
    const before = fs.readdirSync(localesDir).sort();
    // A read-only catalog directory catches temp `.mjs` writes; parallel runs
    // catch shared intermediate files being deleted under a sibling process.
    fs.chmodSync(localesDir, 0o555);
    const runs = await Promise.all(
      Array.from({ length: 4 }, () => runNodeAsync(script, ['--check', '--root', tmpPackage], path.dirname(tmp))),
    );
    for (const run of runs) {
      assert.equal(run.status, 0, run.stderr);
      assert.match(run.stdout, /已校验 copy\/locales\/styles/);
    }
    assert.deepEqual(fs.readdirSync(localesDir).sort(), before);
    assert.deepEqual(
      fs.readdirSync(localesDir).filter((name) => name.endsWith('.mjs')),
      [],
    );
  } finally {
    fs.chmodSync(localesDir, originalMode);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('export translator falls back to the zh-CN source instead of a message hash', async () => {
  const { createTranslator } = await import('../../packages/export/src/i18n.ts');
  const { copy } = await import('../../packages/export/src/generated/copy.ts');
  const { LOCALE_MESSAGES } = await import('../../packages/export/src/generated/locales.ts');
  const descriptor = copy.footer as { id: string; message?: string };
  const catalog = LOCALE_MESSAGES.en as Record<string, unknown>;
  const saved = catalog[descriptor.id];
  assert.ok(saved !== undefined);
  delete catalog[descriptor.id];
  try {
    const translated = createTranslator('en').t('footer');
    assert.equal(translated, descriptor.message);
    assert.notEqual(translated, descriptor.id);
  } finally {
    catalog[descriptor.id] = saved;
  }
  assert.equal(createTranslator('en').t('missing-key' as never), 'missing-key');
});

test('markdown export keeps bold labels for tool blocks, notes and recap', async () => {
  const { buildSessionMarkdown } = await import('../../packages/export/src/markdown-export.ts');
  const detail = {
    summary: {
      id: 's-format',
      projectId: 'p',
      projectPath: '/repo',
      backend: 'claude-code',
      title: 'Format',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:01:00.000Z',
      messageCount: 4,
      model: 'claude',
      permissionMode: null,
      costUsd: null,
      size: 10,
    },
    items: [
      {
        kind: 'assistant',
        id: 'a1',
        timestamp: '2026-01-01T00:00:01.000Z',
        blocks: [{ kind: 'tool', id: 't1', name: 'Read', input: { file_path: '/a' }, result: 'ok' }],
      },
      {
        kind: 'question',
        id: 'q1',
        timestamp: '2026-01-01T00:00:02.000Z',
        questions: [{ question: 'Pick?', options: [], multiSelect: false }],
        answers: {},
        annotations: { 'Pick?': { notes: 'note text' } },
      },
      { kind: 'recap', id: 'r1', timestamp: '2026-01-01T00:00:03.000Z', text: 'summary text' },
    ],
    turns: [],
  };
  const markdown = buildSessionMarkdown(detail as never, {
    locale: 'en',
    origin: 'http://127.0.0.1:8787',
    themeFamily: 'graphite',
    theme: 'light',
    uiFontSize: 14,
    codeFontSize: 12,
    exportedAt: '2026-01-02T00:00:00.000Z',
  });
  assert.match(markdown, /\*\*Input\*\*\n\n```json/);
  assert.match(markdown, /\*\*Output\*\*\n\n```\nok\n```/);
  assert.match(markdown, /\*\*Notes:\*\* note text/);
  assert.match(markdown, /\*\*Conversation recap\*\*\n\nsummary text/);
});
