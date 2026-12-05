/**
 * Structured logger: one JSON object per line on disk, one readable line on
 * the console.
 *
 * The file is the record operators go back to (`STATE_DIR/logs/server.jsonl`);
 * the console stays the development view the server always had. Both use the
 * same level and the same redaction, so a value that is hidden in one is
 * hidden in the other.
 *
 * Logging is diagnostic only. A write failure (read-only state dir, full disk)
 * warns once on stderr and then stays quiet: a request must never fail because
 * its log line could not be written.
 */

import { appendFileSync, mkdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { SERVER_LOG_LEVELS, type ServerLogLevel } from '@hermit/protocol';
import { redactRecord, redactText } from './redact.js';

export const LOG_LEVELS = SERVER_LOG_LEVELS;
export type LogLevel = ServerLogLevel;

const RANK: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export function isLogLevel(value: unknown): value is LogLevel {
  return typeof value === 'string' && (LOG_LEVELS as readonly string[]).includes(value);
}

export function normalizeLogLevel(value: unknown, fallback: LogLevel = 'info'): LogLevel {
  if (isLogLevel(value)) return value;
  if (typeof value === 'string') {
    const lowered = value.trim().toLowerCase();
    if (isLogLevel(lowered)) return lowered;
  }
  return fallback;
}

/** Identity fields a line inherits from the run/session that wrote it. */
export type LogBindings = Record<string, unknown>;

export type LogData = Record<string, unknown>;

export interface LoggerOptions {
  /** JSON-lines destination; `null` disables the file sink. */
  file?: string | null;
  level?: LogLevel;
  /** Human-readable mirror on stdout/stderr. */
  console?: boolean;
  /** Rotate once the active file would exceed this size. */
  maxBytes?: number;
  /** Rotated generations kept next to the active file (`.1` newest). */
  keep?: number;
}

/** ~10 MiB per file, four files per process: a bounded, greppable window. */
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
export const DEFAULT_KEEP = 3;

/**
 * One writer per process, shared by every child logger. Rotation renames the
 * active file aside and shifts older generations down; a log line lost during
 * a failed rotation is preferable to an ever-growing file.
 */
class FileSink {
  private dirReady = false;
  private warned = false;

  constructor(
    private readonly file: string,
    private readonly maxBytes: number,
    private readonly keep: number,
  ) {}

  write(line: string): void {
    const payload = `${line}\n`;
    try {
      if (!this.dirReady) {
        mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
        this.dirReady = true;
      }
      this.rotateIfNeeded(Buffer.byteLength(payload));
      appendFileSync(this.file, payload, { mode: 0o600 });
    } catch (error) {
      this.warnOnce(error);
    }
  }

  private rotateIfNeeded(incoming: number): void {
    let size: number;
    try {
      size = statSync(this.file).size;
    } catch {
      return; // no file yet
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
      /* keep appending to the current file rather than lose the line */
    }
  }

  private warnOnce(error: unknown): void {
    if (this.warned) return;
    this.warned = true;
    try {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`[logging] 日志写入失败，后续日志只输出到控制台：${message}\n`);
    } catch {
      /* stderr itself may be gone */
    }
  }
}

function formatValue(value: unknown): string {
  if (typeof value === 'string') {
    return /^[A-Za-z0-9_.:/@-]+$/.test(value) ? value : JSON.stringify(value);
  }
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function formatFields(fields: LogBindings): string {
  const parts: string[] = [];
  for (const key of Object.keys(fields)) parts.push(`${key}=${formatValue(fields[key])}`);
  return parts.length > 0 ? ` ${parts.join(' ')}` : '';
}

export class Logger {
  private readonly level: LogLevel;
  private readonly bindings: LogBindings;
  private readonly sink: FileSink | null;
  private readonly toConsole: boolean;

  constructor(options: LoggerOptions = {}, bindings: LogBindings = {}, sink?: FileSink | null) {
    this.level = options.level ?? 'info';
    this.bindings = bindings;
    this.toConsole = options.console ?? false;
    if (sink !== undefined) {
      this.sink = sink;
    } else if (options.file) {
      this.sink = new FileSink(options.file, options.maxBytes ?? DEFAULT_MAX_BYTES, options.keep ?? DEFAULT_KEEP);
    } else {
      this.sink = null;
    }
  }

  /** A logger that stamps every line with these fields. */
  child(bindings: LogBindings): Logger {
    return new Logger({ level: this.level, console: this.toConsole }, { ...this.bindings, ...bindings }, this.sink);
  }

  debug(message: string, data?: LogData): void {
    this.log('debug', message, data);
  }

  info(message: string, data?: LogData): void {
    this.log('info', message, data);
  }

  warn(message: string, data?: LogData): void {
    this.log('warn', message, data);
  }

  error(message: string, data?: LogData): void {
    this.log('error', message, data);
  }

  log(level: LogLevel, message: string, data?: LogData): void {
    if (RANK[level] < RANK[this.level]) return;
    const ts = new Date().toISOString();
    const msg = redactText(message);
    const bindings = redactRecord(this.bindings);
    const detail = data ? redactRecord(data) : undefined;
    const line = {
      ts,
      level,
      msg,
      bindings,
      ...(detail && Object.keys(detail).length > 0 ? { data: detail } : {}),
    };
    if (this.sink) {
      let json: string;
      try {
        json = JSON.stringify(line);
      } catch {
        // Redaction already removed most unserializable values; this is the
        // last guard so one bad field cannot drop the whole line.
        json = JSON.stringify({ ts, level, msg, bindings, data: { error: 'log_serialize_failed' } });
      }
      this.sink.write(json);
    }
    if (this.toConsole) {
      const text = `${ts} ${level.toUpperCase().padEnd(5)} ${msg}${formatFields(bindings)}${detail ? formatFields(detail) : ''}`;
      if (level === 'error') console.error(text);
      else if (level === 'warn') console.warn(text);
      else console.log(text);
    }
  }
}
