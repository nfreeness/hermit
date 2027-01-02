#!/usr/bin/env node
/**
 * Catalog guard shared by the web UI and the export package.
 *
 * Lingui falls back to the Chinese source when a translation is missing, so a
 * half-translated catalog looks fine in development and only shows up as
 * mixed-language UI. This check fails the build instead: every source message
 * needs a translation in each shipped locale, the English catalog must not
 * carry CJK text, and obsolete entries must be cleaned up after a copy change.
 *
 * Usage:
 *   node scripts/check-i18n.mjs [--catalog-dir <dir>] [--name <label>] [--sync]
 *
 * `--catalog-dir` defaults to `src/locales` next to this script's package; the
 * export package passes its own `locales` directory. `--sync` additionally runs
 * `lingui extract --clean` into a temporary directory (the working tree is not
 * touched) and fails when the checked-in catalogs are out of date with source.
 * The export package is kept in sync by `build-assets --check` instead.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatter } from '@lingui/format-po';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
function argValue(flag) {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}
const packageRoot = argValue('--root') ? path.resolve(argValue('--root')) : path.resolve(scriptDir, '..');
const catalogDir = argValue('--catalog-dir')
  ? path.resolve(process.cwd(), argValue('--catalog-dir'))
  : path.join(packageRoot, 'src/locales');
const name = argValue('--name') ?? 'web';
const sync = args.includes('--sync');
const SOURCE_LOCALE = 'zh-CN';
const LOCALES = ['zh-CN', 'en', 'zh-TW'];
/** Han characters, including the extension blocks a translation can borrow. */
const CJK = /[㐀-鿿豈-﫿]/u;

function readCatalog(locale) {
  const file = path.join(catalogDir, `${locale}.po`);
  const text = fs.readFileSync(file, 'utf8');
  const catalog = formatter({ lineNumbers: false, origins: true }).parse(text, `${locale}.po`);
  return Object.values(catalog).filter((entry) => entry.message);
}

/** The same msgid can carry different contexts; they are separate messages. */
function identity(entry) {
  return `${entry.context ?? ''}\u0004${entry.message}`;
}

function describe(entry) {
  return entry.context ? `${JSON.stringify(entry.message)} (context: ${entry.context})` : JSON.stringify(entry.message);
}

const catalogs = Object.fromEntries(LOCALES.map((locale) => [locale, readCatalog(locale)]));
const errors = [];

for (const locale of LOCALES) {
  const obsolete = catalogs[locale].filter((entry) => entry.obsolete);
  if (obsolete.length > 0) {
    errors.push(`${locale}: ${obsolete.length} obsolete message(s); run \`lingui extract --clean\``);
  }
}

const source = catalogs[SOURCE_LOCALE].filter((entry) => !entry.obsolete);
const sourceIds = new Set(source.map(identity));

/**
 * Source ↔ catalog sync: extract into a temporary copy of the catalogs so the
 * working tree stays untouched, then compare byte-for-byte. A source message
 * added or removed without `lingui extract --clean` changes the output here.
 */
function checkCatalogSync() {
  const tempDir = fs.mkdtempSync(path.join(packageRoot, '.i18n-check-'));
  const tempCatalogs = path.join(tempDir, 'catalogs');
  try {
    fs.mkdirSync(tempCatalogs);
    for (const locale of LOCALES) {
      fs.copyFileSync(path.join(catalogDir, `${locale}.po`), path.join(tempCatalogs, `${locale}.po`));
    }
    const baseConfig = path.join(packageRoot, 'lingui.config.ts');
    const relative = path.relative(tempDir, baseConfig).split(path.sep).join('/');
    const specifier = relative.startsWith('.') ? relative : `./${relative}`;
    const tempConfig = path.join(tempDir, 'lingui.config.ts');
    fs.writeFileSync(
      tempConfig,
      [
        `import base from ${JSON.stringify(specifier)};`,
        'export default {',
        '  ...base,',
        `  rootDir: ${JSON.stringify(packageRoot)},`,
        '  catalogs: base.catalogs.map((catalog) => ({',
        '    ...catalog,',
        `    path: ${JSON.stringify(path.join(tempCatalogs, '{locale}').split(path.sep).join('/'))},`,
        '  })),',
        '};',
        '',
      ].join('\n'),
    );
    const lingui = path.join(scriptDir, '..', 'node_modules', '.bin', 'lingui');
    try {
      execFileSync(lingui, ['extract', '--config', tempConfig, '--clean'], {
        cwd: packageRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      const detail = [error.stdout, error.stderr].filter(Boolean).join('').trim() || error.message;
      errors.push(`catalog 同步检查无法运行 lingui extract：${detail}`);
      return;
    }
    const outOfSync = LOCALES.filter(
      (locale) =>
        !fs
          .readFileSync(path.join(catalogDir, `${locale}.po`))
          .equals(fs.readFileSync(path.join(tempCatalogs, `${locale}.po`))),
    );
    if (outOfSync.length > 0) {
      errors.push(
        `catalog 与源码不同步（${outOfSync.join(', ')}）：运行 \`pnpm -C web exec lingui extract --clean\` 后提交`,
      );
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

if (sync) checkCatalogSync();

for (const locale of LOCALES) {
  const active = catalogs[locale].filter((entry) => !entry.obsolete);
  const byId = new Map(active.map((entry) => [identity(entry), entry]));

  for (const entry of source) {
    const id = identity(entry);
    const translated = byId.get(id);
    if (!translated) {
      errors.push(`${locale}: missing ${describe(entry)}`);
      continue;
    }
    if (!translated.translation.trim()) {
      errors.push(`${locale}: empty translation for ${describe(entry)}`);
      continue;
    }
    if (locale === 'en' && CJK.test(translated.translation)) {
      errors.push(`${locale}: untranslated Chinese in ${describe(entry)}`);
    }
  }

  for (const entry of active) {
    if (!sourceIds.has(identity(entry))) {
      errors.push(`${locale}: message not present in ${SOURCE_LOCALE}: ${describe(entry)}`);
    }
  }
}

if (errors.length > 0) {
  console.error(`i18n check failed (${name}):\n`);
  for (const error of errors) console.error(`  - ${error}`);
  console.error('\nSee docs/COPY.md §12 for the copy-change workflow.');
  process.exit(1);
}

console.log(`i18n check passed (${name}): ${source.length} messages in ${LOCALES.join(', ')}`);
