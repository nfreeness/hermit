import type { AgentBackend } from '@hermit/protocol';
import type { ScanResult, ScannedFile } from '../agent/registry.js';
import { sessionScan, sessionsRootReadable } from '../claude/parser.js';
import { readCodexRolloutState, type CodexRolloutState } from '../codex/control.js';
import { scanCodex } from '../codex/rollout/scan.js';
import { findRolloutFile } from '../codex/rollout/io.js';
import { stat as statAsync } from 'node:fs/promises';

/**
 * Worker-side tasks for the read model. Every full-tree enumeration and
 * rollout parse lives here so the main thread never walks the corpus
 * synchronously.
 */
export interface ScannedCandidate extends ScannedFile {
  backend: AgentBackend;
}

export interface TranscriptScanTaskResult {
  files: ScannedCandidate[];
  candidates: ScannedCandidate[];
  unreadableDirs: string[];
  readableBackends: AgentBackend[];
  readable: boolean;
}

export interface RolloutProbeResult {
  file: string;
  mtimeMs: number;
  size: number;
}

function tag(backend: AgentBackend, files: ScannedFile[]): ScannedCandidate[] {
  return files.map((file) => ({ ...file, backend }));
}

export async function runReadModelTask(task: string, payload: { threadId?: string; file?: string }): Promise<unknown> {
  if (task === 'scan-transcripts') {
    const files: ScannedCandidate[] = [];
    const candidates: ScannedCandidate[] = [];
    const unreadableDirs = new Set<string>();
    const readableBackends: AgentBackend[] = [];
    const claudeRoot = sessionsRootReadable();
    if (claudeRoot) {
      const scan = sessionScan();
      readableBackends.push('claude-code');
      files.push(...tag('claude-code', scan.files));
      candidates.push(...tag('claude-code', scan.allFiles));
      for (const dir of scan.unreadableDirs) unreadableDirs.add(dir);
    }
    const codex: ScanResult & { candidates?: ScannedFile[] } = scanCodex();
    if (codex.readable) {
      readableBackends.push('codex');
      files.push(...tag('codex', codex.files));
      candidates.push(...tag('codex', codex.candidates ?? codex.files));
      for (const dir of codex.unreadableDirs) unreadableDirs.add(dir);
    } else {
      for (const dir of codex.unreadableDirs) unreadableDirs.add(dir);
    }
    const result: TranscriptScanTaskResult = {
      files,
      candidates,
      unreadableDirs: [...unreadableDirs],
      readableBackends,
      readable: readableBackends.length > 0,
    };
    return result;
  }
  if (task === 'codex-rollout-state') {
    const state: CodexRolloutState = readCodexRolloutState(
      payload.threadId ?? '',
      payload.file ? payload.file : undefined,
    );
    return state;
  }
  if (task === 'codex-probe') {
    const id = payload.threadId ?? '';
    const file = findRolloutFile(id);
    if (!file) return null;
    try {
      const stat = await statAsync(file);
      const result: RolloutProbeResult = { file, mtimeMs: stat.mtimeMs, size: stat.size };
      return result;
    } catch {
      return null;
    }
  }
  throw new Error(`unknown read-model task: ${task}`);
}
