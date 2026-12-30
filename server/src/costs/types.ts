/**
 * The unified usage facts the cost service aggregates.
 *
 * A *source* (a harness: Claude Code today) parses its own transcript format
 * into these facts. The aggregator and the pricing engine know nothing about a
 * harness's files, paths or row schema: adding one means writing an adapter,
 * not touching the core.
 *
 * Two axes are kept apart on purpose:
 *   - `source`   — who produced the call (claude-code, later chat, other CLIs, …);
 *   - `provider` — whose tariff bills it. It is not on the event: the pricing
 *     layer resolves it from the recorded model id and the user's routes, so a
 *     price-table update reprices history without a re-scan.
 */

export interface UsageTokens {
  input: number;
  output: number;
  cacheRead: number;
  /** 5-minute cache writes. */
  cacheWrite: number;
  /** 1-hour cache writes, priced separately by Anthropic. */
  cacheWrite1h: number;
}

export interface UsageEvent {
  /**
   * Unique inside its source, already namespaced by kind (`id:`, `req:`,
   * `uuid:`, `row:`). The namespace matters: a message id and a request id can
   * carry the same string and are still two facts about two calls.
   */
  id: string;
  /** The adapter id: 'claude-code' today. */
  source: string;
  conversationId: string;
  /**
   * The row's own timestamp, untouched (an old row may carry an offset; the
   * aggregator compares these strings as written). `null` rows stay out of the
   * time buckets, exactly as before.
   */
  occurredAt: string | null;
  user: boolean;
  assistant: boolean;
  /** The model id as recorded, provider prefix included; null for non-assistant rows. */
  model: string | null;
  tokens: UsageTokens;
  /** Names of the assistant row's `tool_use` blocks. */
  tools: string[];
  /**
   * The source marks a row it knows is already inside an authoritative
   * cost-state. The aggregator also marks a subagent row covered when it falls
   * inside the parent conversation's `coveredUntil`. It is a row-position
   * fact, not a general time range: converting source-marked rows to a
   * timestamp comparison would move boundaries.
   */
  covered: boolean;
  /**
   * Set for a row from a subagent transcript. The aggregator uses it to apply
   * the parent conversation's `coveredUntil` to these rows.
   */
  subagent: boolean;
}

/**
 * A session/model budget the provider reported itself (Claude Code's
 * `cost-state`). Anthropic figures are official; another provider's entry is
 * the agent's fallback rate and is repriced from the covered rows.
 */
export interface SessionCostFact {
  source: string;
  conversationId: string;
  /** One process start is one bucket; duplicate `(source, startTime)` is a fork copy. */
  startTime: number;
  totalUsd: number;
  models: Record<string, { model: string; tokens: UsageTokens; reportedUsd: number }>;
}

export interface ConversationFact {
  source: string;
  id: string;
  title: string;
  /** The project directory this conversation belongs to; null when never recorded. */
  projectPath: string | null;
  /** The fallback project label (Claude Code's encoded folder name) when there is no path. */
  projectDir: string;
  /** True when an explicit runtime relocation row supplied `projectPath`. */
  projectRelocated?: boolean;
  /** Earlier than any event: rows dropped as non-conversational still extend it. */
  firstAt: string | null;
  lastAt: string | null;
  subagent: boolean;
  /**
   * The moment of this file's last cost-state, or null when it had none. A
   * bucket with no rows of its own is placed at `firstFile.coveredUntil ??
   * conversation.lastAt ?? conversation.firstAt` — the first file may be a
   * subagent transcript, and its own `lastAt` is *not* the session's last
   * moment, so the aggregator needs the two apart.
   */
  coveredUntil: string | null;
  /**
   * True when any file of the conversation carried a cost-state, even one that
   * was later discarded as a fork copy. Such a session reports zero rather
   * than falling back to the price table.
   */
  hasCostState: boolean;
  /**
   * True when `title` came from a custom/ai title rather than the first user
   * message. An append may then replace an older fallback title.
   */
  titleExplicit?: boolean;
}

export interface SourceBatch {
  /**
   * One file's facts. The core assumes one `ConversationFact` per file when it
   * has to fall back to counting files for `scannedFiles`.
   */
  events: UsageEvent[];
  sessionCosts: SessionCostFact[];
  conversations: ConversationFact[];
  /**
   * True when this batch starts at the stored byte offset and its facts are an
   * append to the existing ones. False/absent means it replaces the file.
   */
  resumed?: boolean;
  /**
   * Byte offset up to the last complete row parsed. A trailing half-written
   * line is left before this point and retried after the file grows.
   */
  consumedBytes?: number;
  /** Hash of the file's stable prefix, used to detect a rewrite before resuming. */
  prefixHash?: string;
  /**
   * Number of events at the start of the file known to be inside a cost-state.
   * Older events can become covered by a cost-state appended later.
   */
  coveredEvents?: number;
}

/** Where to resume a file whose leading bytes were already parsed. */
export interface ParseOptions {
  /** Byte offset of the first unread row. */
  startOffset?: number;
  /** Absolute row index of the first event in this batch. */
  eventBase?: number;
  /** The prefix hash stored with the checkpoint; a mismatch falls back to a full scan. */
  expectedPrefixHash?: string;
}

export interface SourceFileRef {
  path: string;
  mtimeMs: number;
  size: number;
  /** Inode as a string; a number would lose precision above 2^53. */
  ino?: string;
  ctimeMs?: number;
  /** Path-derived hint, used to group a conversation before it is parsed. */
  conversationId?: string;
  /** How the bytes are packed; the reader still verifies the file name/magic. */
  format?: 'plain' | 'zstd' | 'gzip';
}

/**
 * One discovery pass. `complete` is false when a directory or stat failed for
 * a reason other than ENOENT: the caller may then add or update facts, but
 * must not treat an absent path as deleted.
 */
export interface SourceDiscovery {
  files: SourceFileRef[];
  complete: boolean;
  /**
   * Files that exist but cannot be read: a permission error or a damaged
   * archive. They are not facts, but the caller surfaces them as coverage so
   * the page can say part of a source is missing instead of silently omitting
   * it.
   */
  unreadable?: { path: string; reason: 'permission' | 'format' | 'corrupt' }[];
  /**
   * File names (basename) a source still keeps but can no longer parse at all.
   * The files are absent from `files`, yet the thread exists: the caller must
   * not delete its facts as if the user had removed it. Name-based, not
   * id-based: a compressed child rollout's facts are keyed by its parent, so
   * the id in the ledger and the id in the file name are allowed to differ.
   */
  retainedFileNames?: string[];
}

/**
 * How a source's files behave on disk. A line source only appends, so a suffix
 * can be resumed by byte offset. A whole source rewrites its file (or packs
 * it), so any change means reading the whole file again.
 */
type SourceReading = 'line' | 'whole';

/**
 * What a source can report. The UI reads this instead of naming a runtime:
 * a new harness that only knows tokens must still render correctly.
 */
interface UsageCapabilities {
  /** `reported`: the runtime states a cost; `estimated`: tokens priced by the table. */
  billing: 'reported' | 'estimated' | 'mixed';
  cache: { read: boolean; write: 'none' | '5m' | '5m+1h' };
  /** Whether the source produces user/assistant message facts. */
  messages: boolean;
  subagents: boolean;
}

/**
 * A scan-type usage source. `discover` lists every file it owns (not just the
 * ones inside a period: the core needs the full list to notice deletions) and
 * must be cheap; `parseFile` does the real work and may run in a worker.
 *
 * A runtime source (chat, a side question) will write facts to a ledger
 * instead; this interface only describes the scan side for now.
 */
export interface UsageSource {
  id: string;
  label: string;
  /**
   * Bumped by the adapter whenever its projection changes. Only this source's
   * stored files are reparsed; a global version would invalidate every harness
   * for one adapter's change.
   */
  schemaVersion: number;
  reading: SourceReading;
  capabilities: UsageCapabilities;
  discover(): SourceDiscovery;
  /** `null` means the file could not be read; the core keeps the previous facts. */
  parseFile(file: SourceFileRef, options?: ParseOptions): Promise<SourceBatch | null>;
}
