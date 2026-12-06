import { isEffortLevel, type Block, type ContextUsage, type EffortLevel, type NoticeLevel } from '@hermit/protocol';
import { asObject, asString } from '../../json-guards.js';

/**
 * Pure translations from the runtime's item/notification shapes into Hermit's
 * live item vocabulary.
 *
 * The transport deals in items that each have their own life cycle: a message
 * grows by deltas, a command reports output until it exits, a file edit only
 * knows its patch when it completes. This module answers "what is this item"
 * and "what does its completion mean"; the runner owns ids, ordering and the
 * emit calls so a reader can follow one turn without reconstructing state.
 */

type ItemPlan =
  | { kind: 'ignore' }
  | { kind: 'text'; text: string }
  | { kind: 'thinking'; text: string }
  | { kind: 'tool'; name: string; input: unknown }
  | { kind: 'notice'; level: NoticeLevel; text: string };

type Dict = Record<string, unknown>;

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** A command may arrive as a string or as an argv array. */
export function commandTextOf(value: unknown): string | undefined {
  if (typeof value === 'string' && value !== '') return value;
  if (Array.isArray(value)) {
    const parts = value.map((part) => String(part));
    return parts.length > 0 ? parts.join(' ') : undefined;
  }
  return undefined;
}

function arrayOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** Text carried by strings, `{ text }` parts, or a list of either. */
export function textOfContent(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value
      .map((part) => {
        if (typeof part === 'string') return part;
        const record = asObject(part);
        return record ? (asString(record.text) ?? asString(record.content) ?? '') : '';
      })
      .filter(Boolean)
      .join('\n');
  }
  const record = asObject(value);
  if (!record) return '';
  return asString(record.text) ?? asString(record.content) ?? asString(record.message) ?? '';
}

function reasoningText(item: Dict): string {
  const parts = [...arrayOf(item.summary), ...arrayOf(item.content)].map((part) => textOfContent(part));
  return parts.filter(Boolean).join('\n');
}

function toolName(item: Dict): string {
  const type = asString(item.type) ?? '';
  switch (type) {
    case 'commandExecution':
      return 'Bash';
    case 'fileChange':
      return 'Edit';
    case 'webSearch':
      return 'WebSearch';
    case 'collabAgentToolCall':
      return 'Task';
    case 'imageView':
      return 'Read';
    case 'sleep':
      return 'Sleep';
    case 'mcpToolCall': {
      const server = asString(item.server);
      const tool = asString(item.tool);
      if (server && tool) return `mcp__${server}__${tool}`;
      return tool ?? server ?? 'mcp';
    }
    case 'subAgentActivity':
      return asString(item.tool) ?? asString(item.name) ?? 'Agent';
    case 'dynamicToolCall':
      return asString(item.tool) ?? asString(item.name) ?? 'tool';
    default:
      return asString(item.name) ?? asString(item.tool) ?? 'tool';
  }
}

function toolInput(item: Dict): unknown {
  const type = asString(item.type) ?? '';
  switch (type) {
    case 'commandExecution': {
      const command = commandTextOf(item.command);
      const cwd = asString(item.cwd);
      if (!command && !cwd) return {};
      return { ...(command ? { command } : {}), ...(cwd ? { cwd } : {}) };
    }
    case 'fileChange':
      return { changes: arrayOf(item.changes) };
    case 'mcpToolCall':
    case 'dynamicToolCall':
      return asObject(item.arguments) ?? {};
    case 'webSearch':
      return { query: asString(item.query) ?? '' };
    case 'imageView': {
      const path = asString(item.path);
      return path ? { path } : {};
    }
    case 'sleep':
      return { durationMs: asNumber(item.durationMs) ?? 0 };
    case 'collabAgentToolCall':
    case 'subAgentActivity': {
      const description = asString(item.description) ?? asString(item.activity) ?? asString(item.message);
      return asObject(item.arguments) ?? asObject(item.input) ?? (description ? { description } : {});
    }
    default:
      return asObject(item.arguments) ?? asObject(item.input) ?? {};
  }
}

/** How one runtime item should appear while it is live. */
export function planItem(item: Dict): ItemPlan {
  const type = asString(item.type) ?? '';
  switch (type) {
    case 'userMessage':
    case 'contextCompaction':
      return { kind: 'ignore' };
    case 'agentMessage':
    case 'plan':
      return { kind: 'text', text: asString(item.text) ?? '' };
    case 'reasoning':
      return { kind: 'thinking', text: reasoningText(item) };
    case 'commandExecution':
    case 'fileChange':
    case 'mcpToolCall':
    case 'webSearch':
    case 'collabAgentToolCall':
    case 'subAgentActivity':
    case 'dynamicToolCall':
    case 'imageView':
    case 'sleep':
      return { kind: 'tool', name: toolName(item), input: toolInput(item) };
    case 'functionCallOutput':
      return { kind: 'text', text: textOfContent(item.output) || textOfContent(item.text) };
    case 'enteredReviewMode':
    case 'exitedReviewMode':
    case 'hookPrompt': {
      const text = textOfContent(item.review) || textOfContent(item) || textOfContent(item.prompt);
      return { kind: 'notice', level: 'info', text };
    }
    case 'error':
      return { kind: 'notice', level: 'error', text: textOfContent(item.message ?? item.text) };
    default:
      return { kind: 'ignore' };
  }
}

/** The full text a completed text/thinking item carries, if any. */
export function completedTextOf(item: Dict): string | null {
  const type = asString(item.type) ?? '';
  if (type === 'agentMessage' || type === 'plan') return asString(item.text) ?? textOfContent(item.text);
  if (type === 'reasoning') return reasoningText(item);
  return null;
}

/** Whether a runtime status means the tool failed (as opposed to still running). */
function isFailureStatus(status: string | undefined): boolean {
  return status === 'failed' || status === 'declined' || status === 'cancelled' || status === 'canceled';
}

function changeSummary(changes: unknown[]): string {
  const lines: string[] = [];
  for (const raw of changes) {
    const change = asObject(raw);
    if (!change) continue;
    const path = asString(change.path) ?? asString(change.file_path) ?? '';
    const rawKind = change.kind;
    const kindRecord = asObject(rawKind);
    const action = typeof rawKind === 'string' ? rawKind : (asString(kindRecord?.type) ?? 'update');
    if (path) lines.push(`${action} ${path}`);
  }
  return lines.join('\n');
}

/**
 * What a completed tool item reports. `output` is the text the runner
 * buffered from output deltas; some items only carry the final aggregate.
 */
export function toolResultOf(item: Dict, output = ''): { result: string; isError: boolean } | null {
  const type = asString(item.type) ?? '';
  const status = asString(item.status);
  switch (type) {
    case 'commandExecution': {
      const aggregated = asString(item.aggregatedOutput) ?? asString(item.output);
      const result = aggregated ?? output;
      const exitCode = asNumber(item.exitCode);
      return {
        result,
        isError: isFailureStatus(status) || item.error !== undefined || (exitCode !== undefined && exitCode !== 0),
      };
    }
    case 'fileChange': {
      const summary = changeSummary(arrayOf(item.changes));
      const result = [summary, output].filter(Boolean).join('\n');
      return { result, isError: isFailureStatus(status) || item.error !== undefined };
    }
    case 'mcpToolCall': {
      const error = asObject(item.error);
      const resultRecord = asObject(item.result);
      const result =
        textOfContent(item.result) ||
        (resultRecord ? textOfContent(resultRecord.content) : '') ||
        (error ? textOfContent(error.message) : '');
      return { result, isError: Boolean(error) || isFailureStatus(status) };
    }
    case 'webSearch': {
      const results = arrayOf(item.results)
        .map((raw) => {
          const hit = asObject(raw);
          if (!hit) return typeof raw === 'string' ? raw : '';
          const title = asString(hit.title) ?? '';
          const url = asString(hit.url) ?? '';
          return [title, url].filter(Boolean).join(' — ');
        })
        .filter(Boolean);
      return { result: results.join('\n') || (asString(item.query) ?? ''), isError: false };
    }
    case 'collabAgentToolCall':
    case 'subAgentActivity':
    case 'dynamicToolCall':
    case 'imageView':
    case 'sleep': {
      const error = asObject(item.error);
      const result =
        textOfContent(item.result) ||
        (error ? textOfContent(error.message) : '') ||
        textOfContent(item.output) ||
        textOfContent(item.message) ||
        output;
      return { result, isError: Boolean(error) || isFailureStatus(status) };
    }
    default:
      return null;
  }
}

/** A streaming text/thinking delta, if the method carries one. */
export function deltaOf(
  method: string,
  params: unknown,
): { itemId: string; channel: 'text' | 'thinking'; text: string } | null {
  const frame = asObject(params);
  if (!frame) return null;
  const itemId = asString(frame.itemId) ?? asString(asObject(frame.item)?.id);
  const text = asString(frame.delta);
  if (!itemId || text === undefined) return null;
  switch (method) {
    case 'item/agentMessage/delta':
    case 'item/plan/delta':
      return { itemId, channel: 'text', text };
    case 'item/reasoning/summaryTextDelta':
    case 'item/reasoning/textDelta':
      return { itemId, channel: 'thinking', text };
    default:
      return null;
  }
}

/** Output that belongs to a tool item and must be buffered until it completes. */
export function outputDeltaOf(method: string, params: unknown): { itemId: string; text: string } | null {
  const frame = asObject(params);
  if (!frame) return null;
  const itemId = asString(frame.itemId) ?? asString(asObject(frame.item)?.id);
  const text = asString(frame.delta) ?? asString(frame.message);
  if (!itemId || text === undefined) return null;
  switch (method) {
    case 'item/commandExecution/outputDelta':
    case 'item/fileChange/outputDelta':
    case 'item/mcpToolCall/progress':
      return { itemId, text };
    default:
      return null;
  }
}

export function turnIdOf(params: unknown): string | null {
  const frame = asObject(params);
  if (!frame) return null;
  return asString(frame.turnId) ?? asString(asObject(frame.turn)?.id) ?? asString(asObject(frame.turn)?.turnId) ?? null;
}

/** The latest context usage a usage notification reports, already normalized. */
export function contextUsageOf(params: unknown, fallbackWindow?: number | null): ContextUsage | null {
  const root = asObject(params);
  if (!root) return null;
  const usage = asObject(root.tokenUsage) ?? asObject(root.usage) ?? root;
  const last = asObject(usage.last) ?? asObject(usage.total) ?? usage;
  const total = asNumber(last.totalTokens);
  const input = asNumber(last.inputTokens);
  const output = asNumber(last.outputTokens);
  const usedTokens = total ?? (input !== undefined || output !== undefined ? (input ?? 0) + (output ?? 0) : undefined);
  const maxTokens =
    asNumber(usage.modelContextWindow) ??
    asNumber(root.modelContextWindow) ??
    asNumber(root.model_context_window) ??
    fallbackWindow ??
    undefined;
  if (usedTokens === undefined || !maxTokens || maxTokens <= 0) return null;
  const percentage = Math.max(0, Math.min(100, (usedTokens / maxTokens) * 100));
  return {
    usedTokens,
    maxTokens,
    percentage,
    source: 'sdk',
    ...(asString(root.model) ? { model: asString(root.model) } : {}),
    contextAt: new Date().toISOString(),
  };
}

/** A turn's own usage, once the turn completed. */
export function usageOfTurn(turn: unknown, fallbackWindow?: number | null): ContextUsage | null {
  const record = asObject(turn);
  if (!record) return null;
  const usage = record.usage;
  if (!usage) return null;
  return contextUsageOf({ tokenUsage: usage, model: record.model }, fallbackWindow);
}

/**
 * Pass Hermit's level through in the runtime's vocabulary. `model/list`
 * reports the levels each model accepts (including `max`, `ultra` and
 * `none`), so Hermit must not collapse one into another.
 */
export function effortForRuntime(effort: EffortLevel | null | undefined): string | undefined {
  if (!isEffortLevel(effort)) return undefined;
  return effort;
}

/** A live block for a plan that is not a notice. */
export function blockFor(plan: Exclude<ItemPlan, { kind: 'ignore' } | { kind: 'notice' }>, toolId: string): Block {
  switch (plan.kind) {
    case 'text':
      return { kind: 'text', text: plan.text };
    case 'thinking':
      return { kind: 'thinking', text: plan.text, done: false, startedAt: new Date().toISOString() };
    case 'tool':
      return { kind: 'tool', id: toolId, name: plan.name, input: plan.input, running: true };
  }
}
