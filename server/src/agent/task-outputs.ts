import { closeSync, createReadStream, openSync, readSync, statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import path from 'node:path';
import type { TaskOutput } from '@hermit/protocol';
import { findSessionFile } from '../claude/parser.js';

/**
 * Where the CLI left a settled shell/Monitor task's output.
 *
 * The run that owned the task is deleted shortly after its turn ends, but the
 * task's output file outlives it. This registry keeps the file name per
 * session/task so the workbench can still read it later; the file itself is
 * read on demand and never broadcast.
 */
const TASK_OUTPUT_TAIL_BYTES = 16 * 1024;
const MAX_ENTRIES = 500;

const files = new Map<string, string>();

function key(sessionId: string, taskId: string): string {
  return `${sessionId}\n${taskId}`;
}

export function rememberTaskOutputFile(sessionId: string, taskId: string, file: string): void {
  if (!sessionId || !taskId || !file) return;
  const id = key(sessionId, taskId);
  files.delete(id);
  files.set(id, file);
  while (files.size > MAX_ENTRIES) {
    const oldest = files.keys().next().value;
    if (oldest === undefined) break;
    files.delete(oldest);
  }
}

export function rememberedTaskOutputFile(sessionId: string, taskId: string): string | null {
  return files.get(key(sessionId, taskId)) ?? null;
}

/** The readable tail of a task's output file, or null when it is gone. */
export function readTaskOutputFile(file: string, limit = TASK_OUTPUT_TAIL_BYTES): TaskOutput | null {
  try {
    const size = statSync(file).size;
    const length = Math.min(size, limit);
    if (length <= 0) {
      return { output: '', totalBytes: size, truncated: false, source: 'file' };
    }
    const buffer = Buffer.alloc(length);
    const fd = openSync(file, 'r');
    try {
      readSync(fd, buffer, 0, length, Math.max(0, size - length));
    } finally {
      closeSync(fd);
    }
    return {
      // A tail cut can start mid-codepoint; drop the one replacement character
      // that would otherwise lead the output.
      output: truncatedText(buffer, size > length),
      totalBytes: size,
      truncated: size > length,
      source: 'file',
    };
  } catch {
    return null;
  }
}

function truncatedText(buffer: Buffer, truncated: boolean): string {
  const text = buffer.toString('utf8');
  return truncated ? text.replace(/^�/, '') : text;
}

const OUTPUT_TAG_RE = /<output-file>\s*([^<]+?)\s*<\/output-file>/;
const LAUNCH_OUTPUT_RE = /Output is being written to:\s*(\S+)/;

/**
 * The CLI writes task output to `<tmp>/claude-<uid>/<project>/<session>/tasks/`.
 * A transcript is untrusted text — a tool result can quote a forged
 * `<output-file>` — so a path from it may only name this session's own task
 * directory. `.jsonl` is excluded separately because an agent's output_file is
 * its transcript, not a command stream.
 */
function isTaskOutputPath(file: string, sessionId: string): boolean {
  if (!path.isAbsolute(file) || !file.endsWith('.output')) return false;
  const parts = path.resolve(file).split(path.sep).filter(Boolean);
  return parts.length >= 4 && parts.at(-2) === 'tasks' && parts.at(-3) === sessionId;
}

/**
 * One wake-up row can settle several tasks, and a result inside a block can
 * quote another notification. Read only the block that names `taskId`, and
 * stop at its `<result>` — the same boundary the task parser uses.
 */
function notificationOutputFile(line: string, taskId: string): string | null {
  const OPEN = '<task-notification>';
  const CLOSE = '</task-notification>';
  const idTag = `<task-id>${taskId}</task-id>`;
  let cursor = line;
  for (;;) {
    const start = cursor.indexOf(OPEN);
    if (start < 0) return null;
    const rest = cursor.slice(start + OPEN.length);
    const resultAt = rest.indexOf('<result>');
    const closeAt = rest.indexOf(CLOSE);
    const stop = resultAt >= 0 && (closeAt < 0 || resultAt < closeAt) ? resultAt : closeAt;
    const block = stop >= 0 ? rest.slice(0, stop) : rest;
    if (block.includes(idTag)) return OUTPUT_TAG_RE.exec(block)?.[1] ?? null;
    if (stop === resultAt || closeAt < 0) return null;
    cursor = rest.slice(closeAt + CLOSE.length);
  }
}

function launchOutputFile(line: string, taskId: string): string | null {
  const marker = `with ID: ${taskId}.`;
  const at = line.indexOf(marker);
  if (at < 0) return null;
  // Scope to the rest of the line: another task's launch result must not
  // supply the path for this one.
  return LAUNCH_OUTPUT_RE.exec(line.slice(at))?.[1]?.replace(/\.$/, '') ?? null;
}

/**
 * The output file named by one transcript row, if the row is about `taskId`.
 * Only the notification or the launch result names it; a summary that quotes
 * another transcript must not be mistaken for a second task.
 */
export function taskOutputFileFromLine(line: string, sessionId: string, taskId: string): string | null {
  if (!sessionId || !taskId) return null;
  const file = notificationOutputFile(line, taskId) ?? launchOutputFile(line, taskId);
  if (!file) return null;
  return isTaskOutputPath(file, sessionId) ? file : null;
}

/**
 * Read the transcript only when the in-memory registry missed: a task that
 * settled before this server process started still left its output file name
 * in the JSONL, so history is not limited by uptime.
 */
export async function findTaskOutputFile(sessionId: string, taskId: string): Promise<string | null> {
  if (!sessionId || !taskId) return null;
  const file = findSessionFile(sessionId);
  if (!file) return null;
  const stream = createReadStream(file, { encoding: 'utf8' });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      const output = taskOutputFileFromLine(line, sessionId, taskId);
      if (output) return output;
    }
  } catch {
    return null;
  } finally {
    lines.close();
    stream.destroy();
  }
  return null;
}
