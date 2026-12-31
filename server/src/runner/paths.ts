import path from 'node:path';
import { DATA_DIR, PROCESSES_FILE, QUEUE_FILE, RUNS_FILE, STATE_DIR } from '../config.js';
import { runnerStorageEnabled } from './flag.js';

/**
 * Runner-domain storage layout.
 *
 * F1 off: the legacy paths in STATE_DIR / DATA_DIR, exactly as before.
 * F1 on: everything the Runner domain owns lives under
 * `STATE_DIR/runner/<generation>/` (queue.json, runs.json, processes.json,
 * task-inventory/, run-spool/, session-runtime.json, outbox.jsonl,
 * outbox.meta.json). The API-owned ack cursor stays at
 * `STATE_DIR/runner-outbox-ack.json`.
 *
 * Generation: in P1 (single process, no Supervisor yet) the generation is a
 * positive integer from `HERMIT_RUNNER_GENERATION`, defaulting to 1. The
 * migration tool and P2c's Supervisor use the same directory shape; P2c
 * replaces the environment default with the Supervisor-allocated
 * `runnerGeneration` and passes it explicitly.
 */
export const RUNNER_DIR_NAME = 'runner';
export const RUNNER_GENERATION_ENV = 'HERMIT_RUNNER_GENERATION';
export const OUTBOX_ACK_FILE_NAME = 'runner-outbox-ack.json';
export const SESSION_RUNTIME_FILE_NAME = 'session-runtime.json';
export const OUTBOX_FILE_NAME = 'outbox.jsonl';
export const OUTBOX_META_FILE_NAME = 'outbox.meta.json';
export const TASK_INVENTORY_DIR_NAME = 'task-inventory';

export function runnerGeneration(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[RUNNER_GENERATION_ENV];
  if (raw === undefined) return 1;
  const normalized = raw.trim();
  if (!/^[1-9][0-9]*$/.test(normalized)) return 1;
  const value = Number(normalized);
  return Number.isSafeInteger(value) ? value : 1;
}

export function runnerRootDir(stateDir: string = STATE_DIR): string {
  return path.join(stateDir, RUNNER_DIR_NAME);
}

export function runnerGenerationDir(generation: number = runnerGeneration(), stateDir: string = STATE_DIR): string {
  return path.join(runnerRootDir(stateDir), String(generation));
}

/** Directory the Runner domain writes queue/runs/processes/spool into. */
export function runnerStateDir(): string {
  return runnerStorageEnabled() ? runnerGenerationDir() : STATE_DIR;
}

export function queueFilePath(): string {
  return runnerStorageEnabled() ? path.join(runnerGenerationDir(), 'queue.json') : QUEUE_FILE;
}

export function runsFilePath(): string {
  return runnerStorageEnabled() ? path.join(runnerGenerationDir(), 'runs.json') : RUNS_FILE;
}

export function processesFilePath(): string {
  return runnerStorageEnabled() ? path.join(runnerGenerationDir(), 'processes.json') : PROCESSES_FILE;
}

export function taskInventoryDirPath(): string {
  return runnerStorageEnabled()
    ? path.join(runnerGenerationDir(), TASK_INVENTORY_DIR_NAME)
    : path.join(DATA_DIR, 'task-inventory');
}

/**
 * `RunSpoolManager` appends `run-spool` to the directory it is given, so under
 * F1 this is the generation directory (quota is per generation).
 */
export function runSpoolStateDir(): string {
  return runnerStateDir();
}

export function sessionRuntimeFilePath(generation: number = runnerGeneration()): string {
  return path.join(runnerGenerationDir(generation), SESSION_RUNTIME_FILE_NAME);
}

export function outboxFilePath(generation: number = runnerGeneration()): string {
  return path.join(runnerGenerationDir(generation), OUTBOX_FILE_NAME);
}

export function outboxMetaFilePath(generation: number = runnerGeneration()): string {
  return path.join(runnerGenerationDir(generation), OUTBOX_META_FILE_NAME);
}

export function outboxAckFilePath(stateDir: string = STATE_DIR): string {
  return path.join(stateDir, OUTBOX_ACK_FILE_NAME);
}
