import { closeSync, existsSync, openSync, readdirSync, statSync } from 'node:fs';
import {
  open as openAsync,
  readdir as readdirAsync,
  readFile as readFileAsync,
  stat as statAsync,
} from 'node:fs/promises';
import path from 'node:path';
import type { SubagentDetail, SubagentInfo, SubagentStatus, SubagentTerminalReason } from '@hermit/protocol';
import { parseTaskNotifications } from './parser.js';
import { readJson } from '../config.js';
import { parseSessionFile, sessionFilePath } from './store.js';
import {
  MAX_INDEX_LINE_BYTES,
  TranscriptChangedError,
  preservesSnapshotPrefix,
  snapshotFd,
  snapshotFileHandle,
  streamFdLinesAsync,
  streamFdLinesSync,
  type FdSnapshot,
} from '../transcript/read.js';

/** No live run reports tasks for this session: history or an external writer. */
const NO_LIVE_AGENTS: ReadonlySet<string> = new Set();

interface SubagentMeta {
  agentType?: unknown;
  description?: unknown;
  toolUseId?: unknown;
  finished?: unknown;
  stoppedByUser?: unknown;
  spawnDepth?: unknown;
}

interface ForkedSkill {
  skillName: string;
}

interface Aggregate {
  key: string;
  info: Omit<
    SubagentInfo,
    'agentId' | 'sessionId' | 'description' | 'agentType' | 'status' | 'terminalReason' | 'toolUseId'
  >;
  /** Last `task_status` attachment, the CLI's own progress marker. */
  lastStatus: string | null;
  /**
   * The task that attachment belongs to. A subagent transcript also carries
   * its children's `task_status`; only one naming this agent is its own.
   */
  lastStatusTaskId: string | null;
  /** Tool calls whose result never arrived. */
  openTools: number;
  /** The newest conversation row, which says how far the agent got. */
  lastRow: 'assistant' | 'user' | null;
  /** That row was an assistant reply with text, so the answer was written. */
  answered: boolean;
  /**
   * The newest row is the CLI's interrupt marker: this agent's turn was cut.
   * The marker has no tool result and no answer, so without it the shape looks
   * like a prompt still waiting — and a paused run keeps calling it running.
   */
  interrupted: boolean;
  /** When that marker was written, so a later resume supersedes it. */
  interruptedAt: string | null;
}

interface ParentResult {
  /** The tool that produced the result; a SendMessage result is not an end. */
  toolName: string;
  isError: boolean;
  text: string;
  /** When the result row was written. */
  at: string | null;
}

interface ParentTaskState {
  status: 'completed' | 'failed' | 'stopped';
  /**
   * When the terminal notification was written. Only timestamped rows become
   * evidence: a replayed request blob carries old notifications with no time,
   * and "when unknown" must not read as "newest".
   */
  endedAt: string;
}

/**
 * What the parent session recorded about the calls that spawned its agents.
 * The child transcript only says how far the agent got; the parent holds the
 * authoritative end: a foreground agent's tool result, or the task
 * notification for a background one.
 *
 * This is read from the whole transcript, not the active view: a compaction or
 * branch switch can hide the row that carried the result, and losing a result
 * would turn a settled agent back into a running or unknown one.
 */
interface ParentEvidence {
  results: Map<string, ParentResult>;
  byTool: Map<string, ParentTaskState>;
  byTask: Map<string, ParentTaskState>;
  /** Latest SendMessage resume acknowledgement, by agent id. */
  resumes: Map<string, string>;
}

const aggregateCache = new Map<string, Aggregate>();
const AGGREGATE_LIMIT = 64;

let afterReadHook: ((file: string, scope: 'aggregate' | 'parentScan') => void) | null = null;
/** Test hook: run after the streamed read and before the final snapshot check. */
export function __setSubagentReadHookForTests(
  hook: ((file: string, scope: 'aggregate' | 'parentScan') => void) | null,
): void {
  afterReadHook = hook;
}

function usageTokens(usage: Record<string, unknown> | undefined): number | null {
  if (!usage) return null;
  const fields = ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'output_tokens'];
  let total = 0;
  let found = false;
  for (const field of fields) {
    const value = usage[field];
    if (typeof value !== 'number' || !Number.isFinite(value)) continue;
    total += value;
    found = true;
  }
  return found ? total : null;
}

function emptyAggregate(key = ''): Aggregate {
  return {
    key,
    info: { startedAt: null, endedAt: null, durationMs: null, messageCount: 0, toolUses: 0, tokens: null },
    lastStatus: null,
    lastStatusTaskId: null,
    openTools: 0,
    lastRow: null,
    answered: false,
    interrupted: false,
    interruptedAt: null,
  };
}

function rememberAggregate(file: string, aggregate: Aggregate): Aggregate {
  aggregateCache.delete(file);
  aggregateCache.set(file, aggregate);
  while (aggregateCache.size > AGGREGATE_LIMIT) {
    const first = aggregateCache.keys().next().value;
    if (first === undefined) break;
    aggregateCache.delete(first);
  }
  return aggregate;
}

/** A cheap single pass over an agent transcript; no item allocation. */
function aggregateTranscript(file: string): Aggregate {
  // Preserve the old stat error for callers that treat a vanished file as an
  // error; read/open failures after this point fall back to an empty result.
  const stat = statSync(file);
  let fd = -1;
  try {
    try {
      fd = openSync(file, 'r');
    } catch {
      return rememberAggregate(file, emptyAggregate(`${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`));
    }
    for (let attempt = 0; ; attempt += 1) {
      let key = `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`;
      let beforeBig: FdSnapshot | null = null;
      try {
        beforeBig = snapshotFd(fd);
        key = `${beforeBig.mtimeNs}:${beforeBig.ctimeNs}:${beforeBig.size}`;
        const cached = aggregateCache.get(file);
        if (cached && cached.key === key) {
          aggregateCache.delete(file);
          aggregateCache.set(file, cached);
          return cached;
        }
        const size = Number(beforeBig.size);
        if (!Number.isSafeInteger(size) || size < 0) {
          throw new TranscriptChangedError('transcript size is not representable');
        }

        let startedAt: string | null = null;
        let endedAt: string | null = null;
        let messageCount = 0;
        let toolUses = 0;
        let tokens: number | null = null;
        let lastStatus: string | null = null;
        let lastStatusTaskId: string | null = null;
        let lastRow: 'assistant' | 'user' | null = null;
        let answered = false;
        let interrupted = false;
        let interruptedAt: string | null = null;
        const openTools = new Set<string>();

        const handleLine = (line: string): void => {
          if (!line.trim()) return;
          let row: Record<string, unknown>;
          try {
            row = JSON.parse(line) as Record<string, unknown>;
          } catch {
            return;
          }
          const timestamp = typeof row.timestamp === 'string' ? row.timestamp : null;
          if (timestamp) {
            if (!startedAt || timestamp < startedAt) startedAt = timestamp;
            if (!endedAt || timestamp > endedAt) endedAt = timestamp;
          }
          const attachment = row.attachment as Record<string, unknown> | undefined;
          if (attachment?.type === 'task_status' && typeof attachment.status === 'string') {
            lastStatus = attachment.status;
            const taskId = attachment.taskId ?? attachment.task_id;
            lastStatusTaskId = typeof taskId === 'string' && taskId ? taskId : null;
            return;
          }
          const type = row.type;
          if (type !== 'user' && type !== 'assistant') return;
          if (row.isMeta === true) return;
          const message = row.message as Record<string, unknown> | undefined;
          if (!message) return;
          messageCount++;
          const content = message.content;
          if (type === 'assistant') {
            lastRow = 'assistant';
            answered = false;
            interrupted = false;
            interruptedAt = null;
            if (Array.isArray(content)) {
              for (const block of content) {
                if (!block || typeof block !== 'object') continue;
                const entry = block as Record<string, unknown>;
                if (entry.type === 'tool_use') {
                  toolUses++;
                  if (typeof entry.id === 'string') openTools.add(entry.id);
                } else if (entry.type === 'text' && typeof entry.text === 'string' && entry.text.trim()) {
                  answered = true;
                }
              }
            }
            const usage = message.usage as Record<string, unknown> | undefined;
            const next = usageTokens(usage);
            if (next !== null) tokens = next;
          } else {
            lastRow = 'user';
            answered = false;
            // A cut turn writes this marker as a user row. It is an end, not a
            // prompt: the turn it replaced never got an answer. The row can be a
            // text block array or a bare string.
            interrupted = isInterruptMarker(content);
            interruptedAt = interrupted ? timestamp : null;
            // A tool result closes the call it answers; anything unanswered means the
            // agent was cut off mid-tool.
            if (Array.isArray(content)) {
              for (const block of content) {
                if (!block || typeof block !== 'object') continue;
                const entry = block as Record<string, unknown>;
                if (entry.type === 'tool_result' && typeof entry.tool_use_id === 'string') {
                  openTools.delete(entry.tool_use_id);
                }
              }
            }
          }
        };

        const stream = streamFdLinesSync({ fd, size, maxLineBytes: MAX_INDEX_LINE_BYTES }, handleLine);
        if (stream.bytesRead !== size) {
          throw new TranscriptChangedError('transcript ended before the snapshot size');
        }
        if (stream.skippedLongLines > 0) {
          console.warn('[transcript] 跳过长行', {
            file,
            scope: 'aggregateTranscript',
            skippedLongLines: stream.skippedLongLines,
          });
        }
        afterReadHook?.(file, 'aggregate');
        if (!preservesSnapshotPrefix(beforeBig, snapshotFd(fd))) {
          throw new TranscriptChangedError('transcript changed during agent aggregate');
        }

        let durationMs: number | null = null;
        if (startedAt && endedAt) {
          const delta = Date.parse(endedAt) - Date.parse(startedAt);
          if (Number.isFinite(delta) && delta >= 0) durationMs = delta;
        }
        const aggregate: Aggregate = {
          key,
          info: { startedAt, endedAt, durationMs, messageCount, toolUses, tokens },
          lastStatus,
          lastStatusTaskId,
          openTools: openTools.size,
          lastRow,
          answered,
          interrupted,
          interruptedAt,
        };
        return rememberAggregate(file, aggregate);
      } catch (error) {
        if (error instanceof TranscriptChangedError) {
          if (attempt === 0) continue;
          return emptyAggregate();
        }
        return rememberAggregate(file, emptyAggregate(key));
      }
    }
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        /* the descriptor is already gone */
      }
    }
  }
}

let parentFileResolver: ((sessionId: string) => string | null) | null = null;

/**
 * Worker-side override: a transcript job knows the exact parent file from the
 * read-model projection, while the worker process has no snapshot of its own.
 * Passthrough on the main thread. The resolver must answer synchronously.
 *
 * Caches below are keyed by the resolved file path and validated against the
 * file's snapshot (mtime/ctime/size), so swapping the resolver for another job
 * does not invalidate entries and repeated worker requests hit them.
 */
export function setSubagentParentFileResolver(resolver: ((sessionId: string) => string | null) | null): void {
  parentFileResolver = resolver;
}

function parentTranscriptFile(sessionId: string): string | null {
  return parentFileResolver ? parentFileResolver(sessionId) : sessionFilePath(sessionId);
}

function subagentsDir(sessionId: string): string | null {
  const transcript = parentTranscriptFile(sessionId);
  if (!transcript) return null;
  return path.join(path.dirname(transcript), sessionId, 'subagents');
}

function readMeta(file: string): SubagentMeta {
  return readJson<SubagentMeta | null>(file, null) ?? {};
}

function readForkedSkill(file: string): ForkedSkill | null {
  const value = readJson<ForkedSkill | null>(file, null);
  return value && typeof value.skillName === 'string' && value.skillName ? { skillName: value.skillName } : null;
}

interface StatusState {
  status: SubagentStatus;
  terminalReason?: SubagentTerminalReason;
}

/**
 * A tool result that only says the work started. The child transcript has no
 * end yet; the parent's task notification does. Treating the ack as a final
 * answer would show a running agent as completed.
 */
const LAUNCH_ACK_PREFIXES = [
  'Async agent launched successfully',
  'Message queued for delivery',
  'Resuming agent',
  'Command running in background with ID:',
  'Command did not complete within its',
  'Command was manually backgrounded by user with ID:',
  'Monitor started (task',
];

const LAUNCH_ACK_MESSAGE_RE = /Async agent launched successfully|Message queued for delivery|Resuming agent/;

/** The JSON forms of the launch/resume receipts. */
function jsonAck(head: string): { success: boolean; message: string; resumed: boolean } | null {
  if (!head.startsWith('{')) return null;
  try {
    const value = JSON.parse(head) as Record<string, unknown>;
    return {
      success: value.success !== false,
      message: typeof value.message === 'string' ? value.message : '',
      resumed: typeof value.resumedAgentId === 'string' || value.status === 'async_launched',
    };
  } catch {
    return null;
  }
}

function isLaunchAck(text: string): boolean {
  const head = text.trimStart();
  const json = jsonAck(head);
  if (json) {
    if (!json.success) return false;
    return json.resumed || LAUNCH_ACK_MESSAGE_RE.test(json.message);
  }
  if (head.startsWith('Skill "')) {
    return head.includes(' launched (forked execution, running in the background)');
  }
  return LAUNCH_ACK_PREFIXES.some((prefix) => head.startsWith(prefix));
}

/**
 * A successful SendMessage says the agent was resumed or the message queued.
 * Either way the agent has work after the parent's last terminal record.
 */
function isResumeAck(text: string): boolean {
  const head = text.trimStart();
  const json = jsonAck(head);
  if (json) return json.success && (json.resumed || /Resuming|queued/.test(json.message));
  return head.startsWith('Resuming agent') || head.startsWith('Message queued for delivery');
}

function isInterrupted(text: string): boolean {
  const head = text.trimStart();
  if (head.startsWith('[Tool call interrupted:') || head.startsWith('[Request interrupted by user')) return true;
  // The CLI rejects a foreground call that the user stopped with the generic
  // "doesn't want to proceed" refusal, plus a correction only it writes when
  // the call was cut mid-flight. The plain refusal can also be a permission
  // denial, so only the corrected form is an interrupt.
  return text.includes('this call was stopped while running');
}

/**
 * The row's plain text when it is nothing but text; a row with an image or a
 * tool result is not the CLI's marker even if one block looks like it.
 */
function rowText(content: unknown): string | null {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content) || content.length === 0) return null;
  const texts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') return null;
    const entry = block as Record<string, unknown>;
    if (entry.type !== 'text' || typeof entry.text !== 'string') return null;
    texts.push(entry.text);
  }
  return texts.join('\n');
}

/** The CLI's row for a cut turn: it replaces a prompt and carries no answer. */
function isInterruptMarker(content: unknown): boolean {
  const text = rowText(content);
  return text !== null && /^\[Request interrupted by user(?: for tool use)?\]$/.test(text.trim());
}

/**
 * The run that spawned the agent bounds its life. An agent from an earlier
 * run is history even when the session has a new run right now.
 */
function isOwned(startedAt: string | null | undefined, ownerStartedAt: string | null): boolean {
  if (!ownerStartedAt || !startedAt) return false;
  const start = Date.parse(startedAt);
  const owner = Date.parse(ownerStartedAt);
  return Number.isFinite(start) && Number.isFinite(owner) && start >= owner;
}

function lastStatusState(last: string | null, owned: boolean): StatusState | null {
  if (last === 'failed' || last === 'error') return { status: 'failed', terminalReason: 'failed' };
  if (last === 'completed') return { status: 'completed', terminalReason: 'completed' };
  if (last === 'stopped' || last === 'killed') {
    return { status: 'stopped', terminalReason: 'stopped' };
  }
  if (last === 'running' || last === 'pending' || last === 'paused') {
    return owned ? { status: 'running' } : { status: 'unknown', terminalReason: 'unknown' };
  }
  return null;
}

function timeOf(value: string | null | undefined): number | null {
  if (!value) return null;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : null;
}

/** `later` happened after `earlier`; both must carry a real timestamp. */
function isLater(later: string | null | undefined, earlier: string | null | undefined): boolean {
  const laterAt = timeOf(later);
  const earlierAt = timeOf(earlier);
  return laterAt !== null && earlierAt !== null && laterAt > earlierAt;
}

/**
 * The newest terminal the parent recorded for this agent. A resume writes its
 * completion under the SendMessage's tool-use id, so neither map alone is the
 * whole story: the agent id names every notification for this agent, while the
 * launch call's tool-use id only names the first.
 */
function newestTerminal(
  parent: ParentEvidence | null,
  toolUseId: string | null,
  agentId: string,
): ParentTaskState | null {
  const candidates = [toolUseId ? parent?.byTool.get(toolUseId) : undefined, parent?.byTask.get(agentId)];
  let newest: ParentTaskState | null = null;
  for (const state of candidates) {
    if (!state) continue;
    if (!newest || isLater(state.endedAt, newest.endedAt)) newest = state;
  }
  return newest;
}

/**
 * How the agent ended, in falling order of authority:
 *
 * 0. the live run's task snapshot, when Hermit owns the session;
 * 1. the meta file's explicit stop;
 * 2. the parent's tool result for a foreground call (including the CLI's
 *    interrupted placeholder), unless a resume followed it;
 * 3. the parent's task notification for a background call, unless a resume or
 *    later child activity followed it;
 * 4. the child transcript's interrupt marker, when the parent recorded no
 *    terminal and no later resume reopened the agent;
 * 5. a resume acknowledgement — a run's terminal record never ends a newer run;
 * 6. `meta.finished`;
 * 7. a `task_status` attachment that names this agent (not a child's);
 * 8. the child transcript's shape.
 *
 * Only a run that owns the agent may turn 8 into `running`. With no live
 * owner the same shape is `unknown`, never a revived old agent or a claimed
 * interruption. `interrupted` is a claim, so it needs explicit evidence: a
 * parent result carrying the CLI's stopped-while-running correction, or the
 * child transcript's interrupt marker. A parent task notification outranks the
 * marker: the CLI settles a killed background task as `stopped`, and the marker
 * only explains why that task's turn was cut.
 */
function statusFor(
  meta: SubagentMeta,
  aggregate: Aggregate,
  agentId: string,
  parent: ParentEvidence | null,
  ownerStartedAt: string | null,
  liveAgentIds: ReadonlySet<string>,
): StatusState {
  // The live run's task set is the authority for what this process is running
  // now. The transcript can lag a resume, or still say stopped for an agent a
  // later SendMessage reopened; neither may hide live work.
  if (liveAgentIds.has(agentId)) return { status: 'running' };
  // The explicit stop is the strongest recorded end. It has no timestamp, and
  // the one real transcript with it ends there; stop-then-resume ordering is
  // left to the execution ledger rather than guessed from this flag.
  if (meta.stoppedByUser === true) {
    return { status: 'stopped', terminalReason: 'stopped' };
  }

  const resumedAt = parent?.resumes.get(agentId) ?? null;
  const lastChildAt = aggregate.info.endedAt;
  // A terminal record is history when a resume or newer child activity follows
  // it. Comparing against the child's last row also covers resumes this parent
  // never saw (another client resumed the agent).
  const superseded = (evidenceAt: string | null): boolean =>
    isLater(resumedAt, evidenceAt) || isLater(lastChildAt, evidenceAt);
  let staleTerminal = false;

  const toolUseId = typeof meta.toolUseId === 'string' && meta.toolUseId ? meta.toolUseId : null;
  const result = toolUseId ? parent?.results.get(toolUseId) : undefined;
  // A SendMessage result answers a message to an existing agent; it never says
  // how that agent ended, and a failed send does not fail the agent.
  if (result && result.toolName !== 'SendMessage' && !isLaunchAck(result.text)) {
    if (superseded(result.at)) {
      staleTerminal = true;
    } else if (isInterrupted(result.text)) {
      return { status: 'stopped', terminalReason: 'interrupted' };
    } else {
      return result.isError
        ? { status: 'failed', terminalReason: 'failed' }
        : { status: 'completed', terminalReason: 'completed' };
    }
  }

  const taskState = newestTerminal(parent, toolUseId, agentId);
  if (taskState) {
    if (superseded(taskState.endedAt)) staleTerminal = true;
    else return { status: taskState.status, terminalReason: taskState.status };
  }

  // The child transcript's own marker records that this agent's run was cut.
  // Ownership alone must not outvote it: a run paused on background work still
  // owns the session, so `lastRow === 'user'` below would call a cut agent
  // running for as long as the pause lasts. A parent terminal was handled
  // above and stays authoritative; the marker only fills a missing terminal.
  // A later resume supersedes the marker, so a reopened agent is not stuck at
  // the old stop.
  const interruptSuperseded =
    resumedAt !== null && (aggregate.interruptedAt === null || isLater(resumedAt, aggregate.interruptedAt));
  if (aggregate.interrupted && !interruptSuperseded) {
    return { status: 'stopped', terminalReason: 'interrupted' };
  }

  // A finished child is an end even when its last notification was lost or was
  // written before the closing rows. The shape must agree: a final answer and
  // no open call.
  const finishedShape =
    meta.finished === true && aggregate.openTools === 0 && aggregate.lastRow === 'assistant' && aggregate.answered;

  if (resumedAt) {
    // The resume reopened the agent. If it then finished, the child's own end
    // wins; otherwise only the run that issued the resume can call it live.
    if (finishedShape && isLater(lastChildAt, resumedAt)) {
      return { status: 'completed', terminalReason: 'completed' };
    }
    return isOwned(resumedAt, ownerStartedAt)
      ? { status: 'running' }
      : { status: 'unknown', terminalReason: 'unknown' };
  }
  // New child activity with no resume record: another writer reopened the
  // transcript. If that activity ends in a final answer, the agent finished
  // then; otherwise its fate is history we cannot attribute to this run.
  if (staleTerminal) {
    return finishedShape
      ? { status: 'completed', terminalReason: 'completed' }
      : { status: 'unknown', terminalReason: 'unknown' };
  }

  if (meta.finished === true) {
    return { status: 'completed', terminalReason: 'completed' };
  }

  const owned = isOwned(aggregate.info.startedAt, ownerStartedAt);
  // A child agent's task_status names one of its own children, not itself.
  if (aggregate.lastStatusTaskId === agentId) {
    const fromStatus = lastStatusState(aggregate.lastStatus, owned);
    if (fromStatus) return fromStatus;
  }

  if (aggregate.openTools > 0) {
    return owned ? { status: 'running' } : { status: 'unknown', terminalReason: 'unknown' };
  }
  if (aggregate.lastRow === 'assistant' && aggregate.answered) {
    return { status: 'completed', terminalReason: 'completed' };
  }
  // A prompt with no answer behind it: the agent ended before it replied.
  if (aggregate.lastRow === 'user') {
    return owned ? { status: 'running' } : { status: 'unknown', terminalReason: 'unknown' };
  }
  return owned ? { status: 'running' } : { status: 'unknown', terminalReason: 'unknown' };
}

function infoFor(
  sessionId: string,
  agentId: string,
  meta: SubagentMeta,
  aggregate: Aggregate,
  skill: ForkedSkill | null,
  parent: ParentEvidence | null,
  ownerStartedAt: string | null,
  liveAgentIds: ReadonlySet<string>,
): SubagentInfo {
  const state = statusFor(meta, aggregate, agentId, parent, ownerStartedAt, liveAgentIds);
  return {
    agentId,
    sessionId,
    // The interface words the generic case; the server only carries a real
    // description, a skill name, or nothing.
    description:
      typeof meta.description === 'string' && meta.description.trim()
        ? meta.description.trim()
        : (skill?.skillName ?? ''),
    agentType: typeof meta.agentType === 'string' && meta.agentType ? meta.agentType : 'Agent',
    status: state.status,
    ...(state.terminalReason ? { terminalReason: state.terminalReason } : {}),
    ...aggregate.info,
    ...(typeof meta.toolUseId === 'string' && meta.toolUseId ? { toolUseId: meta.toolUseId } : {}),
    ...(skill ? { skillName: skill.skillName } : {}),
  };
}

interface AgentFile {
  agentId: string;
  transcript: string;
  meta: SubagentMeta;
  skill: ForkedSkill | null;
}

function agentFiles(sessionId: string): AgentFile[] {
  const dir = subagentsDir(sessionId);
  if (!dir || !existsSync(dir)) return [];
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const files: AgentFile[] = [];
  for (const name of names) {
    if (!name.startsWith('agent-') || !name.endsWith('.jsonl')) continue;
    const agentId = name.slice('agent-'.length, -'.jsonl'.length);
    if (!agentId) continue;
    const transcript = path.join(dir, name);
    files.push({
      agentId,
      transcript,
      meta: readMeta(path.join(dir, `agent-${agentId}.meta.json`)),
      skill: readForkedSkill(path.join(dir, `agent-${agentId}.forked-skill.json`)),
    });
  }
  return files;
}

interface ForkedSkillLaunch {
  agentId: string;
  skillName: string;
  description?: string;
}

/**
 * A background skill announces itself in the parent transcript, not through a
 * tool call: `<forked-skill-launch>{"agentId","skillName","description"}`.
 * Both the live stream and the jsonl carry this row, so the same parser serves
 * the runner and the on-disk reader.
 */
export function parseForkedSkillLaunches(text: string): ForkedSkillLaunch[] {
  if (!text.includes('<forked-skill-launch>')) return [];
  const launches: ForkedSkillLaunch[] = [];
  for (const match of text.matchAll(/<forked-skill-launch>([\s\S]*?)<\/forked-skill-launch>/g)) {
    let value: Record<string, unknown>;
    try {
      value = JSON.parse(match[1] ?? '') as Record<string, unknown>;
    } catch {
      continue;
    }
    if (typeof value.agentId !== 'string' || !value.agentId) continue;
    if (typeof value.skillName !== 'string' || !value.skillName) continue;
    launches.push({
      agentId: value.agentId,
      skillName: value.skillName,
      ...(typeof value.description === 'string' && value.description ? { description: value.description } : {}),
    });
  }
  return launches;
}

/** Remove launch records from the text a notice shows; they are machine data. */
export function stripLaunchRecords(text: string): string {
  return text.replace(/<forked-skill-launch>[\s\S]*?<\/forked-skill-launch>/g, '').trim();
}

interface LaunchRecord extends ForkedSkillLaunch {
  /** When the launch row was written, so an old record is not revived. */
  startedAt: string | null;
  /** Settled status from the parent's task notification, when it has one. */
  status?: 'completed' | 'failed' | 'stopped';
}

interface ParentScan {
  key: string;
  evidence: ParentEvidence;
  /**
   * Agents this session launched whose transcripts are not in its directory —
   * the usual case after a fork, which copies the transcript but not the
   * subagents folder. The launch row and the task notification are all that is
   * left, so the panel can still list the agent instead of showing nothing.
   */
  launches: LaunchRecord[];
}

const parentScanCache = new Map<string, ParentScan>();
const PARENT_SCAN_LIMIT = 32;

/**
 * The rows this scan needs. Tool results are the expensive part: in a real
 * 68 MB transcript they are 86% of the bytes, but only the results of an
 * agent launch (`Agent`/`Task`) or a `SendMessage` can settle anything, so the
 * rest are rejected by their tool-use id before any JSON is parsed.
 */
const TOOL_USE_TYPE_RE = /"type"\s*:\s*"tool_use"/;
const TOOL_RESULT_TYPE_RE = /"type"\s*:\s*"tool_result"/;
const TOOL_RESULT_ID_RE = /"tool_use_id"\s*:\s*"([^"]+)"/g;
const RESULT_TOOLS = new Set(['Agent', 'Task', 'SendMessage']);

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const raw of content) {
    if (!raw || typeof raw !== 'object') continue;
    const text = (raw as Record<string, unknown>).text;
    if (typeof text === 'string') parts.push(text);
  }
  return parts.join('\n');
}

interface ParentCollector {
  handleLine(line: string): void;
  evidence: ParentEvidence;
  launches(): LaunchRecord[];
}

function createParentCollector(): ParentCollector {
  const launched = new Map<string, ForkedSkillLaunch & { startedAt: string | null }>();
  const statuses = new Map<string, 'completed' | 'failed' | 'stopped'>();
  const calls = new Map<string, { name: string; to: string | null }>();
  const results = new Map<string, ParentResult>();
  const byTool = new Map<string, ParentTaskState>();
  const byTask = new Map<string, ParentTaskState>();
  const resumes = new Map<string, string>();
  /** Calls whose result can settle something: agent launches and resumes. */
  const wantedResults = new Set<string>();

  const handleLine = (line: string): void => {
    if (!line.trim()) return;
    const isResult = TOOL_RESULT_TYPE_RE.test(line);
    if (isResult) {
      // The id sits at the start of each result block; skip the 5 MB payloads
      // of shell output that no agent will ever be matched against.
      let wanted = false;
      for (const match of line.matchAll(TOOL_RESULT_ID_RE)) {
        if (wantedResults.has(match[1]!)) {
          wanted = true;
          break;
        }
      }
      if (!wanted) return;
    } else if (
      !TOOL_USE_TYPE_RE.test(line) &&
      !line.includes('<task-notification>') &&
      !line.includes('forked-skill-launch')
    ) {
      return;
    }
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (row.isSidechain === true) return;
    const timestamp = typeof row.timestamp === 'string' ? row.timestamp : null;
    const message = row.message as Record<string, unknown> | undefined;
    const text =
      typeof row.content === 'string' ? row.content : typeof message?.content === 'string' ? message.content : '';

    if (text.includes('forked-skill-launch')) {
      for (const launch of parseForkedSkillLaunches(text)) {
        if (!launched.has(launch.agentId)) {
          launched.set(launch.agentId, { ...launch, startedAt: timestamp });
        }
      }
    }
    // Request blobs replay earlier messages, including old notifications, and
    // carry no timestamp. Accepting one would overwrite a newer end with an
    // undated older one that nothing can supersede.
    if (timestamp && text.includes('<task-notification>')) {
      for (const block of parseTaskNotifications(text)) {
        if (!block.status || block.status === 'running' || block.status === 'unknown') continue;
        const state: ParentTaskState = { status: block.status, endedAt: timestamp };
        for (const taskId of block.taskIds) {
          byTask.set(taskId, state);
          statuses.set(taskId, block.status);
        }
        if (block.toolUseId) byTool.set(block.toolUseId, state);
      }
    }

    if (!Array.isArray(message?.content)) return;
    for (const rawBlock of message.content) {
      if (!rawBlock || typeof rawBlock !== 'object') continue;
      const block = rawBlock as Record<string, unknown>;
      if (row.type === 'assistant' && block.type === 'tool_use') {
        if (typeof block.id !== 'string') continue;
        const input = block.input as Record<string, unknown> | undefined;
        const name = typeof block.name === 'string' ? block.name : '';
        calls.set(block.id, {
          name,
          to: typeof input?.to === 'string' && input.to ? input.to : null,
        });
        if (RESULT_TOOLS.has(name)) wantedResults.add(block.id);
      } else if (row.type === 'user' && block.type === 'tool_result') {
        if (typeof block.tool_use_id !== 'string') continue;
        const call = calls.get(block.tool_use_id);
        const body = resultText(block.content);
        const isError = block.is_error === true;
        const prior = results.get(block.tool_use_id);
        // A replayed blob must not erase the time of the original result.
        if (prior?.at && !timestamp) continue;
        results.set(block.tool_use_id, {
          toolName: call?.name ?? prior?.toolName ?? '',
          isError,
          text: body,
          at: timestamp,
        });
        // A successful SendMessage to a finished agent opens a new run. Its
        // result time is the only evidence the parent has for that run.
        if (call?.name === 'SendMessage' && call.to && timestamp && !isError && isResumeAck(body)) {
          const prior = resumes.get(call.to);
          if (!prior || timestamp > prior) resumes.set(call.to, timestamp);
        }
      }
    }
  };

  return {
    handleLine,
    evidence: { results, byTool, byTask, resumes },
    launches: (): LaunchRecord[] =>
      [...launched.values()].map((record) => ({
        ...record,
        ...(statuses.has(record.agentId) ? { status: statuses.get(record.agentId)! } : {}),
      })),
  };
}

/**
 * One pass over the parent transcript builds both the launch list and the
 * evidence that settles calls. It reads the whole file on purpose: the parsed
 * session's items are the active view, and a compaction can hide the result
 * that ended a foreground call.
 *
 * The row is read as JSON first: inside a jsonl line the quotes of the launch
 * payload are escaped, and reading raw text would miss every launch.
 */
function parentScan(sessionId: string): ParentScan {
  const empty = (): ParentScan => ({
    key: '',
    evidence: {
      results: new Map(),
      byTool: new Map(),
      byTask: new Map(),
      resumes: new Map(),
    },
    launches: [],
  });
  const file = parentTranscriptFile(sessionId);
  if (!file) return empty();
  try {
    statSync(file);
  } catch {
    return empty();
  }
  let fd = -1;
  try {
    try {
      fd = openSync(file, 'r');
    } catch {
      return empty();
    }
    for (let attempt = 0; ; attempt += 1) {
      let beforeBig: FdSnapshot;
      let key: string;
      try {
        beforeBig = snapshotFd(fd);
        key = `${beforeBig.mtimeNs}:${beforeBig.ctimeNs}:${beforeBig.size}`;
        const cached = parentScanCache.get(file);
        if (cached && cached.key === key) {
          parentScanCache.delete(file);
          parentScanCache.set(file, cached);
          return cached;
        }
        const size = Number(beforeBig.size);
        if (!Number.isSafeInteger(size) || size < 0) {
          throw new TranscriptChangedError('transcript size is not representable');
        }

        const collector = createParentCollector();
        const stream = streamFdLinesSync({ fd, size, maxLineBytes: MAX_INDEX_LINE_BYTES }, collector.handleLine);
        if (stream.bytesRead !== size) {
          throw new TranscriptChangedError('transcript ended before the snapshot size');
        }
        if (stream.skippedLongLines > 0) {
          console.warn('[transcript] 跳过长行', {
            file,
            scope: 'parentScan',
            skippedLongLines: stream.skippedLongLines,
          });
        }
        afterReadHook?.(file, 'parentScan');
        if (!preservesSnapshotPrefix(beforeBig, snapshotFd(fd))) {
          throw new TranscriptChangedError('transcript changed during parent scan');
        }

        const scan: ParentScan = {
          key,
          evidence: collector.evidence,
          launches: collector.launches(),
        };
        parentScanCache.set(file, scan);
        while (parentScanCache.size > PARENT_SCAN_LIMIT) {
          const first = parentScanCache.keys().next().value;
          if (first === undefined) break;
          parentScanCache.delete(first);
        }
        return scan;
      } catch (error) {
        if (error instanceof TranscriptChangedError) {
          if (attempt === 0) continue;
          return empty();
        }
        return empty();
      }
    }
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        /* the descriptor is already gone */
      }
    }
  }
}

async function parentScanAsync(sessionId: string): Promise<ParentScan> {
  const empty = (): ParentScan => ({
    key: '',
    evidence: {
      results: new Map(),
      byTool: new Map(),
      byTask: new Map(),
      resumes: new Map(),
    },
    launches: [],
  });
  const file = parentTranscriptFile(sessionId);
  if (!file) return empty();
  try {
    await statAsync(file);
  } catch {
    return empty();
  }
  let handle: Awaited<ReturnType<typeof openAsync>> | null = null;
  try {
    try {
      handle = await openAsync(file, 'r');
    } catch {
      return empty();
    }
    for (let attempt = 0; ; attempt += 1) {
      let beforeBig: FdSnapshot;
      let key: string;
      try {
        beforeBig = await snapshotFileHandle(handle);
        key = `${beforeBig.mtimeNs}:${beforeBig.ctimeNs}:${beforeBig.size}`;
        const cached = parentScanCache.get(file);
        if (cached && cached.key === key) {
          parentScanCache.delete(file);
          parentScanCache.set(file, cached);
          return cached;
        }
        const size = Number(beforeBig.size);
        if (!Number.isSafeInteger(size) || size < 0) {
          throw new TranscriptChangedError('transcript size is not representable');
        }

        const collector = createParentCollector();
        const stream = await streamFdLinesAsync(
          { fd: handle.fd, size, maxLineBytes: MAX_INDEX_LINE_BYTES },
          collector.handleLine,
        );
        if (stream.bytesRead !== size) {
          throw new TranscriptChangedError('transcript ended before the snapshot size');
        }
        if (stream.skippedLongLines > 0) {
          console.warn('[transcript] 跳过长行', {
            file,
            scope: 'parentScan',
            skippedLongLines: stream.skippedLongLines,
          });
        }
        afterReadHook?.(file, 'parentScan');
        if (!preservesSnapshotPrefix(beforeBig, await snapshotFileHandle(handle))) {
          throw new TranscriptChangedError('transcript changed during parent scan');
        }

        const scan: ParentScan = {
          key,
          evidence: collector.evidence,
          launches: collector.launches(),
        };
        parentScanCache.set(file, scan);
        while (parentScanCache.size > PARENT_SCAN_LIMIT) {
          const first = parentScanCache.keys().next().value;
          if (first === undefined) break;
          parentScanCache.delete(first);
        }
        return scan;
      } catch (error) {
        if (error instanceof TranscriptChangedError) {
          if (attempt === 0) continue;
          return empty();
        }
        return empty();
      }
    }
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
        /* the descriptor is already gone */
      }
    }
  }
}

/**
 * When this session last resumed each agent. The task view needs the same
 * evidence as the agent view: a task that predates the current writer is only
 * stale if no later SendMessage reopened it.
 */
export function sessionResumeTimes(sessionId: string): ReadonlyMap<string, string> {
  return parentScan(sessionId).evidence.resumes;
}

/** Async main-thread counterpart of {@link sessionResumeTimes}. */
export async function sessionResumeTimesAsync(sessionId: string): Promise<ReadonlyMap<string, string>> {
  return (await parentScanAsync(sessionId)).evidence.resumes;
}

/** A launch row has no transcript to read; the row and notification decide. */
function launchInfo(
  sessionId: string,
  record: LaunchRecord,
  ownerStartedAt: string | null,
  liveAgentIds: ReadonlySet<string>,
): SubagentInfo {
  const state: StatusState = liveAgentIds.has(record.agentId)
    ? { status: 'running' }
    : record.status
      ? { status: record.status, terminalReason: record.status }
      : isOwned(record.startedAt, ownerStartedAt)
        ? { status: 'running' }
        : { status: 'unknown', terminalReason: 'unknown' };
  return {
    agentId: record.agentId,
    sessionId,
    description: record.description ?? record.skillName,
    agentType: 'Agent',
    status: state.status,
    ...(state.terminalReason ? { terminalReason: state.terminalReason } : {}),
    startedAt: record.startedAt,
    endedAt: null,
    durationMs: null,
    messageCount: 0,
    toolUses: 0,
    tokens: null,
    skillName: record.skillName,
    transcriptMissing: true,
  };
}

export function listSubagents(
  sessionId: string,
  ownerStartedAt: string | null = null,
  liveAgentIds: ReadonlySet<string> = NO_LIVE_AGENTS,
): SubagentInfo[] {
  const scan = parentScan(sessionId);
  const infos: SubagentInfo[] = [];
  const known = new Set<string>();
  for (const entry of agentFiles(sessionId)) {
    known.add(entry.agentId);
    try {
      infos.push(
        infoFor(
          sessionId,
          entry.agentId,
          entry.meta,
          aggregateTranscript(entry.transcript),
          entry.skill,
          scan.evidence,
          ownerStartedAt,
          liveAgentIds,
        ),
      );
    } catch {
      // A file can disappear between readdir and stat.
    }
  }
  for (const record of scan.launches) {
    if (known.has(record.agentId)) continue;
    infos.push(launchInfo(sessionId, record, ownerStartedAt, liveAgentIds));
  }
  infos.sort((a, b) => {
    const at = a.startedAt ?? a.endedAt ?? '';
    const bt = b.startedAt ?? b.endedAt ?? '';
    if (at !== bt) return bt.localeCompare(at);
    return a.agentId.localeCompare(b.agentId);
  });
  return infos;
}

/**
 * Agent ids, launching tool_use ids and transcript paths, without parsing a
 * transcript or scanning the parent. Change attribution only needs this index.
 */
export function agentTranscripts(
  sessionId: string,
): { agentId: string; toolUseId: string | null; transcript: string }[] {
  return agentFiles(sessionId).map((entry) => ({
    agentId: entry.agentId,
    toolUseId: typeof entry.meta.toolUseId === 'string' && entry.meta.toolUseId ? entry.meta.toolUseId : null,
    transcript: entry.transcript,
  }));
}

async function readJsonAsync<T>(file: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFileAsync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

/**
 * Async main-thread counterpart of {@link agentTranscripts}: same directory
 * and metadata lookup without blocking the event loop.
 */
export async function agentTranscriptsAsync(
  sessionId: string,
): Promise<{ agentId: string; toolUseId: string | null; transcript: string }[]> {
  const dir = subagentsDir(sessionId);
  if (!dir) return [];
  let names: string[];
  try {
    names = await readdirAsync(dir);
  } catch {
    return [];
  }
  const entries = await Promise.all(
    names.map(async (name) => {
      if (!name.startsWith('agent-') || !name.endsWith('.jsonl')) return null;
      const agentId = name.slice('agent-'.length, -'.jsonl'.length);
      if (!agentId) return null;
      const transcript = path.join(dir, name);
      const meta = (await readJsonAsync<SubagentMeta | null>(path.join(dir, `agent-${agentId}.meta.json`), null)) ?? {};
      return {
        agentId,
        toolUseId: typeof meta.toolUseId === 'string' && meta.toolUseId ? meta.toolUseId : null,
        transcript,
      };
    }),
  );
  return entries.filter(
    (entry): entry is { agentId: string; toolUseId: string | null; transcript: string } => entry !== null,
  );
}

export function getSubagent(
  sessionId: string,
  agentId: string,
  ownerStartedAt: string | null = null,
  liveAgentIds: ReadonlySet<string> = NO_LIVE_AGENTS,
): SubagentDetail | null {
  const scan = parentScan(sessionId);
  const entry = agentFiles(sessionId).find((item) => item.agentId === agentId);
  if (!entry) {
    const record = scan.launches.find((item) => item.agentId === agentId);
    if (!record) return null;
    return {
      info: launchInfo(sessionId, record, ownerStartedAt, liveAgentIds),
      items: [],
      turns: [],
    };
  }
  const aggregate = aggregateTranscript(entry.transcript);
  const info = infoFor(
    sessionId,
    agentId,
    entry.meta,
    aggregate,
    entry.skill,
    scan.evidence,
    ownerStartedAt,
    liveAgentIds,
  );
  // The synthetic cache id keeps agent transcripts separate from sessions.
  const parsed = parseSessionFile(entry.transcript, `subagent:${sessionId}:${agentId}`, true, true);
  return { info, items: parsed.items, turns: parsed.turns };
}
