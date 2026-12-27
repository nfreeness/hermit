import { statSync } from 'node:fs';
import type { SubagentInfo, SubagentStatus, SubagentTerminalReason } from '@hermit/protocol';
import type { SubagentProvider, SubagentReadContext } from '../agent/subagents.js';
import { readRolloutHeader, readRolloutHeaderAsync, readRolloutRows, type RolloutRow } from './rollout/io.js';
import { parentThreadIdOf } from './rollout/meta.js';
import { findRolloutFile } from './rollout/io.js';
import { codexTranscriptFile } from './rollout/scan.js';
import { readCodexRollout } from './rollout/view.js';

/**
 * Codex subagents as the shared subagent contract sees them.
 *
 * A subagent is a child thread. The parent's rollout records it in
 * `SubAgentActivity` / `CollabAgentToolCall` items; the child thread has its
 * own rollout file, whose `session_meta` carries `parent_thread_id`,
 * `agent_path`, the nickname and role, and whose `token_count` rows carry its
 * usage. That is the whole source: no app-server request and no internal
 * database schema is needed, so a completed external session reads the same
 * way as one Hermit just ran.
 *
 * Fields the rollouts do not carry stay empty: a child whose rollout is missing
 * or cannot be read (a damaged archive, or one above the detail read's
 * synchronous ceiling) is reported as `transcriptMissing`, never with an
 * invented transcript or token count.
 */

type Dict = Record<string, unknown>;

function rec(value: unknown): Dict | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Dict) : null;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function arr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** Text from a rollout content value (`input_text` / `output_text` / plain). */
function contentText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  const parts: string[] = [];
  for (const raw of value) {
    if (typeof raw === 'string') {
      parts.push(raw);
      continue;
    }
    const block = rec(raw);
    if (!block) continue;
    const text = str(block.text) ?? str(block.content);
    if (text) parts.push(text);
  }
  return parts.join('\n');
}

/** One line, collapsed, for a list label; the full prompt stays in the detail. */
function label(text: string | null | undefined): string {
  if (!text) return '';
  const line =
    text
      .trim()
      .split('\n')
      .find((value) => value.trim()) ?? '';
  const collapsed = line.replace(/\s+/g, ' ').trim();
  return collapsed.length <= 160 ? collapsed : `${collapsed.slice(0, 160).trimEnd()}…`;
}

/* --------------------------- parent activity ----------------------------- */

type ActivityKind = 'started' | 'interacted' | 'interrupted' | 'completed';

interface ChildActivity {
  agentId: string;
  firstAt: string | null;
  lastAt: string | null;
  kind: ActivityKind | null;
  /** When the last activity kind was written, to compare with collab state. */
  kindAt: string | null;
  agentPath: string | null;
  collabStatus: string | null;
  collabAt: string | null;
}

function activityKind(value: string | null): ActivityKind | null {
  switch (value?.toLowerCase()) {
    case 'started':
    case 'interacted':
    case 'interrupted':
    case 'completed':
      return value.toLowerCase() as ActivityKind;
    default:
      return null;
  }
}

/**
 * The items folded out of one rollout row. Newer rollouts write them as
 * `event_msg/item_completed`; a raw `response_item` carries the same item
 * shape. Only the two collaboration types matter here.
 */
function collaborationItems(row: RolloutRow): Dict[] {
  const payload = rec(row.payload);
  if (!payload) return [];
  if (str(row.type) === 'event_msg' && str(payload.type) === 'item_completed') {
    const item = rec(payload.item);
    return item ? [item] : [];
  }
  if (str(row.type) === 'response_item') return [payload];
  return [];
}

function updateChild(byId: Map<string, ChildActivity>, agentId: string, timestamp: string | null): ChildActivity {
  let entry = byId.get(agentId);
  if (!entry) {
    entry = {
      agentId,
      firstAt: timestamp,
      lastAt: timestamp,
      kind: null,
      kindAt: null,
      agentPath: null,
      collabStatus: null,
      collabAt: null,
    };
    byId.set(agentId, entry);
  }
  if (timestamp) {
    if (!entry.firstAt || timestamp < entry.firstAt) entry.firstAt = timestamp;
    if (!entry.lastAt || timestamp > entry.lastAt) entry.lastAt = timestamp;
  }
  return entry;
}

const activityCache = new Map<string, { key: string; byId: Map<string, ChildActivity> }>();
const ACTIVITY_LIMIT = 32;

function parentActivities(file: string): Map<string, ChildActivity> {
  const key = fileKey(file);
  const cached = activityCache.get(file);
  if (cached && cached.key === key) {
    activityCache.delete(file);
    activityCache.set(file, cached);
    return cached.byId;
  }

  const byId = new Map<string, ChildActivity>();
  let read;
  try {
    read = readRolloutRows(file);
  } catch {
    return byId;
  }
  for (const row of read.rows) {
    const timestamp = str(row.timestamp);
    for (const item of collaborationItems(row)) {
      const type = str(item.type)?.toLowerCase();
      if (type === 'subagentactivity') {
        const agentId = str(item.agentThreadId) ?? str(item.agent_thread_id);
        if (!agentId) continue;
        const entry = updateChild(byId, agentId, timestamp);
        const kind = activityKind(str(item.kind));
        if (kind) {
          entry.kind = kind;
          entry.kindAt = timestamp;
        }
        entry.agentPath = str(item.agentPath) ?? str(item.agent_path) ?? entry.agentPath;
        continue;
      }
      if (type !== 'collabagenttoolcall') continue;
      const receivers = [
        ...arr(item.receiverThreadIds ?? item.receiver_thread_ids)
          .map((value) => str(value))
          .filter((value): value is string => Boolean(value)),
      ];
      const states = rec(item.agentsStates ?? item.agents_states);
      for (const agentId of Object.keys(states ?? {})) {
        if (!receivers.includes(agentId)) receivers.push(agentId);
      }
      for (const agentId of receivers) {
        const entry = updateChild(byId, agentId, timestamp);
        const state = rec(states?.[agentId]);
        const status = str(state?.status);
        const newer = timestamp !== null && (entry.collabAt === null || timestamp >= entry.collabAt);
        if (status && (newer || (timestamp === null && entry.collabAt === null))) {
          entry.collabStatus = status;
          entry.collabAt = timestamp;
        }
      }
    }
  }

  activityCache.set(file, { key, byId });
  while (activityCache.size > ACTIVITY_LIMIT) {
    const first = activityCache.keys().next().value;
    if (first === undefined) break;
    activityCache.delete(first);
  }
  return byId;
}

/* ----------------------------- child facts ------------------------------- */

interface ChildFacts {
  key: string;
  file: string | null;
  startedAt: string | null;
  endedAt: string | null;
  nickname: string | null;
  role: string | null;
  agentPath: string | null;
  firstUserText: string | null;
  messageCount: number;
  toolUses: number;
  tokens: number | null;
  /** The child's newest turn ended with `task_complete`. */
  turnEnded: boolean;
  /**
   * The child's newest turn ended with `turn_aborted` (an interrupt from the
   * owning process, the model's `interrupt_agent`, or a cut). A turn the
   * runtime aborted never writes `task_complete`, so without this the child
   * would keep being reported as running.
   */
  turnAborted: boolean;
}

const TOOL_ITEM_TYPES = new Set([
  'commandexecution',
  'filechange',
  'mcptoolcall',
  'dynamictoolcall',
  'collabagenttoolcall',
  'subagentactivity',
  'websearch',
  'imageview',
  'sleep',
  'imagegeneration',
]);
const TOOL_RESPONSE_TYPES = new Set(['function_call', 'custom_tool_call', 'local_shell_call']);

const factsCache = new Map<string, ChildFacts>();
const FACTS_LIMIT = 64;

function childFacts(agentId: string): ChildFacts | null {
  let file: string | null;
  try {
    file = codexTranscriptFile(agentId);
  } catch {
    file = null;
  }
  if (!file) return null;
  const key = fileKey(file);
  const cached = factsCache.get(file);
  if (cached && cached.key === key) return cached;

  const facts: ChildFacts = {
    key,
    file,
    startedAt: null,
    endedAt: null,
    nickname: null,
    role: null,
    agentPath: null,
    firstUserText: null,
    messageCount: 0,
    toolUses: 0,
    tokens: null,
    turnEnded: false,
    turnAborted: false,
  };
  let read;
  try {
    read = readRolloutRows(file);
  } catch {
    return null;
  }

  for (const row of read.rows) {
    const timestamp = str(row.timestamp);
    if (timestamp) {
      if (!facts.startedAt || timestamp < facts.startedAt) facts.startedAt = timestamp;
      if (!facts.endedAt || timestamp > facts.endedAt) facts.endedAt = timestamp;
    }
    const payload = rec(row.payload);
    if (!payload) continue;
    const type = str(row.type);
    if (type === 'session_meta') {
      facts.nickname = str(payload.agent_nickname) ?? facts.nickname;
      facts.role = str(payload.agent_role) ?? facts.role;
      facts.agentPath = str(payload.agent_path) ?? facts.agentPath;
      continue;
    }
    if (type === 'token_usage_record') {
      const tokens = usageTokens(rec(payload.usage));
      if (tokens !== null) facts.tokens = (facts.tokens ?? 0) + tokens;
      continue;
    }
    if (type === 'event_msg') {
      const event = str(payload.type);
      if (event === 'task_started') {
        facts.turnEnded = false;
        facts.turnAborted = false;
        continue;
      }
      if (event === 'task_complete') {
        facts.turnEnded = true;
        facts.turnAborted = false;
        continue;
      }
      if (event === 'turn_aborted') {
        facts.turnEnded = false;
        facts.turnAborted = true;
        continue;
      }
      if (event === 'token_count') {
        const total = rec(rec(payload.info)?.total_token_usage);
        const tokens = number(total?.total_tokens);
        if (tokens !== null) facts.tokens = tokens;
        continue;
      }
      if (event !== 'item_completed') continue;
      const item = rec(payload.item);
      if (item) noteItem(facts, item);
      continue;
    }
    if (type === 'response_item') noteResponseItem(facts, payload);
  }

  factsCache.set(file, facts);
  while (factsCache.size > FACTS_LIMIT) {
    const first = factsCache.keys().next().value;
    if (first === undefined) break;
    factsCache.delete(first);
  }
  return facts;
}

function number(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** `input + output` for an incremental token row; cached input is a subset. */
function usageTokens(usage: Dict | null): number | null {
  if (!usage) return null;
  const input = number(usage.input_tokens) ?? 0;
  const output = number(usage.output_tokens) ?? 0;
  return input + output > 0 ? input + output : null;
}

function noteUserText(facts: ChildFacts, text: string): void {
  // Injected context is not a message the parent sent the child; the fold
  // that builds the transcript applies the same rule.
  if (isInjectedText(text)) return;
  facts.messageCount += 1;
  if (facts.firstUserText === null && text.trim()) facts.firstUserText = text;
}

function noteItem(facts: ChildFacts, item: Dict): void {
  const type = str(item.type)?.toLowerCase() ?? '';
  if (type === 'usermessage') {
    noteUserText(facts, contentText(item.content ?? item.message ?? item.text));
    return;
  }
  if (type === 'agentmessage') {
    facts.messageCount += 1;
    return;
  }
  if (TOOL_ITEM_TYPES.has(type)) facts.toolUses += 1;
}

function noteResponseItem(facts: ChildFacts, payload: Dict): void {
  const type = str(payload.type) ?? '';
  if (type === 'message') {
    const role = str(payload.role);
    if (role === 'user') noteUserText(facts, contentText(payload.content ?? payload.text));
    else if (role === 'assistant') facts.messageCount += 1;
    return;
  }
  if (TOOL_RESPONSE_TYPES.has(type)) facts.toolUses += 1;
}

/**
 * The instructions a runtime injects at thread start are context, not the
 * task the parent gave the agent. The parent rollout's own prompt is not
 * stored on the child, so a child whose first row is injected context gets no
 * description rather than a misleading one.
 */
function isInjectedText(text: string): boolean {
  const trimmed = text.trimStart();
  if (trimmed.startsWith('<environment_context>')) return true;
  if (trimmed.startsWith('<user_instructions>')) return true;
  if (trimmed.startsWith('<permissions instructions>')) return true;
  if (trimmed.startsWith('<turn_aborted>')) return true;
  if (trimmed.startsWith('# AGENTS.md instructions')) return true;
  return /^<[a-z][a-z0-9_ -]* instructions>/i.test(trimmed);
}

/* -------------------------------- status --------------------------------- */

interface StatusState {
  status: SubagentStatus;
  terminalReason?: SubagentTerminalReason;
}

function isOwned(startedAt: string | null, ownerStartedAt: string | null): boolean {
  if (!ownerStartedAt || !startedAt) return false;
  const start = Date.parse(startedAt);
  const owner = Date.parse(ownerStartedAt);
  return Number.isFinite(start) && Number.isFinite(owner) && start >= owner;
}

function collabState(status: string | null): StatusState | null {
  switch (status?.toLowerCase()) {
    case 'completed':
      return { status: 'completed', terminalReason: 'completed' };
    case 'errored':
      return { status: 'failed', terminalReason: 'failed' };
    case 'interrupted':
      return { status: 'stopped', terminalReason: 'interrupted' };
    case 'shutdown':
      return { status: 'stopped', terminalReason: 'stopped' };
    default:
      return null;
  }
}

/**
 * The parent's own activity is the strongest end evidence: `completed` and
 * `interrupted` are written when the child thread stops. A stale collab tool
 * status only fills a missing activity, and the child's last `task_complete`
 * covers a parent rollout that lost its tail. Anything else is `running` only
 * while the run that owns the parent started before the child; without that
 * owner the honest answer is `unknown`.
 */
function statusFor(activity: ChildActivity, facts: ChildFacts | null, ownerStartedAt: string | null): StatusState {
  if (activity.kind === 'completed') return { status: 'completed', terminalReason: 'completed' };
  if (activity.kind === 'interrupted') return { status: 'stopped', terminalReason: 'interrupted' };

  const collab = collabState(activity.collabStatus);
  if (collab && (!activity.kindAt || !activity.collabAt || activity.collabAt >= activity.kindAt)) {
    return collab;
  }
  // An interrupted turn is a terminal event like `task_complete`: the child
  // stopped, it did not fail to start.
  if (facts?.turnAborted) return { status: 'stopped', terminalReason: 'interrupted' };
  if (facts?.turnEnded) return { status: 'completed', terminalReason: 'completed' };

  const startedAt = facts?.startedAt ?? activity.firstAt;
  return isOwned(startedAt, ownerStartedAt) ? { status: 'running' } : { status: 'unknown', terminalReason: 'unknown' };
}

/* ------------------------------- provider -------------------------------- */

function infoFor(
  sessionId: string,
  activity: ChildActivity,
  facts: ChildFacts | null,
  context: SubagentReadContext,
): SubagentInfo {
  const state = statusFor(activity, facts, context.ownerStartedAt ?? null);
  const startedAt = facts?.startedAt ?? activity.firstAt;
  // A running child has no end yet; a settled one falls back to the parent's
  // last activity when its own rollout is gone.
  const endedAt = facts?.endedAt ?? (state.status === 'running' ? null : activity.lastAt);
  let durationMs: number | null = null;
  if (startedAt && endedAt) {
    const delta = Date.parse(endedAt) - Date.parse(startedAt);
    if (Number.isFinite(delta) && delta >= 0) durationMs = delta;
  }
  return {
    agentId: activity.agentId,
    sessionId,
    description: label(facts?.firstUserText) || activity.agentPath || facts?.nickname || '',
    agentType: facts?.role ?? 'Agent',
    status: state.status,
    ...(state.terminalReason ? { terminalReason: state.terminalReason } : {}),
    startedAt,
    endedAt,
    durationMs,
    messageCount: facts?.messageCount ?? 0,
    toolUses: facts?.toolUses ?? 0,
    tokens: facts?.tokens ?? null,
    ...(facts?.file ? {} : { transcriptMissing: true }),
  };
}

function sorted(infos: SubagentInfo[]): SubagentInfo[] {
  infos.sort((a, b) => {
    const at = a.startedAt ?? a.endedAt ?? '';
    const bt = b.startedAt ?? b.endedAt ?? '';
    if (at !== bt) return bt.localeCompare(at);
    return a.agentId.localeCompare(b.agentId);
  });
  return infos;
}

/* ---------------------------- change routing ----------------------------- */

const parentCache = new Map<string, string | null>();
const rootCache = new Map<string, string>();
const PARENT_LIMIT = 512;

function cacheSet<T>(cache: Map<string, T>, key: string, value: T, limit: number): void {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > limit) {
    const first = cache.keys().next().value;
    if (first === undefined) break;
    cache.delete(first);
  }
}

/** The immediate parent recorded in a thread's `session_meta`, if any. */
function parentOfThread(
  threadId: string,
  file?: string | null,
  options: { allowSyncLookup?: boolean } = {},
): string | null {
  if (parentCache.has(threadId)) return parentCache.get(threadId) ?? null;
  // Cost parsing runs in its own worker with no session index; only that
  // worker opts into the synchronous tree lookup for a missing parent file.
  const path = file ?? codexTranscriptFile(threadId) ?? (options.allowSyncLookup ? findRolloutFile(threadId) : null);
  if (!path) return null;
  const header = readRolloutHeader(path);
  if (!header) {
    // The header is not on disk yet (or is too large to be one JSON row); the
    // next write retries rather than caching a wrong "no parent".
    return null;
  }
  const parent = parentThreadIdOf(rec(header.payload));
  cacheSet(parentCache, threadId, parent, PARENT_LIMIT);
  return parent;
}

async function parentOfThreadAsync(threadId: string, file?: string | null): Promise<string | null> {
  if (parentCache.has(threadId)) return parentCache.get(threadId) ?? null;
  const path = file ?? codexTranscriptFile(threadId);
  if (!path) return null;
  const header = await readRolloutHeaderAsync(path);
  if (!header) return null;
  const parent = parentThreadIdOf(rec(header.payload));
  cacheSet(parentCache, threadId, parent, PARENT_LIMIT);
  return parent;
}

export const codexSubagents: SubagentProvider = {
  list(sessionId, context = {}) {
    const parentFile = codexTranscriptFile(sessionId);
    if (!parentFile) return [];
    const infos: SubagentInfo[] = [];
    for (const activity of parentActivities(parentFile).values()) {
      infos.push(infoFor(sessionId, activity, childFacts(activity.agentId), context));
    }
    return sorted(infos);
  },

  detail(sessionId, agentId, context = {}) {
    const parentFile = codexTranscriptFile(sessionId);
    if (!parentFile) return null;
    const activity = parentActivities(parentFile).get(agentId);
    if (!activity) return null;
    const facts = childFacts(agentId);
    const info = infoFor(sessionId, activity, facts, context);
    if (!facts?.file) return { info, items: [], turns: [] };
    const parsed = readCodexRollout(facts.file, agentId);
    if (!parsed) return { info, items: [], turns: [] };
    return { info, items: parsed.items, turns: parsed.turns };
  },

  ownerOf(threadId, file, options = {}) {
    const cached = rootCache.get(threadId);
    if (cached) return cached;
    let current = threadId;
    let currentFile = file ?? null;
    for (let depth = 0; depth < 16; depth += 1) {
      const parent = parentOfThread(current, currentFile, options);
      if (!parent) {
        if (depth === 0) return null;
        cacheSet(rootCache, threadId, current, PARENT_LIMIT);
        return current;
      }
      current = parent;
      currentFile = null;
    }
    cacheSet(rootCache, threadId, current, PARENT_LIMIT);
    return current;
  },

  async ownerOfAsync(threadId, file) {
    const cached = rootCache.get(threadId);
    if (cached) return cached;
    let current = threadId;
    let currentFile = file ?? null;
    for (let depth = 0; depth < 16; depth += 1) {
      const parent = await parentOfThreadAsync(current, currentFile);
      if (!parent) {
        if (depth === 0) return null;
        cacheSet(rootCache, threadId, current, PARENT_LIMIT);
        return current;
      }
      current = parent;
      currentFile = null;
    }
    cacheSet(rootCache, threadId, current, PARENT_LIMIT);
    return current;
  },
};

/** Rollout size identity for the two read caches above. */
function fileKey(file: string): string {
  try {
    const stat = statSync(file);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return 'missing';
  }
}
