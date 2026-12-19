import { createHash } from 'node:crypto';

/**
 * Shared normalizer for Claude transcript content used by fork planning,
 * pre-fork snapshot checks and post-fork verification.
 *
 * Raw rows are read from the file in order; only conversation content rows
 * (`user`, `assistant`, `attachment`) that are not sidechain rows survive.
 * SDK-added metadata rows (`atisf-latch`/`custom-title`/`system`) and remapped
 * ids/timestamps never enter the digest, so the original prefix and the newly
 * forked file normalize to the same bytes when the copy is exact.
 */

export interface ForkRawRow {
  /** 0-based index among valid raw rows, matching parser `RowEntry.line`. */
  line: number;
  /** Byte offset just past this row's line (including its trailing newline, or EOF). */
  endOffset: number;
  row: Record<string, unknown>;
}

export interface ForkContentSummary {
  digest: string;
  rowCount: number;
}

interface NormalizeContext {
  toolRefs: Map<string, number>;
  nextRef: number;
}

let forkContentHashCalls = 0;

/** Test seam: count prefix/content digest computations (performance assertions). */
export function __forkContentHashCallsForTests(): number {
  return forkContentHashCalls;
}

export function __resetForkContentHashCallsForTests(): void {
  forkContentHashCalls = 0;
}

function newContext(): NormalizeContext {
  return { toolRefs: new Map(), nextRef: 0 };
}

/** JSON value with object keys sorted recursively (used for block fields). */
function canonicalValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    if (value === undefined) return null;
    if (typeof value === 'number' && !Number.isFinite(value)) return null;
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => canonicalValue(item));
  const record = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    const entry = record[key];
    if (entry === undefined) continue;
    out[key] = canonicalValue(entry);
  }
  return out;
}

/** JSON with object keys sorted by UTF-16 code units and no whitespace. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalValue(value)) ?? 'null';
}

function normalizeContent(content: unknown, ctx: NormalizeContext): unknown {
  if (typeof content === 'string') return { text: content };
  if (!Array.isArray(content)) return content === undefined ? null : canonicalJson(content);
  const blocks: unknown[] = [];
  for (const raw of content) {
    if (!raw || typeof raw !== 'object') continue;
    const block = raw as Record<string, unknown>;
    const type = block.type;
    if (type === 'text') {
      blocks.push({ t: 'text', text: typeof block.text === 'string' ? block.text : '' });
    } else if (type === 'thinking') {
      blocks.push({ t: 'thinking', thinking: typeof block.thinking === 'string' ? block.thinking : '' });
    } else if (type === 'tool_use') {
      const id = typeof block.id === 'string' ? block.id : '';
      let ref = id ? ctx.toolRefs.get(id) : undefined;
      if (ref === undefined) {
        ref = ctx.nextRef++;
        if (id) ctx.toolRefs.set(id, ref);
      }
      blocks.push({
        t: 'tool_use',
        ref,
        name: typeof block.name === 'string' ? block.name : '',
        input: canonicalJson(block.input ?? null),
      });
    } else if (type === 'tool_result') {
      const toolUseId = typeof block.tool_use_id === 'string' ? block.tool_use_id : '';
      let ref = toolUseId ? ctx.toolRefs.get(toolUseId) : undefined;
      if (ref === undefined) {
        ref = ctx.nextRef++;
        if (toolUseId) ctx.toolRefs.set(toolUseId, ref);
      }
      blocks.push({
        t: 'tool_result',
        ref,
        is_error: block.is_error === true,
        content: normalizeContent(block.content, ctx),
      });
    } else {
      const rest: Record<string, unknown> = {};
      for (const key of Object.keys(block).sort()) {
        if (key === 'type' || key === 'uuid' || key === 'parentUuid' || key === 'timestamp') continue;
        if (block[key] === undefined) continue;
        rest[key] = block[key];
      }
      blocks.push({ t: typeof type === 'string' ? type : 'unknown', ...(canonicalValue(rest) as object) });
    }
  }
  return blocks;
}

/** Canonical content row, or null when the row is not conversation content. */
export function normalizeForkContentRow(
  row: Record<string, unknown>,
  ctx: NormalizeContext = newContext(),
): Record<string, unknown> | null {
  const type = row.type;
  if (row.isSidechain === true) return null;
  if (type === 'attachment') {
    return {
      type: 'attachment',
      attachment: canonicalJson(row.attachment ?? null),
      rendered: canonicalJson(row.rendered ?? null),
    };
  }
  if (type !== 'user' && type !== 'assistant') return null;
  const message = row.message as Record<string, unknown> | undefined;
  const role = typeof message?.role === 'string' ? message.role : type;
  const out: Record<string, unknown> = { type, role };
  if (row.isMeta === true) out.isMeta = true;
  out.content = normalizeContent(message?.content, ctx);
  return out;
}

/** Parse the file bytes into valid raw rows with their byte end offsets. */
export function readForkRows(buffer: Buffer): ForkRawRow[] {
  const rows: ForkRawRow[] = [];
  const total = buffer.length;
  let start = 0;
  let lineIndex = 0;
  while (start <= total) {
    if (start === total) break;
    const newline = buffer.indexOf(0x0a, start);
    const lineEnd = newline < 0 ? total : newline;
    const endOffset = newline < 0 ? total : newline + 1;
    const text = buffer.toString('utf8', start, lineEnd);
    if (text.trim()) {
      try {
        const value: unknown = JSON.parse(text);
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          rows.push({ line: lineIndex, endOffset, row: value as Record<string, unknown> });
          lineIndex += 1;
        }
      } catch {
        // invalid line: not a valid raw row
      }
    }
    if (newline < 0) break;
    start = newline + 1;
  }
  return rows;
}

/**
 * Normalize content rows in file order and hash the canonical line stream.
 * `upToLine` (inclusive valid-row index) bounds prefix summaries.
 */
export function summarizeForkContent(rows: readonly ForkRawRow[], upToLine?: number): ForkContentSummary {
  forkContentHashCalls += 1;
  const ctx = newContext();
  const hash = createHash('sha256');
  let rowCount = 0;
  for (const entry of rows) {
    if (upToLine !== undefined && entry.line > upToLine) break;
    const canonical = normalizeForkContentRow(entry.row, ctx);
    if (!canonical) continue;
    hash.update(`${JSON.stringify(canonical)}\n`, 'utf8');
    rowCount += 1;
  }
  return { digest: hash.digest('hex'), rowCount };
}

/** SHA-256 of the raw source bytes `[0, endOffset)`. */
export function hashRawPrefix(buffer: Buffer, endOffset: number): string {
  forkContentHashCalls += 1;
  const end = Math.max(0, Math.min(buffer.length, endOffset));
  return createHash('sha256').update(buffer.subarray(0, end)).digest('hex');
}

/** SHA-256 of the entire raw source bytes. */
export function hashRawFull(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

/** Canonical content-only summary of a whole file (used for fork verification). */
export function summarizeForkFile(buffer: Buffer): ForkContentSummary {
  return summarizeForkContent(readForkRows(buffer));
}
