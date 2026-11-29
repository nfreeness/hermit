/**
 * Differential checks over the local transcript corpus.
 *
 * Three modes:
 *
 * - default: each session is read twice — once as a prefix followed by an
 *   append (the cached incremental path), once as the same complete bytes with
 *   a fresh id (the full path). Items, turns, branches and summary fields must
 *   match.
 * - `--dump <file>`: write the current full views as a baseline.
 * - `--compare <file>`: parse the corpus again and compare against a dump.
 *   Sessions whose bytes changed since the dump are skipped, so an append-only
 *   live corpus does not produce false failures.
 *
 * This is deliberately local-only: the corpus lives in `~/.claude/projects`
 * and is never committed. A dump contains transcript text; keep it in `tmp/`.
 *
 * Usage:
 *   pnpm -C server view:corpus [--source <projects dir>] [--limit <n>] [--min-lines <n>]
 *   pnpm -C server view:corpus --dump tmp/view-baseline.json
 *   pnpm -C server view:corpus --compare tmp/view-baseline.json
 *
 * Relative paths resolve against the directory the command was typed in, not
 * the server package. `--limit 0` checks every session. The default source is
 * `$CLAUDE_CONFIG_DIR/projects` or `~/.claude/projects`.
 */

import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Branch, Item, SessionSummary, TurnInfo } from '@hermit/protocol';

interface ParsedView {
  items: Item[];
  turns: TurnInfo[];
  branches: Branch[];
  historyTruncated: boolean;
  summary: SessionSummary;
}

interface NormalizedView {
  items: Item[];
  turns: TurnInfo[];
  branches: Branch[];
  historyTruncated: boolean;
  summary: Record<string, unknown>;
}

interface SessionFile {
  file: string;
  relative: string;
  raw: string;
}

interface DumpSession {
  sha256: string;
  bytes: number;
  view: NormalizedView;
}

interface DumpFile {
  version: number;
  source: string;
  sessions: Record<string, DumpSession>;
}

function option(name: string, fallback: string): string {
  const index = process.argv.indexOf(`--${name}`);
  const value = index >= 0 ? process.argv[index + 1] : undefined;
  return value && !value.startsWith('--') ? value : fallback;
}

function expandHome(value: string): string {
  if (value === '~') return os.homedir();
  if (value.startsWith('~/')) return path.join(os.homedir(), value.slice(2));
  return value;
}

const configDir = process.env.CLAUDE_CONFIG_DIR
  ? expandHome(process.env.CLAUDE_CONFIG_DIR)
  : path.join(os.homedir(), '.claude');
// pnpm sets INIT_CWD to where the command was typed; `-C server` changes the
// process cwd, so relative paths in --source/--dump/--compare must resolve
// against the caller's directory instead.
const invocationDir = process.env.INIT_CWD || process.cwd();
const source = path.resolve(invocationDir, expandHome(option('source', path.join(configDir, 'projects'))));
const limit = Number(option('limit', '40'));
const minLines = Number(option('min-lines', '8'));
const dumpArg = option('dump', '');
const compareArg = option('compare', '');
const dumpPath = dumpArg ? path.resolve(invocationDir, expandHome(dumpArg)) : '';
const comparePath = compareArg ? path.resolve(invocationDir, expandHome(compareArg)) : '';
const MAX_BYTES = 16 * 1024 * 1024;

if (!Number.isFinite(limit) || limit < 0 || !Number.isFinite(minLines) || minLines < 2) {
  console.error('usage: view:corpus [--source <dir>] [--limit <n>] [--min-lines <n>]');
  process.exit(2);
}
if (dumpPath && comparePath) {
  console.error('--dump and --compare are mutually exclusive');
  process.exit(2);
}
if (!existsSync(source)) {
  console.error(`source not found: ${source}`);
  process.exit(1);
}

const work = mkdtempSync(path.join(os.tmpdir(), 'hermit-view-corpus-'));
// The parser reads these at import time and may write attachment copies while
// parsing. Point both at the temp directory so the real state is untouched.
process.env.HERMIT_STATE_DIR = path.join(work, 'state');
process.env.CLAUDE_CONFIG_DIR = path.join(work, 'claude');
mkdirSync(process.env.HERMIT_STATE_DIR, { recursive: true });
mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });

const parser = await import('../src/claude/parser.js');

function collect(dir: string): string[] {
  const files: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      // Subagent transcripts are a stream of their own and are not resolved
      // through the main-session view.
      if (entry.name === 'subagents') continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) files.push(full);
    }
  };
  walk(dir);
  return files.sort();
}

const SUMMARY_FIELDS = [
  'title',
  'createdAt',
  'messageCount',
  'model',
  'permissionMode',
  'costUsd',
  'goal',
  'context',
  'preview',
  'lastTurnId',
  'branchCount',
  'turnEnded',
] as const;

function normalizeView(parsed: ParsedView): NormalizedView {
  const summary = parsed.summary as unknown as Record<string, unknown>;
  return {
    items: parsed.items,
    turns: parsed.turns,
    branches: parsed.branches,
    historyTruncated: parsed.historyTruncated,
    summary: Object.fromEntries(SUMMARY_FIELDS.map((field) => [field, summary[field]])),
  };
}

function firstDifference(a: readonly unknown[], b: readonly unknown[]): number {
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    if (!isDeepStrictEqual(a[index], b[index])) return index;
  }
  return 0;
}

function label(value: unknown): string {
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `${String(record.kind ?? record.type ?? 'item')}/${String(record.id ?? '?')}`;
  }
  return String(value);
}

function describeMismatch(incremental: NormalizedView, full: NormalizedView): string | null {
  if (!isDeepStrictEqual(incremental.items, full.items)) {
    const index = firstDifference(incremental.items, full.items);
    return `items[${index}]: ${label(incremental.items[index])} != ${label(full.items[index])}`;
  }
  if (!isDeepStrictEqual(incremental.turns, full.turns)) {
    const index = firstDifference(incremental.turns, full.turns);
    return `turns[${index}]: ${label(incremental.turns[index])} != ${label(full.turns[index])}`;
  }
  if (!isDeepStrictEqual(incremental.branches, full.branches)) {
    const index = firstDifference(incremental.branches, full.branches);
    return `branches[${index}]: ${label(incremental.branches[index])} != ${label(full.branches[index])}`;
  }
  if (incremental.historyTruncated !== full.historyTruncated) {
    return `historyTruncated: ${incremental.historyTruncated} != ${full.historyTruncated}`;
  }
  for (const field of SUMMARY_FIELDS) {
    if (!isDeepStrictEqual(incremental.summary[field], full.summary[field])) return `summary.${field} differs`;
  }
  return null;
}

let skipped = 0;

function sessions(): SessionFile[] {
  const out: SessionFile[] = [];
  for (const file of collect(source)) {
    if (limit > 0 && out.length >= limit) break;
    const size = statSync(file).size;
    if (size === 0 || size > MAX_BYTES) {
      skipped += 1;
      continue;
    }
    const raw = readFileSync(file, 'utf8');
    const lines = raw.split('\n').filter((line) => line.trim().length > 0);
    if (lines.length < minLines) {
      skipped += 1;
      continue;
    }
    out.push({ file, relative: path.relative(source, file), raw });
  }
  return out;
}

const selected = sessions();

function parseFull(file: string, id: string): ParsedView {
  return parser.parseSessionFile(file, id, true) as ParsedView;
}

function hash(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

/** Match what the dump went through: undefined fields disappear in JSON. */
function jsonNormalize<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function runIncrementalCheck(): void {
  let checked = 0;
  let failed = 0;
  let index = 0;

  for (const session of selected) {
    // Cut at a line boundary near the middle: the first read primes the cache
    // with a valid transcript, then the rest arrives as an append.
    const lines = session.raw.split('\n').filter((line) => line.trim().length > 0);
    const split = Math.max(1, Math.min(lines.length - 1, Math.floor(lines.length * 0.6)));
    const caseId = `case-${index++}`;
    const incrementalFile = path.join(work, `${caseId}-incremental.jsonl`);
    const fullFile = path.join(work, `${caseId}-full.jsonl`);
    writeFileSync(incrementalFile, `${lines.slice(0, split).join('\n')}\n`);
    writeFileSync(fullFile, `${lines.join('\n')}\n`);

    try {
      parser.parseSessionFile(incrementalFile, `${caseId}-incremental`, true);
      appendFileSync(incrementalFile, `${lines.slice(split).join('\n')}\n`);
      const incremental = normalizeView(
        parser.parseSessionFile(incrementalFile, `${caseId}-incremental`, true) as ParsedView,
      );
      const full = normalizeView(parseFull(fullFile, `${caseId}-full`));
      const mismatch = describeMismatch(incremental, full);
      if (mismatch) {
        failed += 1;
        console.error(`FAIL ${session.relative}\n  ${mismatch}`);
      } else {
        checked += 1;
      }
    } catch (error) {
      failed += 1;
      console.error(`ERROR ${session.relative}\n  ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const suffix = skipped > 0 ? `, skipped ${skipped}` : '';
  console.log(`checked ${checked} sessions from ${source}${suffix}, ${failed} mismatch${failed === 1 ? '' : 'es'}`);
  if (checked === 0) {
    console.error('no sessions checked; pass --source and lower --min-lines if the corpus is small');
    process.exitCode = 1;
  } else if (failed > 0) {
    process.exitCode = 1;
  }
}

function runDump(file: string): void {
  const sessionsOut: Record<string, DumpSession> = {};
  let index = 0;
  for (const session of selected) {
    try {
      sessionsOut[session.relative] = {
        sha256: hash(session.raw),
        bytes: Buffer.byteLength(session.raw, 'utf8'),
        view: normalizeView(parseFull(session.file, `dump-${index++}`)),
      };
    } catch (error) {
      console.error(`ERROR ${session.relative}\n  ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const dump: DumpFile = { version: 1, source, sessions: sessionsOut };
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(dump, null, 2)}\n`);
  console.log(`dumped ${Object.keys(sessionsOut).length} sessions to ${file}`);
}

function runCompare(file: string): void {
  if (!existsSync(file)) {
    console.error(`baseline not found: ${file}`);
    process.exit(1);
  }
  const baseline = JSON.parse(readFileSync(file, 'utf8')) as DumpFile;
  if (baseline.version !== 1 || typeof baseline.sessions !== 'object') {
    console.error(`unsupported baseline format: ${file}`);
    process.exit(1);
  }

  let compared = 0;
  let changed = 0;
  let missing = 0;
  let failed = 0;
  let index = 0;

  for (const [relative, expected] of Object.entries(baseline.sessions)) {
    const currentFile = path.join(source, relative);
    if (!existsSync(currentFile)) {
      missing += 1;
      continue;
    }
    const raw = readFileSync(currentFile, 'utf8');
    if (hash(raw) !== expected.sha256) {
      changed += 1;
      continue;
    }
    try {
      const current = jsonNormalize(normalizeView(parseFull(currentFile, `compare-${index++}`)));
      const mismatch = describeMismatch(expected.view, current);
      if (mismatch) {
        failed += 1;
        console.error(`FAIL ${relative}\n  ${mismatch}`);
      } else {
        compared += 1;
      }
    } catch (error) {
      failed += 1;
      console.error(`ERROR ${relative}\n  ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  console.log(
    `compared ${compared} sessions against ${file}, ${failed} mismatch${failed === 1 ? '' : 'es'}` +
      `${changed > 0 ? `, ${changed} changed since the dump` : ''}` +
      `${missing > 0 ? `, ${missing} missing` : ''}`,
  );
  if (compared === 0 || failed > 0) process.exitCode = 1;
}

try {
  if (dumpPath) runDump(dumpPath);
  else if (comparePath) runCompare(comparePath);
  else runIncrementalCheck();
} finally {
  rmSync(work, { recursive: true, force: true });
}
