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
 *
 * The stateful writer is created by `createDesktopLog(paths)` with injected
 * host paths; the desktop entry binds its concrete paths once through
 * `bindDesktopLogPaths()` and re-exports the module-level functions. No path,
 * env or Electron value is read at module load.
 */

import { randomBytes } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { parseLogLevelSpec, type DesktopLogLevel } from './logLevel.js';
import type { HostPaths } from './paths.js';

const RANK: Record<DesktopLogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_KEEP = 3;
const DEFAULT_MAX_AGE_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;
const FIRST_LINE_BYTES = 8192;
const TAIL_BYTES = 64 * 1024;

export type DesktopLogScalar = string | number | boolean | null | undefined;
export type DesktopLogValue = DesktopLogScalar | Record<string, DesktopLogScalar>;
export type DesktopLogData = Record<string, DesktopLogValue>;

export interface DesktopRunMarker {
  bootId: string;
  pid: number;
  startedAt: string;
  version: string;
  exitReason?: string;
}

export type DesktopLogPaths = Pick<HostPaths, 'desktopLogFile' | 'desktopLogLegacyFile' | 'desktopRunMarkerFile'>;

/** Event level mapping; a periodic soak sample is info, a trouble sample warn. */
export function desktopEventLevel(msg: string, data?: DesktopLogData): DesktopLogLevel {
  if (
    msg === 'renderer_gone' ||
    msg === 'ui_bundle_missing' ||
    msg === 'ui_bundle_invalid' ||
    msg === 'server_attach_failed' ||
    msg === 'server_recovery_gave_up' ||
    msg === 'server_upgrade_rollback_failed'
  ) {
    return 'error';
  }
  if (msg === 'server_stop_result' && data?.ok === false && data?.reason !== 'busy') return 'error';
  if (msg === 'cli_upgrade' && data?.ok === false) {
    return data?.reason === 'rollback_failed' || data?.outcome === 'rollback_failed' ? 'error' : 'warn';
  }
  if (
    msg === 'renderer_unresponsive' ||
    msg === 'ui_load_failed' ||
    msg === 'server_proxy_failed' ||
    msg === 'server_stale_claim' ||
    msg === 'server_unresponsive_recovered' ||
    msg === 'server_lost' ||
    msg === 'server_health_failed' ||
    msg === 'server_identity_unverifiable' ||
    msg === 'server_stop_marker_failed' ||
    msg === 'server_runtime_prepare_failed' ||
    msg === 'server_upgrade_failed' ||
    msg === 'server_upgrade_rolled_back' ||
    msg === 'server_upgrade_lock_recovered' ||
    msg === 'server_upgrade_state_invalid' ||
    msg === 'service_install_failed' ||
    msg === 'service_uninstall_failed' ||
    msg === 'service_start_failed' ||
    msg === 'service_target_incompatible' ||
    msg === 'runtime_gc_entry_failed'
  ) {
    return 'warn';
  }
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
  /** Override for tests; defaults to `paths.desktopLogFile`. */
  file?: string;
  legacyFile?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  maxBytes?: number;
  keep?: number;
  maxAgeDays?: number;
  /** Mirror events to stderr; CLI disables this to avoid duplicating output. */
  echo?: boolean;
}

interface ActiveDesktopLog {
  writer: DesktopLogWriter;
  level: DesktopLogLevel;
  now: () => number;
  echo: boolean;
}

/** Resolve the shell's `desktop` module level from `HERMIT_LOG_LEVEL`. */
export function desktopLogLevelFromEnv(env: NodeJS.ProcessEnv = process.env): DesktopLogLevel {
  const raw = typeof env.HERMIT_LOG_LEVEL === 'string' ? env.HERMIT_LOG_LEVEL : '';
  const parsed = parseLogLevelSpec(raw);
  return parsed.config.modules.desktop ?? parsed.config.default;
}

function parseRunMarker(raw: unknown): DesktopRunMarker | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (
    typeof record.bootId !== 'string' ||
    typeof record.pid !== 'number' ||
    !Number.isFinite(record.pid) ||
    typeof record.startedAt !== 'string' ||
    typeof record.version !== 'string'
  ) {
    return null;
  }
  return {
    bootId: record.bootId,
    pid: record.pid,
    startedAt: record.startedAt,
    version: record.version,
    ...(typeof record.exitReason === 'string' ? { exitReason: record.exitReason } : {}),
  };
}

function readDesktopRunMarker(file: string): DesktopRunMarker | null {
  try {
    return parseRunMarker(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    return null;
  }
}

function writeDesktopRunMarker(file: string, marker: DesktopRunMarker): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(marker)}\n`, { mode: 0o600 });
    renameSync(temp, file);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      /* ignore */
    }
    throw error;
  }
}

/** The newest timestamp found at the tail of a JSONL log or a plain-text legacy log. */
function readLastDesktopLogTs(file: string): string | undefined {
  let fd: number;
  let text: string;
  try {
    fd = openSync(file, 'r');
  } catch {
    return undefined;
  }
  try {
    const size = statSync(file).size;
    if (size <= 0) return undefined;
    const start = Math.max(0, size - TAIL_BYTES);
    const buffer = Buffer.alloc(size - start);
    readSync(fd, buffer, 0, buffer.length, start);
    text = buffer.toString('utf8');
    if (start > 0) {
      const newline = text.indexOf('\n');
      if (newline < 0) return undefined;
      text = text.slice(newline + 1);
    }
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
  const lines = text.split('\n');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]?.trim();
    if (!line) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const ts = (parsed as Record<string, unknown>).ts;
        if (typeof ts === 'string' && ts) return ts;
      }
    } catch {
      // Legacy plain-text lines start with an ISO timestamp.
      const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?)\b/.exec(line);
      if (match?.[1]) return match[1];
    }
  }
  return undefined;
}

export interface BeginDesktopSessionOptions extends InitDesktopLogOptions {
  version?: string;
  pid?: number;
  bootId?: string;
  markerFile?: string;
}

interface ActiveDesktopSession {
  bootId: string;
  pid: number;
  startedAtMs: number;
  version: string;
  markerFile: string;
  now: () => number;
}

/** Stateful desktop log bound to one set of host paths. */
export interface DesktopLog {
  migrateLegacyDesktopLog(file?: string, legacyFile?: string): boolean;
  initDesktopLog(options?: InitDesktopLogOptions): boolean;
  logDesktopEvent(
    msg: string,
    windowId?: number,
    data?: DesktopLogData,
    options?: { always?: boolean; level?: DesktopLogLevel },
  ): void;
  beginDesktopSession(options?: BeginDesktopSessionOptions): void;
  abortDesktopSession(): void;
  markDesktopCleanExit(reason: string): void;
  markDesktopCrash(reason: string): void;
  resetDesktopLogForTests(): void;
}

export function createDesktopLog(paths: DesktopLogPaths): DesktopLog {
  let active: ActiveDesktopLog | null = null;
  let session: ActiveDesktopSession | null = null;
  let sessionEnded = false;
  let desktopMarkerWarned = false;

  const legacyDefault = (file: string): string =>
    file === paths.desktopLogFile ? paths.desktopLogLegacyFile : `${file}.legacy`;

  const defaultMarkerFile = (file: string): string =>
    file === paths.desktopLogFile ? paths.desktopRunMarkerFile : path.join(path.dirname(file), 'desktop-run.json');

  function warnDesktopMarker(message: string): void {
    if (desktopMarkerWarned) return;
    desktopMarkerWarned = true;
    try {
      process.stderr.write(`[hermit] ${message}\n`);
    } catch {
      /* stderr may be gone */
    }
  }

  /**
   * One-time migration: a non-JSON first line means the file predates JSONL, so
   * it is renamed to `desktop.log.legacy` and a fresh JSONL file starts. A
   * missing, empty or already-JSON file is left untouched.
   */
  function migrateLegacyDesktopLog(file: string = paths.desktopLogFile, legacyFile?: string): boolean {
    if (!file) return false;
    const target = legacyFile ?? legacyDefault(file);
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

  /**
   * Prepare the shell log: migrate a pre-JSONL file, ensure the directory exists
   * and install the writer. Returns whether a legacy file was migrated. Safe to
   * call again (tests); logging failures never throw.
   */
  function initDesktopLog(options: InitDesktopLogOptions = {}): boolean {
    const file = options.file ?? paths.desktopLogFile;
    if (!file) return false;
    const legacyFile = options.legacyFile ?? legacyDefault(file);
    const env = options.env ?? process.env;
    const now = options.now ?? Date.now;
    const level = desktopLogLevelFromEnv(env);
    let migrated = false;
    try {
      migrated = migrateLegacyDesktopLog(file, legacyFile);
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
      echo: options.echo !== false,
    };
    return migrated;
  }

  /**
   * Write one structured shell event. `windowId` goes into bindings; lifecycle
   * events without a window omit it. A call before `initDesktopLog()` is a
   * no-op so importing modules never touches the filesystem.
   */
  function logDesktopEvent(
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
      const fields: Record<string, Exclude<DesktopLogValue, undefined>> = {};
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
      if (state.echo) console.warn(`[hermit] ${json}`);
    } catch {
      /* A log that cannot be written must not break the window. */
    }
  }

  /**
   * Start one shell session in the lock-holding instance. Order is fixed:
   * migrate/prepare the log -> read the previous marker and the last desktop
   * log line (the migrated `.legacy` file when just renamed) -> `desktop_previous_exit`
   * -> new marker -> `desktop_started`. Only call this after
   * `requestSingleInstanceLock()` returned true.
   */
  function beginDesktopSession(options: BeginDesktopSessionOptions = {}): void {
    const file = options.file ?? paths.desktopLogFile;
    if (!file) return;
    const legacyFile = options.legacyFile ?? legacyDefault(file);
    const markerFile = options.markerFile ?? defaultMarkerFile(file);
    const version = options.version ?? '0.0.0';
    const pid = options.pid ?? process.pid;
    const bootId = options.bootId ?? randomBytes(6).toString('hex');
    const now = options.now ?? Date.now;
    const startedAtMs = now();
    const migrated = initDesktopLog(options);
    const previousMarker = readDesktopRunMarker(markerFile);
    const lastDesktopLogTs = readLastDesktopLogTs(migrated ? legacyFile : file);
    session = { bootId, pid, startedAtMs, version, markerFile, now };
    sessionEnded = false;
    if (previousMarker) {
      logDesktopEvent(
        'desktop_previous_exit',
        undefined,
        {
          previous: {
            bootId: previousMarker.bootId,
            pid: previousMarker.pid,
            startedAt: previousMarker.startedAt,
            version: previousMarker.version,
            ...(previousMarker.exitReason ? { exitReason: previousMarker.exitReason } : {}),
            ...(lastDesktopLogTs ? { lastDesktopLogTs } : {}),
          },
        },
        { always: true, level: 'warn' },
      );
    }
    try {
      writeDesktopRunMarker(markerFile, {
        bootId,
        pid,
        startedAt: new Date(startedAtMs).toISOString(),
        version,
      });
    } catch (error) {
      warnDesktopMarker(`写入桌面运行标记失败：${error instanceof Error ? error.message : String(error)}`);
    }
    logDesktopEvent('desktop_started', undefined, { bootId, pid, version }, { always: true, level: 'info' });
  }

  /**
   * Startup failed before the shell became usable (for example `server.start()`
   * failed): remove our marker without writing `desktop_stopped`, so the next
   * launch does not report a startup failure as an unclean previous exit.
   */
  function abortDesktopSession(): void {
    const state = session;
    if (!state || sessionEnded) return;
    const marker = readDesktopRunMarker(state.markerFile);
    if (marker && (marker.bootId !== state.bootId || marker.pid !== state.pid)) {
      warnDesktopMarker('桌面运行标记属于其他实例，跳过清理');
      return;
    }
    sessionEnded = true;
    try {
      unlinkSync(state.markerFile);
    } catch {
      /* missing is fine; failures are best effort */
    }
  }

  /** Normal shell exit: write `desktop_stopped` once and remove our marker. */
  function markDesktopCleanExit(reason: string): void {
    const state = session;
    if (!state || sessionEnded) return;
    const marker = readDesktopRunMarker(state.markerFile);
    if (marker && (marker.bootId !== state.bootId || marker.pid !== state.pid)) {
      warnDesktopMarker('桌面运行标记属于其他实例，跳过清理');
      return;
    }
    sessionEnded = true;
    logDesktopEvent(
      'desktop_stopped',
      undefined,
      { reason, uptimeMs: Math.max(0, Math.round(state.now() - state.startedAtMs)) },
      { always: true, level: 'info' },
    );
    try {
      unlinkSync(state.markerFile);
    } catch {
      /* missing is fine; failures are best effort */
    }
  }

  /** Keep the marker with `exitReason` so the next launch reports the crash. */
  function markDesktopCrash(reason: string): void {
    const state = session;
    if (!state || sessionEnded) return;
    const marker = readDesktopRunMarker(state.markerFile);
    if (marker && (marker.bootId !== state.bootId || marker.pid !== state.pid)) return;
    sessionEnded = true;
    try {
      writeDesktopRunMarker(state.markerFile, {
        bootId: state.bootId,
        pid: state.pid,
        startedAt: new Date(state.startedAtMs).toISOString(),
        version: state.version,
        exitReason: reason,
      });
    } catch (error) {
      warnDesktopMarker(`写入桌面崩溃标记失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** For tests: clear the active writer and session without touching files. */
  function resetDesktopLogForTests(): void {
    active = null;
    session = null;
    sessionEnded = false;
  }

  return {
    migrateLegacyDesktopLog,
    initDesktopLog,
    logDesktopEvent,
    beginDesktopSession,
    abortDesktopSession,
    markDesktopCleanExit,
    markDesktopCrash,
    resetDesktopLogForTests,
  };
}

const EMPTY_LOG_PATHS: DesktopLogPaths = {
  desktopLogFile: '',
  desktopLogLegacyFile: '',
  desktopRunMarkerFile: '',
};

let defaultPaths: DesktopLogPaths = EMPTY_LOG_PATHS;
let defaultLog: DesktopLog = createDesktopLog(EMPTY_LOG_PATHS);

/**
 * Bind the module-level convenience functions to concrete host paths. The
 * desktop shell calls this once from `desktop/electron/log.ts`; importing this
 * module alone never binds or touches the filesystem.
 */
export function bindDesktopLogPaths(paths: DesktopLogPaths): DesktopLog {
  if (
    defaultLog === null ||
    paths.desktopLogFile !== defaultPaths.desktopLogFile ||
    paths.desktopLogLegacyFile !== defaultPaths.desktopLogLegacyFile ||
    paths.desktopRunMarkerFile !== defaultPaths.desktopRunMarkerFile
  ) {
    defaultPaths = paths;
    defaultLog = createDesktopLog(paths);
  }
  return defaultLog;
}

export function migrateLegacyDesktopLog(file?: string, legacyFile?: string): boolean {
  return defaultLog.migrateLegacyDesktopLog(file, legacyFile);
}

export function initDesktopLog(options: InitDesktopLogOptions = {}): boolean {
  return defaultLog.initDesktopLog(options);
}

export function logDesktopEvent(
  msg: string,
  windowId?: number,
  data: DesktopLogData = {},
  options: { always?: boolean; level?: DesktopLogLevel } = {},
): void {
  defaultLog.logDesktopEvent(msg, windowId, data, options);
}

export function beginDesktopSession(options: BeginDesktopSessionOptions = {}): void {
  defaultLog.beginDesktopSession(options);
}

export function abortDesktopSession(): void {
  defaultLog.abortDesktopSession();
}

export function markDesktopCleanExit(reason: string): void {
  defaultLog.markDesktopCleanExit(reason);
}

export function markDesktopCrash(reason: string): void {
  defaultLog.markDesktopCrash(reason);
}

export function resetDesktopLogForTests(): void {
  defaultLog.resetDesktopLogForTests();
}
