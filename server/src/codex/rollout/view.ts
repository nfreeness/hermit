import { statSync } from 'node:fs';
import type {
  Block,
  Item,
  PermissionMode,
  Plan,
  PlanItem,
  PlanStatus,
  ReadModelProfile,
  SessionSummary,
  TurnInfo,
  UserQuestion,
} from '@hermit/protocol';
import { isSessionReferenceContext, sessionReferencePlainText } from '@hermit/protocol/session-reference';
import type { TurnEndPulse, TurnPulse } from '../../agent/turn-pulse.js';
import { projectIdFor } from '../../claude/project-id.js';
import { readRolloutRows, type RolloutRow } from './io.js';
import { parentThreadIdOf } from './meta.js';

/**
 * Folding a rollout's rows into the shapes the rest of Hermit already renders.
 *
 * Two row families describe the same conversation. `event_msg/item_completed`
 * carries the semantic item list and is preferred; a file that predates it is
 * read through its raw `response_item` rows instead. One fold serves both the
 * index pass (counts, title, pulse) and the detail read (items and turns), so
 * the summary and the transcript can never disagree about what happened.
 */

const MAX_TOOL_RESULT = 20_000;

type Record_ = Record<string, unknown>;
type AssistantItem = Extract<Item, { kind: 'assistant' }>;
type ToolBlock = Extract<Block, { kind: 'tool' }>;
type QuestionItem = Extract<Item, { kind: 'question' }>;

interface CodexMeta {
  id: string | null;
  cwd: string | null;
  createdAt: string | null;
  model: string | null;
  permissionMode: PermissionMode | null;
  /** Set when this rollout is a subagent thread, not a top-level session. */
  parentThreadId: string | null;
}

interface CodexStats extends TurnPulse {
  userMessages: number;
  assistantMessages: number;
  /** At least one user message was a real prompt, not injected context. */
  substantive: boolean;
  firstUserText: string | null;
  lastUserAt: string | null;
  /** Newest user or assistant text, one line, for the list subtitle. */
  preview: string | null;
}

interface CodexFold {
  meta: CodexMeta;
  stats: CodexStats;
  items: Item[];
  turns: TurnInfo[];
  truncated: boolean;
}

interface FoldOptions {
  /** Build items for a detail read; the index pass only needs the aggregates. */
  items: boolean;
}

export function foldRollout(rows: RolloutRow[], truncated: boolean, options: FoldOptions): CodexFold {
  const meta: CodexMeta = {
    id: null,
    cwd: null,
    createdAt: null,
    model: null,
    permissionMode: null,
    parentThreadId: null,
  };
  const stats: CodexStats = {
    userMessages: 0,
    assistantMessages: 0,
    substantive: false,
    firstUserText: null,
    lastUserAt: null,
    preview: null,
    interrupted: false,
    turnHadContent: false,
    lastActivityAt: null,
    lastTurnEnd: null,
    turnEnded: false,
  };
  const items: Item[] = [];
  const turns = new Map<string, TurnInfo>();
  const seen = new Set<string>();
  const callBlocks = new Map<string, ToolBlock>();
  /**
   * One rollout item id is one assistant item. The live stream opens an item
   * per runtime item id, so folding several ids into one row (or splitting one
   * id across rows) would make the transcript and the live run disagree about
   * identity. Blocks of the same id (an edit with several files, a message
   * with several parts) stay together.
   */
  const assistantItems = new Map<string, AssistantItem>();
  /**
   * Asked questions, keyed by the tool call that asked them. The runtime writes
   * `request_user_input` as a plain `function_call` plus a `function_call_output`
   * and never mirrors it into `item_completed`, so a file with completed items
   * still has to fold these two rows to show what was asked and answered.
   */
  const questionItems = new Map<string, QuestionItem>();
  /** The runtime's question id → the question text the card is keyed by. */
  const questionTexts = new Map<string, Map<string, string>>();
  /**
   * A compaction shows up twice: a top-level `compacted` row (the durable
   * boundary) and an `item_completed` with a `ContextCompaction` item (the
   * live event mirrored into the rollout). The boundary row is authoritative;
   * the item is skipped for the same turn so the transcript shows one marker.
   */
  const compactedTurns = new Set<string>();
  /**
   * The runtime mints its own turn id, while the live stream names a turn with
   * the id Hermit minted for the prompt (`TurnStartParams.clientUserMessageId`).
   * The rollout records that id on the user item as `client_id`; aliasing the
   * fold to it lets live rows and transcript rows merge into one turn instead
   * of rendering the same turn twice at its end. Only the first user item of a
   * runtime turn supplies the alias: a steered prompt carries its own client
   * id but stays inside the turn that is already running.
   */
  const turnAliases = new Map<string, string>();
  /**
   * Only the first user item of a turn can be edited: the runtime's cut is
   * turn-level, so editing a prompt steered into the same turn would also drop
   * the turn's earlier input. Later prompts keep `turnId` but no cut point.
   */
  const editCutTurns = new Set<string>();
  const userIds = new Set<string>();
  let currentTurnId: string | undefined;
  let synthetic = 0;

  const pushUser = (
    text: string,
    timestamp: string | null,
    turnId: string | undefined,
    clientId: string | undefined,
  ): void => {
    if (!options.items) return;
    const editTurnId = turnId && !editCutTurns.has(turnId) ? turnId : undefined;
    if (editTurnId) editCutTurns.add(editTurnId);
    // The prompt's id is the one Hermit minted and sent as the runtime's
    // client user message id: the live seed and this transcript row are the
    // same item, so the client keeps one bubble across the run's end instead
    // of remounting it when the detail lands. Rollouts written before the
    // runtime recorded client ids keep the timestamp fallback.
    const id = clientId && !userIds.has(clientId) ? clientId : `user:${timestamp ?? synthetic++}`;
    userIds.add(id);
    items.push({
      kind: 'user',
      id,
      text,
      timestamp,
      ...(turnId ? { turnId } : {}),
      ...(editTurnId ? { editTurnId } : {}),
    });
  };

  const pushAssistant = (block: Block, id: string, timestamp: string | null, turnId: string | undefined): void => {
    if (!options.items) return;
    const existing = assistantItems.get(id);
    if (existing) {
      existing.blocks.push(block);
      return;
    }
    const item: AssistantItem = {
      kind: 'assistant',
      id,
      timestamp,
      blocks: [block],
      ...(turnId ? { turnId } : {}),
    };
    assistantItems.set(id, item);
    items.push(item);
  };

  const pushTool = (block: ToolBlock, id: string, timestamp: string | null, turnId: string | undefined): ToolBlock => {
    pushAssistant(block, id, timestamp, turnId);
    return block;
  };

  const ensureTurn = (id: string, startedAt: string | null): TurnInfo => {
    let turn = turns.get(id);
    if (!turn) {
      turn = { id, startedAt, endedAt: null, source: 'span' };
      turns.set(id, turn);
    }
    return turn;
  };

  const noteUser = (
    text: string,
    timestamp: string | null,
    turnId: string | undefined,
    clientId: string | undefined,
  ): void => {
    if (isInjectedUserText(text)) return;
    stats.userMessages += 1;
    stats.substantive = true;
    stats.turnEnded = false;
    stats.turnHadContent = false;
    if (stats.firstUserText === null && text.trim()) stats.firstUserText = text;
    if (timestamp) {
      if (!stats.lastUserAt || timestamp > stats.lastUserAt) stats.lastUserAt = timestamp;
      stats.lastActivityAt = timestamp;
    }
    if (text.trim()) stats.preview = previewOf(text);
    pushUser(text, timestamp, turnId, clientId);
  };

  const noteAssistant = (text: string, timestamp: string | null): void => {
    stats.assistantMessages += 1;
    stats.turnHadContent = true;
    if (timestamp) stats.lastActivityAt = timestamp;
    if (text.trim()) stats.preview = previewOf(text);
  };

  /** Record the client id Hermit used for this runtime turn, once. */
  const aliasTurn = (turnId: string | undefined, item: Record_): string | undefined => {
    const clientId = str(item.client_id) ?? str(item.clientId);
    if (turnId && clientId && !turnAliases.has(turnId)) turnAliases.set(turnId, clientId);
    return clientId;
  };

  const handleItem = (raw: unknown, timestamp: string | null, turnIdFromPayload: string | undefined): void => {
    const item = rec(raw);
    if (!item) return;
    const itemId = typeof item.id === 'string' && item.id ? item.id : `item:${synthetic++}`;
    if (seen.has(itemId)) return;
    seen.add(itemId);
    const kind = String(item.type ?? '').toLowerCase();
    const turnId = turnIdFromPayload ?? str(item.turnId) ?? str(item.turn_id) ?? currentTurnId;
    if (turnId) ensureTurn(turnId, timestamp);

    switch (kind) {
      case 'usermessage': {
        const text = userTextOf(item.content ?? item.message ?? item.text);
        const clientId = aliasTurn(turnId, item);
        noteUser(text, timestamp, turnId, clientId);
        return;
      }
      case 'agentmessage': {
        const text = textOf(item.text ?? item.content ?? item.message);
        noteAssistant(text, timestamp);
        if (text.trim()) pushAssistant({ kind: 'text', text }, itemId, timestamp, turnId);
        return;
      }
      case 'reasoning': {
        const text = reasoningText(item);
        if (text) pushAssistant({ kind: 'thinking', text, done: true }, itemId, timestamp, turnId);
        return;
      }
      case 'commandexecution': {
        pushTool(commandBlock(item, itemId), itemId, timestamp, turnId);
        return;
      }
      case 'filechange': {
        const blocks = fileChangeBlocks(item, itemId);
        for (const block of blocks) pushAssistant(block, itemId, timestamp, turnId);
        return;
      }
      case 'mcptoolcall': {
        pushTool(mcpBlock(item, itemId), itemId, timestamp, turnId);
        return;
      }
      case 'websearch': {
        pushTool(
          {
            kind: 'tool',
            id: itemId,
            name: 'WebSearch',
            input: { query: str(item.query) ?? '' },
          },
          itemId,
          timestamp,
          turnId,
        );
        return;
      }
      case 'dynamictoolcall': {
        pushTool(dynamicBlock(item, itemId), itemId, timestamp, turnId);
        return;
      }
      case 'subagentactivity': {
        pushTool(agentBlock(item, itemId), itemId, timestamp, turnId);
        return;
      }
      case 'collabagenttoolcall': {
        pushTool(agentBlock(item, itemId), itemId, timestamp, turnId);
        return;
      }
      case 'functioncalloutput': {
        attachOutput(item, timestamp, turnId);
        return;
      }
      case 'plan': {
        const plan = planOf(item);
        if (options.items && plan) {
          items.push({ kind: 'plan', id: itemId, timestamp, plan, ...(turnId ? { turnId } : {}) });
        }
        return;
      }
      case 'contextcompaction': {
        if (!options.items || (turnId && compactedTurns.has(turnId))) return;
        const trigger = str(item.trigger) === 'manual' ? 'manual' : 'auto';
        items.push({ kind: 'compact', id: itemId, timestamp, trigger, ...(turnId ? { turnId } : {}) });
        return;
      }
      default:
        // Rows Hermit has no product surface for are dropped rather than shown
        // as internal noise; the transcript still reads in order around them.
        return;
    }
  };

  const attachOutput = (item: Record_, timestamp: string | null, turnId: string | undefined): void => {
    const callId = str(item.callId) ?? str(item.call_id);
    const output = clip(resultText(item.output ?? item.result), MAX_TOOL_RESULT);
    if (callId) {
      const block = callBlocks.get(callId);
      if (block) {
        block.result = output;
        if (isFailed(item)) block.isError = true;
        return;
      }
    }
    const outputId = str(item.id) ?? `output:${synthetic++}`;
    pushTool(
      {
        kind: 'tool',
        id: outputId,
        name: 'tool',
        input: callId ? { call_id: callId } : {},
        result: output,
        ...(isFailed(item) ? { isError: true } : {}),
      },
      outputId,
      timestamp,
      turnId,
    );
  };

  const handleResponseItem = (payload: Record_, timestamp: string | null, turnId: string | undefined): void => {
    const type = String(payload.type ?? '');
    const itemId = str(payload.id) ?? str(payload.call_id) ?? `response:${synthetic++}`;
    switch (type) {
      case 'message': {
        const role = str(payload.role) ?? '';
        const text = textOf(payload.content ?? payload.text);
        if (role === 'user') {
          if (seen.has(itemId)) return;
          seen.add(itemId);
          const clientId = aliasTurn(turnId, payload);
          noteUser(text, timestamp, turnId, clientId);
        } else if (role === 'assistant') {
          if (seen.has(itemId)) return;
          seen.add(itemId);
          noteAssistant(text, timestamp);
          if (text.trim()) pushAssistant({ kind: 'text', text }, itemId, timestamp, turnId);
        }
        return;
      }
      case 'reasoning': {
        if (seen.has(itemId)) return;
        seen.add(itemId);
        const text = reasoningText(payload);
        if (text) pushAssistant({ kind: 'thinking', text, done: true }, itemId, timestamp, turnId);
        return;
      }
      case 'function_call':
      case 'custom_tool_call': {
        const callId = str(payload.call_id) ?? itemId;
        const name = toolName(str(payload.name));
        const rawArgs = type === 'function_call' ? parseArguments(payload.arguments) : payload.input;
        // A shell call spells its command as an argv array; the Bash row shows
        // the command line the way the tool actually ran it.
        const args = name === 'Bash' ? commandInput(rawArgs) : (rawArgs ?? {});
        const block = pushTool(
          {
            kind: 'tool',
            id: callId,
            name,
            input: args,
          },
          callId,
          timestamp,
          turnId,
        );
        callBlocks.set(callId, block);
        return;
      }
      case 'function_call_output':
      case 'custom_tool_call_output': {
        const callId = str(payload.call_id);
        if (!callId) return;
        const output = clip(resultText(payload.output), MAX_TOOL_RESULT);
        const block = callBlocks.get(callId);
        if (block) {
          block.result = output;
          return;
        }
        pushTool(
          { kind: 'tool', id: callId, name: 'tool', input: { call_id: callId }, result: output },
          callId,
          timestamp,
          turnId,
        );
        return;
      }
      default:
        return;
    }
  };

  /**
   * `request_user_input` as the rollout records it: the call carries the
   * questions, the output carries `{ answers: { [questionId]: { answers } } }`.
   * The card keys answers by question text, so the id → text map built from the
   * call is what turns the runtime's answer object back into the transcript
   * shape Claude already renders.
   */
  const handleQuestionRow = (payload: Record_, timestamp: string | null, turnId: string | undefined): void => {
    const kind = str(payload.type);
    const callId = str(payload.call_id) ?? str(payload.id);
    if (!callId) return;
    if (kind === 'function_call') {
      if (seen.has(callId)) return;
      seen.add(callId);
      if (!options.items) return;
      const args = rec(parseArguments(payload.arguments));
      const texts = new Map<string, string>();
      const questions: UserQuestion[] = [];
      for (const raw of listOf(args?.questions)) {
        const question = rec(raw);
        const text = str(question?.question);
        if (!question || !text) continue;
        const choices: UserQuestion['options'] = [];
        for (const rawOption of listOf(question.options)) {
          const option = rec(rawOption);
          const label = str(option?.label);
          if (!label) continue;
          choices.push({ label, description: str(option?.description) ?? '' });
        }
        const id = str(question.id);
        if (id) texts.set(id, text);
        questions.push({ question: text, header: str(question.header) ?? '', multiSelect: false, options: choices });
      }
      if (questions.length === 0) return;
      const item: QuestionItem = {
        kind: 'question',
        id: callId,
        timestamp,
        questions,
        toolUseId: callId,
        ...(turnId ? { turnId } : {}),
      };
      questionItems.set(callId, item);
      questionTexts.set(callId, texts);
      items.push(item);
      return;
    }
    if (kind === 'function_call_output') {
      const item = questionItems.get(callId);
      if (!item) return;
      const texts = questionTexts.get(callId) ?? new Map<string, string>();
      const output = rec(parseArguments(payload.output));
      const answers: Record<string, string> = {};
      for (const [questionId, raw] of Object.entries(rec(output?.answers) ?? {})) {
        const text = texts.get(questionId);
        const values = listOf(rec(raw)?.answers)
          .map((value) => str(value))
          .filter((value): value is string => value !== undefined);
        if (!text || values.length === 0) continue;
        answers[text] = values.join(', ');
      }
      if (Object.keys(answers).length > 0) item.answers = answers;
      else item.skipped = true;
    }
  };

  /** Rows the question fold owns, so the fallback tool fold does not turn them into tool rows. */
  const isQuestionRow = (payload: Record_): boolean => {
    const kind = str(payload.type);
    if (kind === 'function_call') return str(payload.name) === 'request_user_input';
    if (kind === 'function_call_output') {
      const callId = str(payload.call_id) ?? str(payload.id);
      return callId !== undefined && questionItems.has(callId);
    }
    return false;
  };

  const hasCompletedItems = rows.some((row) => {
    const payload = rec(row.payload);
    return payload !== null && str(payload.type) === 'item_completed' && rec(payload.item) !== null;
  });

  for (const row of rows) {
    const type = str(row.type);
    const payload = rec(row.payload);
    if (!payload) continue;
    const timestamp = str(row.timestamp) ?? null;
    if (type === 'session_meta') {
      applySessionMeta(meta, payload, timestamp);
    } else if (type === 'turn_context') {
      applyTurnContext(meta, payload);
      // A turn boundary in the file itself: later rows without their own turn
      // id belong to this turn until the next boundary.
      const turnId = str(payload.turn_id) ?? str(payload.turnId);
      if (turnId) currentTurnId = turnId;
    } else if (type === 'event_msg') {
      const event = str(payload.type);
      const eventTurnId = str(payload.turn_id) ?? str(payload.turnId);
      if (eventTurnId) currentTurnId = eventTurnId;
      if (event === 'item_completed') {
        handleItem(payload.item, timestamp, eventTurnId ?? currentTurnId);
      } else if (event === 'task_started') {
        const turnId = eventTurnId ?? `turn:${turns.size}`;
        const startedAt = toTimestamp(payload.started_at ?? payload.startedAt) ?? timestamp;
        const turn = ensureTurn(turnId, startedAt);
        turn.startedAt = startedAt;
        turn.source = 'native';
      } else if (event === 'task_complete') {
        const turnId = eventTurnId ?? `turn:${turns.size}`;
        const turn = ensureTurn(turnId, null);
        turn.endedAt = timestamp;
        turn.source = 'native';
        const durationMs = num(payload.duration_ms ?? payload.durationMs);
        if (durationMs !== undefined) turn.durationMs = durationMs;
        const end: TurnEndPulse = {
          key: turnId,
          at: timestamp,
          ...(durationMs !== undefined ? { durationMs } : {}),
          pendingAgents: 0,
          pendingWorkflows: 0,
          open: false,
          aborted: false,
          hadContent: stats.turnHadContent,
        };
        stats.lastTurnEnd = end;
        stats.turnEnded = true;
      } else if (event === 'turn_aborted') {
        // A cut turn (an interrupt from the owning process, the model's
        // `interrupt_agent`, or a revert) ends here instead of `task_complete`.
        // It is still a finished turn: without this the session would read as
        // running and the turn would have no end.
        const turnId = eventTurnId ?? `turn:${turns.size}`;
        const turn = ensureTurn(turnId, null);
        turn.endedAt = timestamp;
        turn.aborted = true;
        turn.source = 'native';
        const durationMs = num(payload.duration_ms ?? payload.durationMs);
        if (durationMs !== undefined) turn.durationMs = durationMs;
        stats.lastTurnEnd = {
          key: turnId,
          at: timestamp,
          ...(durationMs !== undefined ? { durationMs } : {}),
          pendingAgents: 0,
          pendingWorkflows: 0,
          open: false,
          aborted: true,
          hadContent: stats.turnHadContent,
        };
        stats.turnEnded = true;
      } else if (event === 'thread_settings_applied') {
        const settings = rec(payload.thread_settings) ?? rec(payload.threadSettings);
        if (settings) {
          const model = str(settings.model);
          if (model) meta.model = model;
        }
      }
    } else if (type === 'compacted') {
      // The durable boundary row. It carries no id and no trigger, so the
      // marker is keyed by the row's ordinal and defaults to automatic; the
      // runtime does not record whether the user asked for it.
      if (currentTurnId) compactedTurns.add(currentTurnId);
      if (options.items) {
        const ordinal = typeof row.ordinal === 'number' ? row.ordinal : synthetic++;
        items.push({
          kind: 'compact',
          id: `compact:${ordinal}`,
          timestamp,
          trigger: 'auto',
          ...(currentTurnId ? { turnId: currentTurnId } : {}),
        });
      }
    } else if (type === 'response_item' && isQuestionRow(payload)) {
      const rowTurnId = responseTurnId(payload) ?? currentTurnId;
      if (rowTurnId) currentTurnId = rowTurnId;
      handleQuestionRow(payload, timestamp, rowTurnId);
    } else if (type === 'response_item' && !hasCompletedItems) {
      const rowTurnId = responseTurnId(payload) ?? currentTurnId;
      if (rowTurnId) currentTurnId = rowTurnId;
      handleResponseItem(payload, timestamp, rowTurnId);
    }
  }

  // The runtime's turn ids are internal; every item and turn leaves this fold
  // named by the UI turn id the live stream uses.
  const aliasedTurns = applyTurnAliases(turns, turnAliases);
  if (options.items) applyItemTurnAliases(items, turnAliases);
  if (stats.lastTurnEnd) {
    stats.lastTurnEnd.key = turnAliases.get(stats.lastTurnEnd.key) ?? stats.lastTurnEnd.key;
  }

  return { meta, stats, items, turns: aliasedTurns, truncated };
}

/**
 * Re-key the folded turns by the client's turn id. A turn can exist under both
 * ids (the boundary row may already use one while later rows use the other),
 * so the two are folded together rather than left as duplicate entries.
 */
function applyTurnAliases(turns: Map<string, TurnInfo>, aliases: Map<string, string>): TurnInfo[] {
  if (aliases.size === 0) return [...turns.values()];
  const merged = new Map<string, TurnInfo>();
  for (const turn of turns.values()) {
    const nativeId = turn.id;
    const id = aliases.get(nativeId) ?? nativeId;
    const existing = merged.get(id);
    if (!existing) {
      turn.id = id;
      if (id !== nativeId) turn.nativeId = nativeId;
      merged.set(id, turn);
      continue;
    }
    mergeTurn(existing, turn);
    if (existing.nativeId === undefined && id !== nativeId) existing.nativeId = nativeId;
  }
  return [...merged.values()];
}

/** Fold the two halves of one turn that were recorded under different ids. */
function mergeTurn(into: TurnInfo, from: TurnInfo): void {
  if (from.startedAt && (!into.startedAt || from.startedAt < into.startedAt)) into.startedAt = from.startedAt;
  if (from.endedAt && (!into.endedAt || from.endedAt > into.endedAt)) into.endedAt = from.endedAt;
  if (into.durationMs === undefined) into.durationMs = from.durationMs;
  if (from.aborted) into.aborted = true;
  if (from.shutdown) into.shutdown = true;
  if (from.source === 'native') into.source = 'native';
  if (!into.changes && from.changes) into.changes = from.changes;
}

/** Items carry the same UI turn id as the turn they belong to; edit cuts keep the native id. */
function applyItemTurnAliases(items: Item[], aliases: Map<string, string>): void {
  for (const item of items) {
    if (!item.turnId) continue;
    const alias = aliases.get(item.turnId);
    if (alias) item.turnId = alias;
  }
}

function applySessionMeta(meta: CodexMeta, payload: Record_, timestamp: string | null): void {
  meta.id = str(payload.id) ?? meta.id;
  meta.cwd = str(payload.cwd) ?? meta.cwd;
  meta.createdAt = toTimestamp(payload.timestamp) ?? timestamp ?? meta.createdAt;
  // A subagent thread carries its parent in the header. It is a child thread,
  // never a session of its own.
  meta.parentThreadId = parentThreadIdOf(payload) ?? meta.parentThreadId;
}

function applyTurnContext(meta: CodexMeta, payload: Record_): void {
  const cwd = str(payload.cwd);
  if (cwd && !meta.cwd) meta.cwd = cwd;
  const collaboration = rec(payload.collaboration_mode) ?? rec(payload.collaborationMode);
  const settings = rec(collaboration?.settings);
  const model = str(payload.model) ?? str(settings?.model);
  if (model) meta.model = model;
  const permission = inferPermission(payload, collaboration);
  if (permission) meta.permissionMode = permission;
}

/**
 * The closest permission the UI understands, from the two facts the runtime
 * records. Anything that does not map cleanly stays null: a wrong badge is
 * worse than no badge.
 */
function inferPermission(payload: Record_, collaboration: Record_ | null): PermissionMode | null {
  if (str(collaboration?.mode) === 'plan') return 'plan';
  const approval = str(payload.approval_policy) ?? str(payload.approvalPolicy);
  let sandbox = sandboxMode(payload);
  if (!sandbox) {
    const profile = payload.permission_profile ?? payload.permissionProfile;
    sandbox = typeof profile === 'string' ? profile : (str(rec(profile)?.mode) ?? str(rec(profile)?.type));
  }
  if (!approval && !sandbox) return null;
  if (approval === 'never') {
    if (sandbox === 'danger-full-access') return 'bypassPermissions';
    if (sandbox === 'workspace-write') return 'acceptEdits';
    if (sandbox === 'read-only') return 'dontAsk';
    return null;
  }
  if (approval === 'on-request' && sandbox === 'workspace-write') return 'default';
  return null;
}

function sandboxMode(payload: Record_): string | undefined {
  const policy = rec(payload.sandbox_policy) ?? rec(payload.sandboxPolicy);
  return str(policy?.mode) ?? str(policy?.type);
}

/* ------------------------------- blocks ---------------------------------- */

function commandBlock(item: Record_, id: string): ToolBlock {
  const rawCommand = item.command;
  const command = Array.isArray(rawCommand)
    ? rawCommand.map((part) => String(part)).join(' ')
    : (str(rawCommand) ?? '');
  const output = clip(resultText(item.aggregatedOutput ?? item.aggregated_output ?? item.output), MAX_TOOL_RESULT);
  const exitCode = num(item.exitCode ?? item.exit_code);
  const status = str(item.status);
  const failed = (exitCode !== undefined && exitCode !== 0) || status === 'failed' || status === 'declined';
  const cwd = str(item.cwd);
  return {
    kind: 'tool',
    id,
    name: 'Bash',
    input: { command, ...(cwd ? { cwd } : {}) },
    result: output,
    ...(failed ? { isError: true } : {}),
  };
}

interface FileChangeEntry {
  path: string;
  kind: string;
  diff: string;
}

/**
 * A `FileChange` item's files. The runtime writes them as an array of
 * `{ path, kind, diff }` in some versions and as a `path → change` map in
 * others; the map form is what current rollouts contain, and it used to be
 * dropped because only the array was read.
 */
function fileChangeEntries(value: unknown): FileChangeEntry[] {
  if (Array.isArray(value)) {
    const entries: FileChangeEntry[] = [];
    for (const raw of value) {
      const entry = fileChangeEntry(raw, '');
      if (entry) entries.push(entry);
    }
    return entries;
  }
  const map = rec(value);
  if (!map) return [];
  const entries: FileChangeEntry[] = [];
  for (const [path, raw] of Object.entries(map)) {
    const entry = fileChangeEntry(raw, path);
    if (entry) entries.push(entry);
  }
  return entries;
}

function fileChangeEntry(raw: unknown, fallbackPath: string): FileChangeEntry | null {
  const change = rec(raw);
  if (!change) {
    return typeof raw === 'string' && fallbackPath ? { path: fallbackPath, kind: 'update', diff: raw } : null;
  }
  const path = str(change.path) ?? str(change.file_path) ?? fallbackPath;
  const rawKind = change.kind ?? change.type;
  const kind = typeof rawKind === 'string' ? rawKind : (str(rec(rawKind)?.type) ?? 'update');
  // The map form spells the diff as `unified_diff` on the change itself.
  return { path, kind, diff: diffText(change.diff ?? change) };
}

function fileChangeBlocks(item: Record_, id: string): Block[] {
  const changes = fileChangeEntries(item.changes);
  const blocks: Block[] = [];
  for (let index = 0; index < changes.length; index += 1) {
    const change = changes[index];
    blocks.push({
      kind: 'tool',
      id: `${id}:${index}`,
      name: change.kind === 'add' ? 'Write' : 'Edit',
      input: { file_path: change.path, ...(change.diff ? { diff: change.diff } : {}) },
      ...(change.diff ? { result: clip(change.diff, MAX_TOOL_RESULT) } : {}),
    });
  }
  return blocks;
}

function mcpBlock(item: Record_, id: string): ToolBlock {
  const server = str(item.server) ?? str(item.serverName) ?? str(item.server_name);
  const tool = str(item.tool) ?? str(item.toolName) ?? str(item.tool_name) ?? 'call';
  const failed = str(item.status) === 'failed' || item.error !== undefined;
  const result = resultText(item.result ?? item.error);
  return {
    kind: 'tool',
    id,
    name: server ? `mcp__${server}__${tool}` : tool,
    input: item.arguments ?? item.args ?? {},
    ...(result ? { result: clip(result, MAX_TOOL_RESULT) } : {}),
    ...(failed ? { isError: true } : {}),
  };
}

function dynamicBlock(item: Record_, id: string): ToolBlock {
  const name = str(item.tool) ?? str(item.name) ?? str(item.toolName) ?? 'tool';
  const output = resultText(item.output ?? item.result);
  return {
    kind: 'tool',
    id,
    name,
    input: item.arguments ?? item.input ?? {},
    ...(output ? { result: clip(output, MAX_TOOL_RESULT) } : {}),
    ...(isFailed(item) ? { isError: true } : {}),
  };
}

/** A subagent/collaboration row shown as an ordinary tool, not a panel. */
function agentBlock(item: Record_, id: string): ToolBlock {
  const name = str(item.tool) ?? str(item.name) ?? 'Agent';
  const description = str(item.description) ?? str(item.activity) ?? str(item.kind) ?? str(item.message) ?? '';
  const output = resultText(item.output ?? item.result ?? item.message);
  return {
    kind: 'tool',
    id,
    name,
    input: item.arguments ?? item.input ?? (description ? { description } : {}),
    ...(output ? { result: clip(output, MAX_TOOL_RESULT) } : {}),
    ...(isFailed(item) ? { isError: true } : {}),
  };
}

function planOf(item: Record_): Plan | null {
  const items: PlanItem[] = [];
  const rawSteps = item.plan ?? item.steps ?? item.items;
  let markdown: string | undefined;
  if (Array.isArray(rawSteps)) {
    for (const raw of rawSteps) {
      if (typeof raw === 'string') {
        if (raw.trim()) items.push({ content: raw.trim(), status: 'pending' });
        continue;
      }
      const step = rec(raw);
      if (!step) continue;
      const content = str(step.content) ?? str(step.step) ?? str(step.text);
      if (!content) continue;
      items.push({ content, status: planStatus(step.status) });
    }
  }
  if (items.length === 0) {
    const text = textOf(item.text ?? item.content ?? item.plan);
    markdown = text.trim() || undefined;
    for (const line of text.split('\n')) {
      // A heading is a title, not a step: counting it would inflate the card.
      if (/^\s*#{1,6}\s/.test(line)) continue;
      const checkbox = /^\s*[-*+]\s*\[( |x|X)\]\s*(.+)$/.exec(line);
      if (checkbox) {
        items.push({ content: checkbox[2].trim(), status: checkbox[1].trim() ? 'completed' : 'pending' });
        continue;
      }
      // Numbered and bulleted steps carry their marker in the runtime's text;
      // the UI renders its own list, so strip it from the step content.
      const bullet = /^\s*(?:[-*+]|\d+[.)])\s+(.+)$/.exec(line);
      if (bullet) {
        if (bullet[1].trim()) items.push({ content: bullet[1].trim(), status: 'pending' });
        continue;
      }
      if (line.trim()) items.push({ content: line.trim(), status: 'pending' });
    }
  }
  return items.length > 0 ? { scope: 'codex', items, ...(markdown ? { markdown } : {}) } : null;
}

function planStatus(value: unknown): PlanStatus {
  const status = String(value ?? '')
    .toLowerCase()
    .replace(/[-_]/g, '');
  if (status === 'completed' || status === 'done') return 'completed';
  if (status === 'inprogress' || status === 'running' || status === 'active') return 'in_progress';
  return 'pending';
}

/* ------------------------------- helpers --------------------------------- */

function rec(value: unknown): Record_ | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record_;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function listOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/**
 * The turn a `response_item` row belongs to. Newer rows carry it inside the
 * message metadata; a row without one is attributed to the turn boundary that
 * precedes it (the caller supplies that).
 */
function responseTurnId(payload: Record_): string | undefined {
  const metadata = rec(payload.internal_chat_message_metadata_passthrough);
  return str(payload.turnId) ?? str(payload.turn_id) ?? str(metadata?.turn_id) ?? str(metadata?.turnId);
}

function toTimestamp(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value > 1e12 ? value : value * 1000;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  const text = str(value);
  if (!text) return null;
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

/** Text out of a message body: a plain string or an array of typed parts. */
function textOf(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) {
    const one = rec(value);
    return one ? (str(one.text) ?? '') : '';
  }
  const parts: string[] = [];
  for (const raw of value) {
    if (typeof raw === 'string') {
      parts.push(raw);
      continue;
    }
    const part = rec(raw);
    const text = part ? str(part.text) : undefined;
    if (text) parts.push(text);
  }
  return parts.join('\n');
}

/**
 * A user turn's readable text. Native skill items carry no text of their own,
 * so they are shown as the sigil the user picked; a session-reference context
 * block Hermit attached is not the user's words and stays out of the bubble.
 */
function userTextOf(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) {
    const one = rec(value);
    return one ? (str(one.text) ?? '') : '';
  }
  const parts: string[] = [];
  for (const raw of value) {
    if (typeof raw === 'string') {
      parts.push(raw);
      continue;
    }
    const part = rec(raw);
    if (!part) continue;
    const type = String(part.type ?? '').toLowerCase();
    if (type === 'skill') {
      const name = str(part.name);
      if (name) parts.push(`/${name}`);
      continue;
    }
    const text = str(part.text);
    if (!text || isSessionReferenceContext(text)) continue;
    parts.push(text);
  }
  return parts.join('\n');
}

function reasoningText(item: Record_): string {
  // `item_completed` spells the reasoning summary as `summary_text` (a list of
  // strings); a raw `response_item` row nests it under `summary` as parts.
  const direct = item.summary_text ?? item.summaryText;
  if (Array.isArray(direct)) {
    const parts = direct.map((raw) => (typeof raw === 'string' ? raw : (str(rec(raw)?.text) ?? ''))).filter(Boolean);
    if (parts.length > 0) return parts.join('\n');
  }
  const summary = item.summary;
  if (Array.isArray(summary)) {
    const parts: string[] = [];
    for (const raw of summary) {
      if (typeof raw === 'string') {
        parts.push(raw);
        continue;
      }
      const part = rec(raw);
      const text = part ? (str(part.text) ?? str(part.summary_text)) : undefined;
      if (text) parts.push(text);
    }
    if (parts.length > 0) return parts.join('\n');
  }
  return textOf(item.content ?? item.text);
}

function resultText(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return textOf(value);
  const record = rec(value);
  if (!record) return String(value);
  const content = record.content ?? record.output ?? record.text ?? record.message;
  if (content !== undefined) {
    const text = resultText(content);
    if (text) return text;
  }
  try {
    return JSON.stringify(value);
  } catch {
    return '';
  }
}

function diffText(value: unknown): string {
  if (typeof value === 'string') return value;
  const record = rec(value);
  if (!record) return '';
  return str(record.unified_diff) ?? str(record.unifiedDiff) ?? str(record.diff) ?? str(record.patch) ?? '';
}

function parseArguments(value: unknown): unknown {
  if (typeof value !== 'string') return value ?? {};
  try {
    return JSON.parse(value);
  } catch {
    return { input: value };
  }
}

function commandInput(value: unknown): unknown {
  const args = rec(value);
  if (!args) return value ?? {};
  const command = args.command;
  if (Array.isArray(command)) return { ...args, command: command.map((part) => String(part)).join(' ') };
  return args;
}

function toolName(name: string | undefined): string {
  if (!name) return 'tool';
  if (name === 'shell' || name === 'container.exec' || name === 'exec_command') return 'Bash';
  return name;
}

function isFailed(item: Record_): boolean {
  const status = str(item.status);
  return status === 'failed' || status === 'declined' || item.error !== undefined;
}

function clip(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}\n…`;
}

function previewOf(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length <= 200 ? line : `${line.slice(0, 200)}…`;
}

/**
 * Prompts the runtime injects on the user's behalf. They occupy user-role rows
 * but are not what the reader asked, so they never become a title, a bubble or
 * a message count.
 */
function isInjectedUserText(text: string): boolean {
  const trimmed = text.trimStart();
  if (!trimmed) return true;
  return (
    trimmed.startsWith('<environment_context>') ||
    trimmed.startsWith('<user_instructions>') ||
    trimmed.startsWith('<permissions instructions>') ||
    trimmed.startsWith('<turn_aborted>') ||
    trimmed.startsWith('# AGENTS.md instructions') ||
    /^<[a-z][a-z0-9_ -]* instructions>/i.test(trimmed)
  );
}

/** The sidebar title: one line, tags and extra whitespace removed. */
function summarizeTitle(text: string): string {
  const cleaned = sessionReferencePlainText(text)
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length <= 60 ? cleaned : cleaned.slice(0, 60).trimEnd();
}

/* ------------------------------- summaries -------------------------------- */

interface CodexSummarySource {
  id: string;
  size: number;
  mtimeMs: number;
}

/** The list's summary for one folded rollout, or null without a project path. */
export function codexSummary(
  fold: CodexFold,
  source: CodexSummarySource,
  titleSource: ReadModelProfile['title']['source'] = 'first-user-message',
): SessionSummary | null {
  const projectPath = fold.meta.cwd;
  if (!projectPath) return null;
  const fallback = new Date(source.mtimeMs).toISOString();
  const created = fold.meta.createdAt ?? fallback;
  const updatedAt = fold.stats.lastUserAt && fold.stats.lastUserAt > created ? fold.stats.lastUserAt : created;
  const lastTurn = fold.turns[fold.turns.length - 1];
  // The rollout records no title row; the declared source decides whether the
  // first prompt supplies one at all.
  const title = titleSource === 'none' ? '' : summarizeTitle(fold.stats.firstUserText ?? '');
  const summary: SessionSummary = {
    id: source.id,
    backend: 'codex',
    projectId: projectIdFor(projectPath),
    projectPath,
    title,
    createdAt: fold.meta.createdAt,
    updatedAt,
    messageCount: fold.stats.userMessages + fold.stats.assistantMessages,
    model: fold.meta.model,
    permissionMode: fold.meta.permissionMode,
    costUsd: null,
    size: source.size,
    ...(fold.stats.preview ? { preview: fold.stats.preview } : {}),
    ...(fold.stats.turnEnded ? { turnEnded: true } : {}),
    ...(lastTurn ? { lastTurnId: lastTurn.id } : {}),
  };
  return summary;
}

interface ReadCodexRollout {
  summary: SessionSummary;
  items: Item[];
  turns: TurnInfo[];
  truncated: boolean;
}

/** Read one rollout whole; null when the file vanished or has no session header. */
export function readCodexRollout(file: string, id: string): ReadCodexRollout | null {
  let stat;
  try {
    stat = statSync(file);
  } catch {
    return null;
  }
  let read;
  try {
    read = readRolloutRows(file);
  } catch {
    return null;
  }
  const fold = foldRollout(read.rows, read.truncated, { items: true });
  const summary = codexSummary(fold, { id, size: stat.size, mtimeMs: stat.mtimeMs });
  if (!summary) return null;
  return { summary, items: fold.items, turns: fold.turns, truncated: read.truncated };
}
