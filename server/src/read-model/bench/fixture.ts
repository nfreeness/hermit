import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Deterministic synthetic Claude Code transcripts for read-model benchmarks
 * and memory-regression tests. Only the shapes the parser reads are written:
 * a project folder, main transcripts, a branch/rewind, a subagent file, goal
 * attachments and a few title rows.
 */

export interface ReadModelFixtureOptions {
  /** Parent directory that receives `claude/projects/...`. */
  outDir: string;
  targetBytes: number;
  seed?: number;
  /** Number of main transcript files to write. */
  files?: number;
  projectCount?: number;
  /** Write text-dense transcripts (mostly large user/assistant bodies). */
  dense?: boolean;
}

export interface DenseTranscriptOptions {
  /** Approximate body size of one row. */
  rowBytes?: number;
  seed?: number;
  /** Project directory stamped on every row; defaults to `/tmp/dense`. */
  cwd?: string;
  /** Session id stamped on every row; defaults to `dense-<seed>`. */
  sessionId?: string;
}

export interface ReadModelFixtureSummary {
  outDir: string;
  claudeConfigDir: string;
  projectsDir: string;
  targetBytes: number;
  bytes: number;
  files: number;
  sessions: number;
  largestFile: string;
  largestBytes: number;
  generatedAt: string;
}

type Row = Record<string, unknown>;

function prng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

export interface SyntheticTranscriptOptions {
  /** Project directory stamped on every row; defaults to `/tmp/bench-project-<n>`. */
  cwd?: string;
  /** Session id stamped on every row; defaults to `session-<seed>`. */
  sessionId?: string;
}

function makeRows(count: number, seed: number, startMs: number, options: SyntheticTranscriptOptions = {}): Row[] {
  const rand = prng(seed);
  const rows: Row[] = [];
  const cwd = options.cwd ?? `/tmp/bench-project-${seed % 2}`;
  const sessionId = options.sessionId ?? `session-${seed}`;
  let parent: string | null = null;
  let turn = 0;
  for (let index = 0; index < count; index += 1) {
    const timestamp = iso(startMs + index * 1_000);
    const uuid = `u-${seed}-${index}`;
    const kind = index % 4;
    if (kind === 0 || kind === 1) {
      const text = `user prompt ${seed}-${turn} ${'x'.repeat(64 + Math.floor(rand() * 128))}`;
      rows.push({
        type: 'user',
        sessionId,
        cwd,
        uuid,
        ...(parent ? { parentUuid: parent } : {}),
        timestamp,
        promptId: `p-${seed}-${turn}`,
        message: { role: 'user', content: text },
      });
      parent = uuid;
      turn += 1;
    } else {
      const thinkingText = 'thinking '.repeat(8 + Math.floor(rand() * 8));
      const reply = `assistant reply ${seed}-${turn} ${'y'.repeat(128 + Math.floor(rand() * 256))}`;
      rows.push({
        type: 'assistant',
        sessionId,
        cwd,
        uuid,
        ...(parent ? { parentUuid: parent } : {}),
        timestamp,
        message: {
          id: `msg-${seed}-${index}`,
          model: 'claude-sonnet-5-5',
          usage: {
            input_tokens: 100 + Math.floor(rand() * 2_000),
            output_tokens: 50 + Math.floor(rand() * 500),
            cache_read_input_tokens: Math.floor(rand() * 10_000),
          },
          content: [
            { type: 'thinking', thinking: thinkingText },
            { type: 'text', text: reply },
            ...(index % 8 === 3
              ? [
                  {
                    type: 'tool_use',
                    id: `tool-${seed}-${index}`,
                    name: 'Read',
                    input: { file_path: `${cwd}/file.txt` },
                  },
                ]
              : []),
          ],
        },
      });
      parent = uuid;
      if (index % 8 === 3) {
        const toolUuid = `t-${seed}-${index}`;
        rows.push({
          type: 'user',
          sessionId,
          cwd,
          uuid: toolUuid,
          parentUuid: parent,
          timestamp,
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: `tool-${seed}-${index}`, content: 'file contents' }],
          },
        });
        parent = toolUuid;
      }
    }
    if (index === 2) {
      rows.push({
        type: 'attachment',
        uuid: `goal-${seed}`,
        timestamp,
        attachment: { type: 'goal', goal: { condition: 'finish the benchmark', met: false } },
      });
    }
    if (index === 3) {
      rows.push({ type: 'custom-title', uuid: `title-${seed}`, timestamp, customTitle: `Bench ${seed}` });
    }
  }
  return rows;
}

/** Write a single transcript of approximately `targetBytes` bytes. */
export function writeSyntheticTranscript(
  file: string,
  targetBytes: number,
  seed = 1,
  options: SyntheticTranscriptOptions = {},
): number {
  mkdirSync(path.dirname(file), { recursive: true });
  const rows = makeRows(4_000, seed, Date.parse('2026-01-01T00:00:00.000Z'), options);
  const lineBytes = rows.map((row) => Buffer.byteLength(`${JSON.stringify(row)}\n`, 'utf8'));
  const perCycle = lineBytes.reduce((sum, value) => sum + value, 0);
  const cycles = Math.max(1, Math.ceil(targetBytes / perCycle));
  let written = 0;
  const chunks: string[] = [];
  for (let cycle = 0; cycle < cycles; cycle += 1) {
    for (let i = 0; i < rows.length; i += 1) {
      if (written >= targetBytes && chunks.length > 0) break;
      const row = rows[i]!;
      const copy =
        cycle === 0
          ? row
          : {
              ...row,
              uuid: `${String(row.uuid)}-c${cycle}`,
              ...(typeof row.parentUuid === 'string' ? { parentUuid: `${row.parentUuid}-c${cycle}` } : {}),
              ...(typeof (row.message as { id?: unknown } | undefined)?.id === 'string'
                ? {
                    message: {
                      ...(row.message as Record<string, unknown>),
                      id: `${String((row.message as { id: string }).id)}-c${cycle}`,
                    },
                  }
                : {}),
            };
      const line = `${JSON.stringify(copy)}\n`;
      chunks.push(line);
      written += Buffer.byteLength(line, 'utf8');
      if (chunks.length >= 512) {
        appendFileSync(file, chunks.join(''));
        chunks.length = 0;
      }
    }
  }
  if (chunks.length > 0) appendFileSync(file, chunks.join(''));
  // Ensure the file exists even when targetBytes is 0.
  if (written === 0) writeFileSync(file, '');
  return written;
}

/**
 * Write a pure-text transcript: alternating user and assistant rows whose text
 * bodies are ~`rowBytes` each, chained into one linear conversation. Dense
 * text concentrates memory in the parts of the parser that must stay bounded
 * regardless of transcript size.
 */
export function writeDenseTextTranscript(
  file: string,
  targetBytes: number,
  options: DenseTranscriptOptions = {},
): number {
  mkdirSync(path.dirname(file), { recursive: true });
  const rowBytes = Math.max(512, options.rowBytes ?? 48 * 1024);
  const seed = options.seed ?? 1;
  const cwd = options.cwd ?? '/tmp/dense';
  const sessionId = options.sessionId ?? `dense-${seed}`;
  const filler = 'x'.repeat(rowBytes);
  const target = Math.max(0, Math.floor(targetBytes));
  let written = 0;
  let index = 0;
  const chunks: string[] = [];
  while (written < target) {
    const isUser = index % 2 === 0;
    const turn = index >> 1;
    const prefix = `${isUser ? 'dense-user' : 'dense-assistant'} ${seed}-${turn} `;
    const body = `${prefix}${filler.slice(0, Math.max(0, rowBytes - prefix.length))}`;
    const uuid = `dense-${seed}-${index}`;
    const timestamp = iso(Date.parse('2026-01-01T00:00:00.000Z') + index * 1_000);
    const row: Row = isUser
      ? {
          type: 'user',
          sessionId,
          cwd,
          uuid,
          ...(index > 0 ? { parentUuid: `dense-${seed}-${index - 1}` } : {}),
          timestamp,
          promptId: `pd-${seed}-${turn}`,
          message: { role: 'user', content: body },
        }
      : {
          type: 'assistant',
          sessionId,
          cwd,
          uuid,
          parentUuid: `dense-${seed}-${index - 1}`,
          timestamp,
          message: {
            id: `md-${seed}-${index}`,
            model: 'claude-sonnet-5-5',
            usage: { input_tokens: 100, output_tokens: 50 },
            content: [{ type: 'text', text: body }],
          },
        };
    const line = `${JSON.stringify(row)}\n`;
    chunks.push(line);
    written += Buffer.byteLength(line, 'utf8');
    index += 1;
    if (chunks.length >= 16) {
      appendFileSync(file, chunks.join(''));
      chunks.length = 0;
    }
  }
  if (chunks.length > 0) appendFileSync(file, chunks.join(''));
  if (written === 0) writeFileSync(file, '');
  return written;
}

export function generateReadModelFixture(options: ReadModelFixtureOptions): ReadModelFixtureSummary {
  const outDir = options.outDir;
  const claudeConfigDir = path.join(outDir, 'claude');
  const projectsDir = path.join(claudeConfigDir, 'projects');
  const targetBytes = Math.max(0, Math.floor(options.targetBytes));
  const files = Math.max(1, options.files ?? 8);
  const projectCount = Math.max(1, options.projectCount ?? 2);
  const seed = options.seed ?? 7;
  mkdirSync(projectsDir, { recursive: true });
  let totalBytes = 0;
  let largestFile = '';
  let largestBytes = 0;
  for (let index = 0; index < files; index += 1) {
    const project = `-tmp-bench-${index % projectCount}`;
    const dir = path.join(projectsDir, project);
    const file = path.join(dir, `bench-${String(index).padStart(4, '0')}.jsonl`);
    // Spread the budget; the first file is intentionally larger so the
    // two-pass streaming path is exercised even on the smoke tier.
    const bytes =
      index === 0
        ? Math.max(4 * 1024 * 1024 + 1, Math.ceil(targetBytes / files) * 2)
        : Math.max(1, Math.floor(targetBytes / files));
    const written = options.dense
      ? writeDenseTextTranscript(file, bytes, { seed: seed + index })
      : writeSyntheticTranscript(file, bytes, seed + index);
    totalBytes += written;
    if (written > largestBytes) {
      largestBytes = written;
      largestFile = file;
    }
  }
  // A subagent file under the same session directory: the read model must not
  // list it as a session.
  const subagentDir = path.join(projectsDir, '-tmp-bench-0', 'agents');
  mkdirSync(subagentDir, { recursive: true });
  const subagentFile = path.join(subagentDir, 'agent-1.jsonl');
  const subagentBytes = writeSyntheticTranscript(
    subagentFile,
    Math.min(32 * 1024, Math.max(1, targetBytes / 64)),
    seed + 999,
  );
  totalBytes += subagentBytes;
  return {
    outDir,
    claudeConfigDir,
    projectsDir,
    targetBytes,
    bytes: totalBytes,
    files: files + 1,
    sessions: files,
    largestFile,
    largestBytes,
    generatedAt: new Date().toISOString(),
  };
}
