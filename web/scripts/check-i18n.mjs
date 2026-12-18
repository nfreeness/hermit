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
 *   node scripts/check-i18n.mjs [--catalog-dir <dir>] [--name <label>]
 *
 * `--catalog-dir` defaults to `src/locales` next to this script's package; the
 * export package passes its own `locales` directory.
 */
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
