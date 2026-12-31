/**
 * Abnormal-exit record for the server process.
 *
 * Each committed boot keeps `STATE_DIR/logs/last-run.json` (0600). A clean exit
 * writes `server_stopped` and removes it; an uncaught exception writes
 * `exitReason: 'uncaught'` back and keeps it; `kill -9`, power loss and crashes
 * simply leave it behind. The next boot reports it as `boot_unclean` with the
 * last line of the previous log as a clue.
 *
 * Ownership gate: a process may only write or delete a marker and write
 * `server_stopped` after its own `commitBoot` succeeded and the marker still
 * carries its pid and boot id. A second instance rejected by the instance
 * guard, or killed before commit, therefore never touches the live instance's
 * marker or log. Read-only inspection (`inspectPreviousBoot`) happens after
 * the instance guard and before any new log line is written.
 *
 * A boot that fails before it starts listening (`abortBoot`) removes its own
 * marker without writing `server_stopped`: the next start must not report a
 * startup failure as an unclean previous exit.
 */

import { readFileSync, unlinkSync } from 'node:fs';
import { LAST_RUN_FILE, SERVER_LOG_FILE, writeJsonAtomic } from '../config.js';
import type { LogLevel } from './logger.js';
import { readLogs } from './read.js';

export interface BootMarker {
  bootId: string;
  pid: number;
  startedAt: string;
  owner: string;
  port: number;
  buildId: string;
  supervisorBootId?: string;
  exitReason?: string;
}

export interface PreviousBoot extends BootMarker {
  lastLogTs?: string;
  lastLogMsg?: string;
}

export interface BootLifecycleLogger {
  logAlways(level: LogLevel, message: string, data?: Record<string, unknown>): void;
  error(message: string, data?: Record<string, unknown>): void;
}

export interface BootLifecycleOptions {
  logger: BootLifecycleLogger;
  markerFile?: string;
  logFile?: string;
  bootId: string;
  pid?: number;
  port: number;
  owner: string;
  buildId: string;
  supervisorBootId?: string;
  /** Only the active API (or legacy server) owns `last-run.json`. */
  writeMarker?: boolean;
  runtimeBuildKey?: string;
  runtimePlatform?: string;
  runtimeArch?: string;
  runtimeLauncher?: string;
  stateDir: string;
  node?: string;
  startedAt?: string;
  logConfigWarnings?: string[];
  logConfigSource?: 'env' | 'file';
  now?: () => number;
}

export interface BootLifecycle {
  /** Allow the active API role to begin writing `logs/last-run.json`. */
  enableMarker(): void;
  inspectPreviousBoot(): PreviousBoot | null;
  commitBoot(previous: PreviousBoot | null): void;
  abortBoot(): void;
  markCleanExit(reason: string, uptimeMs: number): void;
  markCrashExit(reason: string): void;
  logUnhandledRejection(error: unknown): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseMarker(raw: unknown): BootMarker | null {
  if (!isRecord(raw)) return null;
  if (
    typeof raw.bootId !== 'string' ||
    typeof raw.pid !== 'number' ||
    !Number.isFinite(raw.pid) ||
    typeof raw.startedAt !== 'string' ||
    typeof raw.owner !== 'string' ||
    typeof raw.port !== 'number' ||
    typeof raw.buildId !== 'string'
  ) {
    return null;
  }
  return {
    bootId: raw.bootId,
    pid: raw.pid,
    startedAt: raw.startedAt,
    owner: raw.owner,
    port: raw.port,
    buildId: raw.buildId,
    ...(typeof raw.supervisorBootId === 'string' ? { supervisorBootId: raw.supervisorBootId } : {}),
    ...(typeof raw.exitReason === 'string' ? { exitReason: raw.exitReason } : {}),
  };
}

function clip(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

function previousFields(previous: PreviousBoot): Record<string, unknown> {
  return {
    bootId: clip(previous.bootId, 64),
    pid: previous.pid,
    startedAt: clip(previous.startedAt, 64),
    owner: clip(previous.owner, 32),
    port: previous.port,
    buildId: clip(previous.buildId, 200),
    ...(previous.supervisorBootId !== undefined ? { supervisorBootId: clip(previous.supervisorBootId, 64) } : {}),
    ...(previous.exitReason !== undefined ? { exitReason: clip(previous.exitReason, 64) } : {}),
    ...(previous.lastLogTs !== undefined ? { lastLogTs: clip(previous.lastLogTs, 64) } : {}),
    ...(previous.lastLogMsg !== undefined ? { lastLogMsg: clip(previous.lastLogMsg, 100) } : {}),
  };
}

function errorFields(error: unknown): { error: { name: string; message: string }; stack?: string } {
  let name = 'Error';
  let message = '';
  let stack: string | undefined;
  if (error instanceof Error) {
    name = error.name || 'Error';
    message = error.message || '';
    stack = typeof error.stack === 'string' ? error.stack : undefined;
  } else if (isRecord(error)) {
    if (typeof error.name === 'string') name = error.name;
    if (typeof error.message === 'string') message = error.message;
    if (typeof error.stack === 'string') stack = error.stack;
  } else if (error !== undefined) {
    message = String(error);
  }
  return {
    error: { name: clip(name, 100), message: clip(message, 500) },
    ...(stack ? { stack: clip(stack, 2000) } : {}),
  };
}

export function createBootLifecycle(options: BootLifecycleOptions): BootLifecycle {
  const markerFile = options.markerFile ?? LAST_RUN_FILE;
  const logFile = options.logFile ?? SERVER_LOG_FILE;
  const pid = options.pid ?? process.pid;
  const now = options.now ?? Date.now;
  const startedAt = options.startedAt ?? new Date(now()).toISOString();
  const warnings = options.logConfigWarnings ?? [];
  const warningsSource = options.logConfigSource ?? 'env';
  let markerEnabled = options.writeMarker ?? true;
  let warned = false;

  let bootCommitted = false;
  let ended = false;

  function warnOnce(message: string): void {
    if (warned) return;
    warned = true;
    try {
      console.warn(`[logging] ${message}`);
    } catch {
      /* stderr itself may be gone */
    }
  }

  function readMarker(): BootMarker | null {
    let text: string;
    try {
      text = readFileSync(markerFile, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return null;
      warnOnce(`读取上次运行标记失败：${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
    try {
      const parsed = parseMarker(JSON.parse(text));
      if (parsed) return parsed;
    } catch {
      /* fall through to the shape warning */
    }
    warnOnce('上次运行标记不是有效 JSON 或字段不完整，已忽略');
    return null;
  }

  function writeMarker(marker: BootMarker): boolean {
    try {
      writeJsonAtomic(markerFile, marker);
      return true;
    } catch (error) {
      warnOnce(`写入运行标记失败：${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  /**
   * The process owns the marker only when this boot committed and the marker
   * still carries this process's identity. Anything else is reported once on
   * stderr and never written or deleted.
   */
  function ownedMarker(action: string): BootMarker | null {
    if (ended) return null;
    if (!bootCommitted) {
      warnOnce(`${action}：本次启动尚未提交，跳过标记与退出日志`);
      return null;
    }
    const marker = readMarker();
    if (!marker) {
      warnOnce(`${action}：运行标记缺失，无法确认归属，跳过`);
      return null;
    }
    if (marker.pid !== pid || marker.bootId !== options.bootId) {
      warnOnce(`${action}：运行标记属于其他实例（pid=${marker.pid}），跳过`);
      return null;
    }
    return marker;
  }

  return {
    enableMarker() {
      markerEnabled = true;
    },

    inspectPreviousBoot() {
      const marker = readMarker();
      if (!marker) return null;
      const last = readLogs({ file: logFile, limit: 1 })[0];
      return {
        ...marker,
        ...(last ? { lastLogTs: last.ts, lastLogMsg: last.msg } : {}),
      };
    },

    commitBoot(previous) {
      if (bootCommitted) return;
      if (previous) {
        options.logger.logAlways('warn', 'boot_unclean', { previous: previousFields(previous) });
      }
      if (warnings.length > 0) {
        options.logger.logAlways('warn', 'log_config_invalid', {
          source: warningsSource,
          warnings: warnings.slice(0, 200).map((warning) => clip(warning, 200)),
        });
      }
      const marker: BootMarker = {
        bootId: options.bootId,
        pid,
        startedAt,
        owner: options.owner,
        port: options.port,
        buildId: options.buildId,
        ...(options.supervisorBootId ? { supervisorBootId: options.supervisorBootId } : {}),
      };
      if (markerEnabled) {
        const written = writeMarker(marker);
        if (written) bootCommitted = true;
      }
      options.logger.logAlways('info', 'server_started', {
        bootId: options.bootId,
        pid,
        port: options.port,
        owner: options.owner,
        buildId: options.buildId,
        ...(options.runtimeBuildKey ? { runtimeBuildKey: options.runtimeBuildKey } : {}),
        ...(options.runtimePlatform ? { runtimePlatform: options.runtimePlatform } : {}),
        ...(options.runtimeArch ? { runtimeArch: options.runtimeArch } : {}),
        ...(options.runtimeLauncher ? { runtimeLauncher: options.runtimeLauncher } : {}),
        stateDir: options.stateDir,
        node: options.node ?? process.version,
      });
    },

    abortBoot() {
      const marker = ownedMarker('abortBoot');
      if (!marker) return;
      ended = true;
      try {
        unlinkSync(markerFile);
      } catch (error) {
        if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
          warnOnce(`删除运行标记失败：${error instanceof Error ? error.message : String(error)}`);
        }
      }
    },

    markCleanExit(reason, uptimeMs) {
      if (!ownedMarker('markCleanExit')) return;
      ended = true;
      options.logger.logAlways('info', 'server_stopped', {
        reason: clip(reason || 'unknown', 64),
        uptimeMs: Math.max(0, Math.round(uptimeMs)),
      });
      try {
        unlinkSync(markerFile);
      } catch (error) {
        if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
          warnOnce(`删除运行标记失败：${error instanceof Error ? error.message : String(error)}`);
        }
      }
    },

    markCrashExit(reason) {
      const marker = ownedMarker('markCrashExit');
      if (!marker) return;
      ended = true;
      writeMarker({ ...marker, exitReason: clip(reason || 'uncaught', 64) });
    },

    logUnhandledRejection(error) {
      options.logger.error('unhandled_rejection', errorFields(error));
    },
  };
}

let active: BootLifecycle | null = null;

/** Wire the process-wide lifecycle once the root logger exists. */
export function configureBootLifecycle(options: BootLifecycleOptions): BootLifecycle {
  active = createBootLifecycle(options);
  return active;
}

function lifecycle(): BootLifecycle {
  if (!active) throw new Error('boot lifecycle is not configured');
  return active;
}

export function enableBootMarker(): void {
  lifecycle().enableMarker();
}

export function inspectPreviousBoot(): PreviousBoot | null {
  return lifecycle().inspectPreviousBoot();
}

export function commitBoot(previous: PreviousBoot | null): void {
  lifecycle().commitBoot(previous);
}

export function abortBoot(): void {
  lifecycle().abortBoot();
}

export function markCleanExit(reason: string, uptimeMs: number): void {
  lifecycle().markCleanExit(reason, uptimeMs);
}

export function markCrashExit(reason: string): void {
  lifecycle().markCrashExit(reason);
}

export function logUnhandledRejection(error: unknown): void {
  lifecycle().logUnhandledRejection(error);
}
