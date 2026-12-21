/**
 * Structured JSON-lines log for the desktop shell (`logs/desktop.log`).
 *
 * Importing this module has no file side effects: no mkdir, no migration, no
 * writes. `initDesktopLog()` is the explicit entry point and must only be
 * called after `requestSingleInstanceLock()` succeeds; a second instance exits
 * before touching any log or marker file.
 *
 * The writer mirrors the server's sink: one JSON object per line, 10 MiB per
 * file, three rotated generations, and rotated files older than 14 days are
 * pruned. The shell parses its own level from `HERMIT_LOG_LEVEL` through
 * `logLevel.ts` (scope `desktop`, default info); it does not read the server's
 * level config or in-memory override.
 */

import { appendFileSync, closeSync, mkdirSync, openSync, readSync, renameSync, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { DESKTOP_LOG_FILE, DESKTOP_LOG_LEGACY_FILE } from './paths.js';
import { parseLogLevelSpec, type DesktopLogLevel } from './logLevel.js';

const RANK: Record<DesktopLogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_KEEP = 3;
const DEFAULT_MAX_AGE_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;
const FIRST_LINE_BYTES = 8192;

export type DesktopLogData = Record<string, string | number | boolean | null | undefined>;

/** Event level mapping; a periodic soak sample is info, a trouble sample warn. */
export function desktopEventLevel(msg: string, data?: DesktopLogData): DesktopLogLevel {
  if (msg === 'renderer_gone') return 'error';
  if (msg === 'renderer_unresponsive') return 'warn';
  if (msg === 'renderer_memory') return data?.periodic === true ? 'info' : 'warn';
  return 'info';
}

function readFirstLine(file: string): string | null {
  let fd: number;
  try {
    fd = openSync(file, 'r');
  } catch {
    return null;
  }
  try {
    const buffer = Buffer.alloc(FIRST_LINE_BYTES);
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    if (read <= 0) return '';
    const text = buffer.toString('utf8', 0, read);
    const newline = text.indexOf('\n');
    return newline >= 0 ? text.slice(0, newline) : text;
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

function isJsonObjectLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

/**
 * One-time migration: a non-JSON first line means the file predates JSONL, so
 * it is renamed to `desktop.log.legacy` and a fresh JSONL file starts. A
 * missing, empty or already-JSON file is left untouched.
 */
export function migrateLegacyDesktopLog(file: string = DESKTOP_LOG_FILE, legacyFile?: string): boolean {
  const target = legacyFile ?? (file === DESKTOP_LOG_FILE ? DESKTOP_LOG_LEGACY_FILE : `${file}.legacy`);
  try {
    const first = readFirstLine(file);
    if (first === null) return false;
    if (!first.trim()) return false;
    if (isJsonObjectLine(first)) return false;
    try {
      renameSync(file, target);
    } catch {
      // Windows refuses to rename over an existing target.
      try {
        unlinkSync(target);
        renameSync(file, target);
      } catch {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

class DesktopLogWriter {
  private dirReady = false;
  private pruned = false;
  private warned = false;
  private readonly file: string;
  private readonly maxBytes: number;
  private readonly keep: number;
  private readonly maxAgeDays: number;
  private readonly now: () => number;

  constructor(file: string, maxBytes: number, keep: number, maxAgeDays: number, now: () => number) {
    this.file = file;
    this.maxBytes = maxBytes;
    this.keep = keep;
    this.maxAgeDays = maxAgeDays;
    this.now = now;
  }

  write(line: string): void {
    const payload = `${line}\n`;
    try {
      if (!this.dirReady) {
        mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
        this.dirReady = true;
      }
      if (!this.pruned) {
        this.pruned = true;
        this.pruneExpired();
      }
      this.rotateIfNeeded(Buffer.byteLength(payload));
      appendFileSync(this.file, payload, { mode: 0o600 });
    } catch (error) {
      this.warnOnce(error);
    }
  }

  private pruneExpired(): void {
    if (!(this.maxAgeDays > 0) || this.keep <= 0) return;
    const cutoff = this.now() - this.maxAgeDays * DAY_MS;
    for (let generation = 1; generation <= this.keep; generation += 1) {
      const target = `${this.file}.${generation}`;
      try {
        if (statSync(target).mtimeMs < cutoff) unlinkSync(target);
      } catch {
        /* missing or unreadable generation */
      }
    }
  }

  private rotateIfNeeded(incoming: number): void {
    let size: number;
    try {
      size = statSync(this.file).size;
    } catch {
      return;
    }
    if (size + incoming <= this.maxBytes) return;
    if (this.keep <= 0) {
      try {
        unlinkSync(this.file);
      } catch {
        /* the next append recreates it */
      }
      return;
    }
    try {
      unlinkSync(`${this.file}.${this.keep}`);
    } catch {
      /* oldest generation may not exist yet */
    }
    for (let generation = this.keep - 1; generation >= 1; generation -= 1) {
      try {
        renameSync(`${this.file}.${generation}`, `${this.file}.${generation + 1}`);
      } catch {
        /* missing generation */
      }
    }
    try {
      renameSync(this.file, `${this.file}.1`);
    } catch {
      /* keep appending rather than lose the line */
    }
    this.pruneExpired();
  }

  private warnOnce(error: unknown): void {
    if (this.warned) return;
    this.warned = true;
    try {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`[hermit] 桌面日志写入失败：${message}\n`);
    } catch {
      /* stderr itself may be gone */
    }
  }
}

export interface InitDesktopLogOptions {
  /** Override for tests; defaults to `paths.DESKTOP_LOG_FILE`. */
  file?: string;
  legacyFile?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  maxBytes?: number;
  keep?: number;
  maxAgeDays?: number;
}

interface ActiveDesktopLog {
  writer: DesktopLogWriter;
  level: DesktopLogLevel;
  now: () => number;
}

let active: ActiveDesktopLog | null = null;

/** Resolve the shell's `desktop` module level from `HERMIT_LOG_LEVEL`. */
export function desktopLogLevelFromEnv(env: NodeJS.ProcessEnv = process.env): DesktopLogLevel {
  const raw = typeof env.HERMIT_LOG_LEVEL === 'string' ? env.HERMIT_LOG_LEVEL : '';
  const parsed = parseLogLevelSpec(raw);
  return parsed.config.modules.desktop ?? parsed.config.default;
}

/**
 * Prepare the shell log: migrate a pre-JSONL file, ensure the directory exists
 * and install the writer. Safe to call again (tests); logging failures never
 * throw.
 */
export function initDesktopLog(options: InitDesktopLogOptions = {}): void {
  const file = options.file ?? DESKTOP_LOG_FILE;
  const legacyFile = options.legacyFile ?? (file === DESKTOP_LOG_FILE ? DESKTOP_LOG_LEGACY_FILE : `${file}.legacy`);
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const level = desktopLogLevelFromEnv(env);
  try {
    migrateLegacyDesktopLog(file, legacyFile);
  } catch {
    /* migration is best effort */
  }
  try {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  } catch {
    /* write() will warn once if the directory really cannot be created */
  }
  active = {
    writer: new DesktopLogWriter(
      file,
      options.maxBytes ?? DEFAULT_MAX_BYTES,
      options.keep ?? DEFAULT_KEEP,
      options.maxAgeDays ?? DEFAULT_MAX_AGE_DAYS,
      now,
    ),
    level,
    now,
  };
}

/**
 * Write one structured shell event. `windowId` goes into bindings; lifecycle
 * events without a window omit it. A call before `initDesktopLog()` is a
 * no-op so importing modules never touches the filesystem.
 */
export function logDesktopEvent(
  msg: string,
  windowId?: number,
  data: DesktopLogData = {},
  options: { always?: boolean; level?: DesktopLogLevel } = {},
): void {
  const state = active;
  if (!state) return;
  try {
    const level = options.level ?? desktopEventLevel(msg, data);
    if (!options.always && RANK[level] < RANK[state.level]) return;
    const fields: Record<string, string | number | boolean | null> = {};
    for (const [key, value] of Object.entries(data)) {
      if (value !== undefined) fields[key] = value;
    }
    const line = {
      ts: new Date(state.now()).toISOString(),
      level,
      msg,
      bindings: {
        module: 'desktop',
        ...(windowId === undefined ? {} : { windowId }),
      },
      ...(Object.keys(fields).length > 0 ? { data: fields } : {}),
    };
    const json = JSON.stringify(line);
    state.writer.write(json);
    console.warn(`[hermit] ${json}`);
  } catch {
    /* A log that cannot be written must not break the window. */
  }
}

/** For tests: clear the active writer without touching files. */
export function resetDesktopLogForTests(): void {
  active = null;
}
