/**
 * Release notes shown after the app restarts into a new version.
 *
 * The changelog ships inside the app, so the notes are available offline and
 * match the binary that was actually installed. The last seen version lives
 * under `HERMIT_HOME`, beside the rest of the application state.
 *
 * Parsing and selection are pure so they can be tested without Electron; the
 * read/write helpers stay thin and never throw into startup.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { compareVersions } from './updatePolicy.js';

export interface ChangelogEntry {
  version: string;
  date?: string;
  /** Markdown below the version heading, without the heading itself. */
  body: string;
}

export interface WhatsNew {
  currentVersion: string;
  entries: ChangelogEntry[];
}

/** `## [0.1.0] - 2026-11-18`, with the date optional. */
const VERSION_HEADING = /^##\s+\[([^\]]+)\](?:\s*-\s*(.+?))?\s*$/;

/**
 * Split a Keep a Changelog document into version entries, newest first.
 * `[Unreleased]` and headings without any body are dropped: neither has
 * anything to show after an upgrade.
 */
export function parseChangelog(markdown: string): ChangelogEntry[] {
  const entries: ChangelogEntry[] = [];
  let current: { version: string; date?: string; lines: string[] } | null = null;

  const flush = (): void => {
    if (!current) return;
    const body = current.lines.join('\n').trim();
    if (body) {
      entries.push({
        version: current.version,
        ...(current.date ? { date: current.date } : {}),
        body,
      });
    }
    current = null;
  };

  for (const line of markdown.replace(/\r\n/g, '\n').split('\n')) {
    const heading = VERSION_HEADING.exec(line);
    if (heading) {
      flush();
      const version = heading[1].trim();
      // `[Unreleased]` is not a version the app can be running.
      if (version.toLowerCase() === 'unreleased') continue;
      current = { version, date: heading[2]?.trim(), lines: [] };
      continue;
    }
    if (current) current.lines.push(line);
  }
  flush();

  return entries;
}

/**
 * Entries strictly after `lastSeen` and up to and including `current`.
 * A missing or malformed version on either side drops the entry: an
 * unparseable changelog must never invent an update range.
 */
export function selectWhatsNew(entries: ChangelogEntry[], lastSeen: string, current: string): ChangelogEntry[] {
  return entries
    .filter((entry) => {
      const afterSeen = compareVersions(entry.version, lastSeen);
      const atOrBeforeCurrent = compareVersions(entry.version, current);
      return afterSeen !== null && afterSeen > 0 && atOrBeforeCurrent !== null && atOrBeforeCurrent <= 0;
    })
    .sort((left, right) => {
      // Keep a deterministic newest-first order even if the file is unsorted.
      const result = compareVersions(right.version, left.version);
      return result ?? 0;
    });
}

export interface UpdateState {
  lastSeenVersion?: string;
}

/** Returns null for a missing, unreadable or malformed state file. */
export function readSeenVersion(file: string): string | null {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as UpdateState;
    const version = parsed?.lastSeenVersion;
    return typeof version === 'string' && version.trim() ? version.trim() : null;
  } catch {
    return null;
  }
}

/** Atomic replace so a crash mid-write cannot truncate the marker. */
export function writeSeenVersion(file: string, version: string): void {
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.tmp`;
    writeFileSync(temporary, `${JSON.stringify({ lastSeenVersion: version }, null, 2)}\n`);
    renameSync(temporary, file);
  } catch {
    /* state persistence must never stop the app from opening a window */
  }
}

export function readChangelog(file: string): string | null {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Packaged builds carry the changelog as a resource; the dev shell reads the
 * repository copy next to the desktop package.
 */
export function changelogFile(options: { packaged: boolean; appPath: string; resourcesPath: string }): string {
  return options.packaged
    ? path.join(options.resourcesPath, 'CHANGELOG.md')
    : path.join(options.appPath, '..', 'CHANGELOG.md');
}
