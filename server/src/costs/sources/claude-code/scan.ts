/**
 * Claude Code transcript adapter.
 *
 * Reads the jsonl transcripts under `~/.claude/projects` into the unified
 * usage facts in `costs/types.ts`. Everything Claude-specific lives here: the
 * folder layout, the row types, `cost-state`, and the covered-row rule. The
 * cost aggregator and the pricing engine never import this module.
 *
 * The scan streams each jsonl once; the cost service keeps the batch in memory
 * keyed by `mtime + size`. Everything that needs the *file* as a whole
 * (cost-state grouping, title, covered rows) is decided here.
 */
import { createHash } from 'node:crypto';
import { closeSync, createReadStream, existsSync, openSync, readSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { CLAUDE_PROJECTS_DIR } from '../../../config.js';
import type {
  ConversationFact,
  ParseOptions,
  SessionCostFact,
  SourceBatch,
  SourceDiscovery,
  SourceFileRef,
  UsageEvent,
  UsageTokens,
} from '../../types.js';

const SOURCE = 'claude-code';
const PREFIX_BYTES = 64 * 1024;

function prefixHash(file: string, bytes: number): string {
  const fd = openSync(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(bytes);
    let read = 0;
    while (read < bytes) {
      const count = readSync(fd, buffer, read, bytes - read, read);
      if (count <= 0) break;
      read += count;
    }
    return createHash('sha256').update(buffer.subarray(0, read)).digest('hex');
  } finally {
    closeSync(fd);
  }
}

function isCompleteJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

interface LineState {
  consumedBytes: number;
}

/**
 * Yield complete lines and advance the checkpoint past each one. A trailing
 * line without a newline is only consumed when it is already valid JSON;
 * otherwise it is a half-written row and the next read starts before it.
 */
async function* readLines(file: string, start: number, state: LineState): AsyncGenerator<string> {
  const stream = createReadStream(file, { start });
  let pending: Buffer = Buffer.alloc(0);
  state.consumedBytes = start;
  try {
    for await (const chunk of stream) {
      const buffer = chunk as Buffer;
      let from = 0;
      for (;;) {
        const newline = buffer.indexOf(0x0a, from);
        if (newline < 0) break;
        const line =
          pending.length > 0
            ? Buffer.concat([pending, buffer.subarray(from, newline)])
            : buffer.subarray(from, newline);
        pending = Buffer.alloc(0);
        state.consumedBytes += line.length + 1;
        yield line.toString('utf8');
        from = newline + 1;
      }
      if (from < buffer.length) pending = Buffer.concat([pending, buffer.subarray(from)]);
    }
  } finally {
    stream.destroy();
  }
  if (pending.length > 0) {
    const text = pending.toString('utf8');
    if (!text.trim()) {
      state.consumedBytes += pending.length;
    } else if (isCompleteJson(text)) {
      state.consumedBytes += pending.length;
      yield text;
    }
  }
}

interface ParsedCostState {
  startTime: number;
  totalCostUsd: number;
  models: Record<string, UsageTokens & { costUsd: number }>;
}

const emptyUsage = (): UsageTokens => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  cacheWrite1h: 0,
});

function number(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function textOfContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  let text = '';
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const item = block as { type?: unknown; text?: unknown };
    if (item.type === 'text' && typeof item.text === 'string') text += item.text;
  }
  return text;
}

function hasToolResult(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  return content.some(
    (block) => block && typeof block === 'object' && (block as { type?: unknown }).type === 'tool_result',
  );
}

function toolUses(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  const out: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    if ((block as { type?: unknown }).type !== 'tool_use') continue;
    const name = (block as { name?: unknown }).name;
    out.push(typeof name === 'string' && name ? name : 'unknown');
  }
  return out;
}

function summarizeTitle(text: string): string {
  const cleaned = text
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > 80 ? `${cleaned.slice(0, 80)}…` : cleaned;
}

function usageOf(message: Record<string, unknown>): UsageTokens {
  const usage = (message.usage ?? {}) as Record<string, unknown>;
  const detail = (usage.cache_creation ?? {}) as Record<string, unknown>;
  const write5m = number(detail.ephemeral_5m_input_tokens);
  const write1h = number(detail.ephemeral_1h_input_tokens);
  const totalWrite = number(usage.cache_creation_input_tokens);
  // Older rows have only the aggregate; newer rows split 5m/1h.
  const split = write5m + write1h;
  const cacheWrite = split > 0 ? write5m : Math.max(0, totalWrite - write1h);
  return {
    input: number(usage.input_tokens),
    output: number(usage.output_tokens),
    cacheRead: number(usage.cache_read_input_tokens),
    cacheWrite,
    cacheWrite1h: write1h,
  };
}

function parseCostState(row: Record<string, unknown>): ParsedCostState | null {
  if (row.type !== 'cost-state') return null;
  const startTime = number(row.startTime);
  const totalCostUsd = number(row.totalCostUSD);
  const models: ParsedCostState['models'] = {};
  const rawModels = row.modelUsage;
  if (rawModels && typeof rawModels === 'object') {
    for (const [model, raw] of Object.entries(rawModels as Record<string, unknown>)) {
      if (!raw || typeof raw !== 'object') continue;
      const item = raw as Record<string, unknown>;
      models[model] = {
        input: number(item.inputTokens),
        output: number(item.outputTokens),
        cacheRead: number(item.cacheReadInputTokens),
        cacheWrite: Math.max(
          0,
          number(item.cacheCreationInputTokens) - number(item.cacheCreationEphemeral1hInputTokens),
        ),
        cacheWrite1h: number(item.cacheCreationEphemeral1hInputTokens),
        costUsd: number(item.costUSD),
      };
    }
  }
  return { startTime, totalCostUsd, models };
}

/**
 * One cost-state per process start. The file is append-only and the same
 * process writes a cumulative record after every turn, so the *largest* total
 * for a `startTime` is that process's final figure. A resume starts a new
 * process and therefore a new bucket; the session total is the sum of buckets,
 * not the last record (which undercounted resumptions).
 */
function foldCostStates(records: ParsedCostState[]): ParsedCostState[] {
  const byStart = new Map<number, ParsedCostState>();
  for (const record of records) {
    const current = byStart.get(record.startTime);
    if (!current || record.totalCostUsd >= current.totalCostUsd) {
      byStart.set(record.startTime, record);
    }
  }
  return [...byStart.values()].sort((a, b) => a.startTime - b.startTime);
}

/** Test hook: the pure folding rule, without touching the filesystem. */
export const foldCostStatesForTests = foldCostStates;

function eventId(
  messageId: string | null,
  requestRef: string | null,
  uuid: string | null,
  file: string,
  index: number,
): string {
  // The prefix is part of the identity: an id and a request id that happen to
  // be the same string are two different facts about two different calls.
  if (messageId) return `id:${messageId}`;
  if (requestRef) return `req:${requestRef}`;
  if (uuid) return `uuid:${uuid}`;
  return `row:${file}:${index}`;
}

export async function parseClaudeCodeFile(ref: SourceFileRef, options: ParseOptions = {}): Promise<SourceBatch | null> {
  const file = ref.path;
  let size: number;
  try {
    size = statSync(file).size;
  } catch {
    return null;
  }
  const requested = options.startOffset ?? 0;
  // Hash exactly the bytes the checkpoint already covered (capped at the
  // stable prefix). Hashing everything below 64 KB would make the hash of a
  // small transcript change on every append, defeating resume.
  const hashedBytes =
    requested > 0 && requested <= size ? Math.min(PREFIX_BYTES, requested) : Math.min(PREFIX_BYTES, size);
  const prefix = prefixHash(file, hashedBytes);
  const resume =
    requested > 0 && requested <= size && Boolean(options.expectedPrefixHash) && options.expectedPrefixHash === prefix;
  const start = resume ? requested : 0;
  const eventBase = resume ? Math.max(0, options.eventBase ?? 0) : 0;
  const relative = path.relative(CLAUDE_PROJECTS_DIR, file);
  const parts = relative.split(path.sep);
  const projectDir = parts[0] ?? '';
  const isSubagent = parts.includes('subagents');
  const sessionId = isSubagent
    ? (parts[parts.length - 3] ?? path.basename(file, '.jsonl'))
    : path.basename(file, '.jsonl');

  const events: UsageEvent[] = [];
  const costStateRecords: ParsedCostState[] = [];
  let projectCwd: string | null = null;
  // Explicit titles (custom/ai) outrank the first user message. The fallback
  // is applied after the scan, not when the first user row is seen: Claude
  // Code appends `ai-title` later, and an eager fallback would block it.
  let explicitTitle = '';
  let fallbackTitle = '';
  let firstAt: string | null = null;
  let lastAt: string | null = null;
  let lastCostStateIndex = -1;
  let coveredUntil: string | null = null;

  const lineState: LineState = { consumedBytes: start };
  try {
    for await (const line of readLines(file, start, lineState)) {
      if (!line.trim()) continue;
      let row: Record<string, unknown>;
      try {
        row = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue; // half-written trailing line
      }
      const type = typeof row.type === 'string' ? row.type : '';
      if (type === 'cost-state') {
        const record = parseCostState(row);
        if (record) {
          costStateRecords.push(record);
          lastCostStateIndex = events.length;
          coveredUntil = lastAt;
        }
        continue;
      }
      if (typeof row.cwd === 'string' && !projectCwd) projectCwd = row.cwd;
      if (type === 'custom-title' && typeof row.customTitle === 'string' && row.customTitle.trim()) {
        explicitTitle = row.customTitle.trim();
        continue;
      }
      if (type === 'ai-title' && typeof row.aiTitle === 'string' && row.aiTitle.trim()) {
        if (!explicitTitle) explicitTitle = row.aiTitle.trim();
        continue;
      }
      if (type !== 'user' && type !== 'assistant') continue;
      const timestamp = typeof row.timestamp === 'string' ? row.timestamp : null;
      // `firstAt`/`lastAt` include rows dropped below: a tool result still
      // places the conversation in time, and the summary's span relies on it.
      if (timestamp) {
        if (!firstAt) firstAt = timestamp;
        if (!lastAt || timestamp > lastAt) lastAt = timestamp;
      }
      const message = row.message && typeof row.message === 'object' ? (row.message as Record<string, unknown>) : {};
      const content = message.content;

      if (type === 'user') {
        const real = row.isMeta !== true && row.isCompactSummary !== true && !hasToolResult(content);
        if (!real) continue;
        const text = textOfContent(content);
        if (text && !fallbackTitle) fallbackTitle = summarizeTitle(text);
        events.push({
          id: eventId(
            typeof row.uuid === 'string' ? row.uuid : null,
            typeof row.requestRef === 'string' ? row.requestRef : null,
            typeof row.uuid === 'string' ? row.uuid : null,
            file,
            eventBase + events.length,
          ),
          source: SOURCE,
          conversationId: sessionId,
          occurredAt: timestamp,
          user: true,
          assistant: false,
          model: null,
          tokens: emptyUsage(),
          tools: [],
          covered: false,
          subagent: isSubagent,
        });
        continue;
      }

      const model = typeof message.model === 'string' ? message.model : null;
      const usage = message.usage && typeof message.usage === 'object' ? usageOf(message) : emptyUsage();
      const hasUsage = Boolean(message.usage && typeof message.usage === 'object');
      const tools = toolUses(content);
      // `<synthetic>` rows are API errors or local notices: no tokens, no bill.
      const billable = hasUsage && model !== '<synthetic>';
      events.push({
        id: eventId(
          typeof message.id === 'string' ? message.id : null,
          typeof row.requestRef === 'string' ? row.requestRef : null,
          typeof row.uuid === 'string' ? row.uuid : null,
          file,
          eventBase + events.length,
        ),
        source: SOURCE,
        conversationId: sessionId,
        occurredAt: timestamp,
        user: false,
        assistant: billable,
        model: billable ? model : null,
        tokens: billable ? usage : emptyUsage(),
        tools,
        covered: false,
        subagent: isSubagent,
      });
    }
  } catch {
    // A file removed or truncated mid-read is not a reason to fail the page.
    return null;
  }

  if (lastCostStateIndex >= 0) {
    for (let i = 0; i < Math.min(lastCostStateIndex, events.length); i += 1) {
      events[i].covered = true;
    }
  }

  const folded = foldCostStates(costStateRecords);
  const sessionCosts: SessionCostFact[] = isSubagent
    ? []
    : folded.map((record) => ({
        source: SOURCE,
        conversationId: sessionId,
        startTime: record.startTime,
        totalUsd: record.totalCostUsd,
        models: Object.fromEntries(
          Object.entries(record.models).map(([model, entry]) => [
            model,
            {
              model,
              tokens: {
                input: entry.input,
                output: entry.output,
                cacheRead: entry.cacheRead,
                cacheWrite: entry.cacheWrite,
                cacheWrite1h: entry.cacheWrite1h,
              },
              reportedUsd: entry.costUsd,
            },
          ]),
        ),
      }));

  const conversation: ConversationFact = {
    source: SOURCE,
    id: sessionId,
    title: explicitTitle || fallbackTitle,
    projectPath: projectCwd,
    projectDir,
    firstAt,
    lastAt,
    subagent: isSubagent,
    coveredUntil,
    hasCostState: costStateRecords.length > 0,
    titleExplicit: Boolean(explicitTitle),
  };

  // The next read resumes at `consumedBytes`, and compares its own
  // `min(PREFIX_BYTES, requested)` hash against this one. Hashing the offset
  // the read started from would be one checkpoint behind for files smaller
  // than the prefix cap, so hash the new checkpoint instead. A trailing
  // partial line is not consumed and must not be part of the hash.
  const checkpointBytes = Math.min(PREFIX_BYTES, lineState.consumedBytes);
  const checkpointHash = checkpointBytes === hashedBytes ? prefix : prefixHash(file, checkpointBytes);

  return {
    events,
    sessionCosts,
    conversations: [conversation],
    resumed: resume,
    consumedBytes: lineState.consumedBytes,
    prefixHash: checkpointHash,
    ...(lastCostStateIndex >= 0 ? { coveredEvents: eventBase + lastCostStateIndex } : {}),
  };
}

/**
 * Every main transcript plus every subagent transcript. Symlinked project
 * folders are followed, because moving a project and leaving a link behind is
 * a real way Claude Code users keep two views of the same directory.
 */
function fileRef(full: string, conversationId: string): SourceFileRef | null {
  try {
    const stat = statSync(full, { bigint: true });
    return {
      path: full,
      mtimeMs: Math.round(Number(stat.mtimeMs)),
      ctimeMs: Math.round(Number(stat.ctimeMs)),
      ino: stat.ino.toString(),
      size: Number(stat.size),
      conversationId,
    };
  } catch {
    return null;
  }
}

/** ENOENT between readdir and stat is a normal race, not an incomplete pass. */
function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

/**
 * Every main transcript plus every subagent transcript. Symlinked project
 * folders are followed, because moving a project and leaving a link behind is
 * a real way Claude Code users keep two views of the same directory.
 *
 * `complete` is false when a directory or file could not be inspected for a
 * reason other than "it is not there": the indexer must not interpret a
 * partial listing as deletions.
 */
export function listCostFiles(): SourceDiscovery {
  if (!existsSync(CLAUDE_PROJECTS_DIR)) return { files: [], complete: true };
  const out: SourceFileRef[] = [];
  let complete = true;
  let projectEntries;
  try {
    projectEntries = readdirSync(CLAUDE_PROJECTS_DIR, { withFileTypes: true });
  } catch (error) {
    if (missing(error)) return { files: [], complete: true };
    return { files: [], complete: false };
  }
  for (const entry of projectEntries) {
    const dirPath = path.join(CLAUDE_PROJECTS_DIR, entry.name);
    let isDir = entry.isDirectory();
    if (!isDir && entry.isSymbolicLink()) {
      try {
        isDir = statSync(dirPath).isDirectory();
      } catch (error) {
        if (!missing(error)) complete = false;
        isDir = false;
      }
    }
    if (!isDir) continue;
    let children: string[] = [];
    try {
      children = readdirSync(dirPath);
    } catch (error) {
      if (!missing(error)) complete = false;
      continue;
    }
    for (const child of children) {
      const full = path.join(dirPath, child);
      if (child.endsWith('.jsonl')) {
        const ref = fileRef(full, child.slice(0, -'.jsonl'.length));
        if (ref) out.push(ref);
        else if (existsSync(full)) complete = false;
        continue;
      }
      // `<sessionId>/subagents/*.jsonl`
      const subDir = path.join(full, 'subagents');
      if (!existsSync(subDir)) continue;
      let subFiles: string[] = [];
      try {
        subFiles = readdirSync(subDir).filter((name) => name.endsWith('.jsonl'));
      } catch (error) {
        if (!missing(error)) complete = false;
        continue;
      }
      for (const name of subFiles) {
        const subFile = path.join(subDir, name);
        // The parent session id is the directory that owns `subagents/`.
        const ref = fileRef(subFile, child);
        if (ref) out.push(ref);
        else if (existsSync(subFile)) complete = false;
      }
    }
  }
  out.sort((a, b) => a.mtimeMs - b.mtimeMs || a.path.localeCompare(b.path));
  return { files: out, complete };
}
