import { TOOL_RESULT_OMISSION_MARKER, type Block, type ContextUsage, type SessionActivity } from '@hermit/protocol';

/**
 * Transcript projections that are pure text or JSON work: token counts, context
 * usage, questions and the activity a tool call contributes. They are kept out
 * of the parser state machine so they can be read and tested on their own.
 */

/**
 * Copy a short string out of its parent before storing it. V8 represents
 * `slice`/`trim` results as dependent strings that keep the whole source
 * alive; a 200-character preview must not pin a multi-megabyte message.
 */
export function detachText(value: string): string {
  return value.length === 0 ? value : Buffer.from(value, 'utf8').toString('utf8');
}

export function truncate(value: string, max: number): string {
  const cut = value.length > max ? `${value.slice(0, max)}…` : value;
  return detachText(cut);
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Cut a long tool result in the middle, keeping both ends: the head says what
 * the call did and the tail is usually where a failure explains itself. The
 * marker survives into the transcript so the web can show a localized notice
 * instead of a silent gap. Both cuts snap to a nearby line break, so the kept
 * ends do not start or stop mid-line.
 */
export function clipMiddle(value: string, max: number): string {
  if (value.length <= max) return value;
  const budget = Math.max(0, max - TOOL_RESULT_OMISSION_MARKER.length);
  let headLength = Math.floor(budget / 2);
  let tailLength = budget - headLength;
  // Never split a surrogate pair: half a character renders as U+FFFD.
  if (headLength > 0 && isHighSurrogate(value.charCodeAt(headLength - 1))) headLength -= 1;
  if (tailLength > 0 && isLowSurrogate(value.charCodeAt(value.length - tailLength))) tailLength -= 1;
  // Snap to a line break within 200 chars; the length stays under the cap.
  const headBreak = value.lastIndexOf('\n', headLength);
  if (headBreak >= 0 && headLength - headBreak <= 200) headLength = headBreak + 1;
  const tailStart = value.length - tailLength;
  const tailBreak = value.indexOf('\n', tailStart);
  if (tailBreak >= 0 && tailBreak - tailStart <= 200) tailLength = value.length - tailBreak - 1;
  const tail = tailLength > 0 ? value.slice(-tailLength) : '';
  return `${detachText(value.slice(0, headLength))}${TOOL_RESULT_OMISSION_MARKER}${detachText(tail)}`;
}

const ANSI_RE = /\u001b\[[0-9;]*m/g;

function stripAnsi(value: string): string {
  return value.replace(ANSI_RE, '');
}

function parseTokenCount(raw: string | undefined): number | null {
  if (!raw) return null;
  const value = raw.trim().toLowerCase().replace(/,/g, '');
  const match = /^([0-9]+(?:\.[0-9]+)?)([km])?$/.exec(value);
  if (!match) return null;
  const base = Number(match[1]);
  if (!Number.isFinite(base)) return null;
  if (match[2] === 'k') return Math.round(base * 1_000);
  if (match[2] === 'm') return Math.round(base * 1_000_000);
  return Math.round(base);
}

/**
 * Parse the text printed by Claude Code's `/context` command. It arrives as a
 * local command stdout row and includes ANSI colouring and a box glyph grid.
 */
export function parseContextCommand(text: string, timestamp: string | null): ContextUsage | null {
  const plain = stripAnsi(text);
  if (!/Context Usage/i.test(plain)) return null;
  const tokensMatch = /([\d.,]+[km]?)\s*\/\s*([\d.,]+[km]?)\s*tokens?/i.exec(plain);
  if (!tokensMatch) return null;
  const usedTokens = parseTokenCount(tokensMatch[1]);
  const maxTokens = parseTokenCount(tokensMatch[2]);
  if (usedTokens === null || !maxTokens) return null;

  const categories: { name: string; tokens: number; kind: string }[] = [];
  for (const line of plain.split('\n')) {
    const match = /^\s*.*?([A-Za-z][A-Za-z /_-]{2,40}):\s*([\d.,]+[km]?)\s*tokens?\b/i.exec(line);
    if (!match) continue;
    const tokens = parseTokenCount(match[2]);
    if (tokens === null) continue;
    const name = match[1].trim();
    if (!name || /^context usage$/i.test(name)) continue;
    categories.push({ name, tokens, kind: name.toLowerCase().replace(/\s+/g, '-') });
  }

  let model: string | undefined;
  const lines = plain.split('\n');
  for (const line of lines) {
    if (/tokens?|Context Usage|Estimated|Free space/i.test(line)) continue;
    const cleaned = line.replace(/[^A-Za-z0-9._:/-]+/g, ' ').trim();
    if (!cleaned || /^context usage$/i.test(cleaned)) continue;
    const candidate = cleaned.split(/\s+/).pop();
    if (candidate && /[A-Za-z]/.test(candidate) && candidate.length <= 80 && !/^[a-z]{1,3}$/i.test(candidate)) {
      model = candidate;
      break;
    }
  }

  return {
    usedTokens,
    maxTokens,
    percentage: Math.min(100, Math.round((usedTokens / maxTokens) * 1000) / 10),
    categories,
    source: 'context-command',
    estimated: false,
    ...(model ? { model } : {}),
    ...(timestamp ? { contextAt: timestamp } : {}),
  };
}

export interface UsageLike {
  input_tokens?: unknown;
  cache_read_input_tokens?: unknown;
  cache_creation_input_tokens?: unknown;
  output_tokens?: unknown;
}

function numberField(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Tool input kept for a list step. The row renders one line, so a full prompt
 * or file body would be useless there — and it would leak conversation content
 * into a list every client receives. Whitelisted, short fields only.
 */
const ACTIVITY_INPUT_KEYS = [
  'command',
  'description',
  'file_path',
  'notebook_path',
  'pattern',
  'path',
  'query',
  'url',
  'skill',
  'subagent_type',
] as const;

function projectToolInput(input: unknown): Record<string, string> {
  if (!input || typeof input !== 'object') return {};
  const source = input as Record<string, unknown>;
  const out: Record<string, string> = {};
  for (const key of ACTIVITY_INPUT_KEYS) {
    const value = source[key];
    if (typeof value === 'string' && value.trim()) {
      out[key] = truncate(value.trim(), 160);
    }
  }
  return out;
}

/** Tools whose row is the reader's move or a plan, not a running step. */
function isActivityTool(name: string): boolean {
  return name !== 'AskUserQuestion' && name !== 'TodoWrite';
}

/**
 * Assistant stop reasons that close a turn. `tool_use` is a continuation (the
 * next rows answer the call) and `pause_turn` asks the host to resume, so
 * neither ends anything.
 */
export const TERMINAL_STOP_REASONS = new Set(['end_turn', 'stop_sequence', 'max_tokens', 'refusal']);

export function activityForBlock(block: Block): SessionActivity | null {
  if (block.kind === 'tool') {
    if (!isActivityTool(block.name)) return null;
    return { kind: 'tool', name: block.name, input: projectToolInput(block.input) };
  }
  const text = block.text.trim();
  if (!text) return null;
  return {
    kind: block.kind === 'thinking' ? 'thinking' : 'reply',
    text: truncate(text, 240),
  };
}

/** Context usage inferred from the last assistant API response in the transcript. */
export function contextFromUsage(
  usage: UsageLike,
  model: string | null,
  timestamp: string | null,
  maxTokens: number | null = null,
): ContextUsage | null {
  const used =
    numberField(usage.input_tokens) +
    numberField(usage.cache_read_input_tokens) +
    numberField(usage.cache_creation_input_tokens) +
    numberField(usage.output_tokens);
  if (used <= 0) return null;
  // Prefer the window the CLI itself reported in this transcript (a
  // `/context` snapshot). 200k is only the fallback for a session that never
  // reported one; it is wrong for every model with a larger window.
  const window = maxTokens && maxTokens > 0 ? maxTokens : 200_000;
  return {
    usedTokens: used,
    maxTokens: window,
    percentage: Math.min(100, Math.round((used / window) * 1000) / 10),
    categories: [{ name: 'Messages', tokens: used, kind: 'messages' }],
    source: 'transcript',
    estimated: maxTokens === null,
    ...(model ? { model } : {}),
    ...(timestamp ? { contextAt: timestamp } : {}),
  };
}

/** Model names differ only by an effort/window suffix (`[1m]`) across sources. */
export function canonicalModel(model: string | null | undefined): string {
  return (model ?? '')
    .toLowerCase()
    .replace(/\[[^\]]*\]\s*$/, '')
    .trim();
}

/**
 * The last `/context` row is authoritative for the window, but its token count
 * is older than the newest API response. Reuse only its denominator, and only
 * when it described the same model.
 */
export function reportedWindow(snapshot: ContextUsage | null, model: string | null): number | null {
  if (!snapshot || snapshot.maxTokens <= 0) return null;
  const a = canonicalModel(snapshot.model);
  const b = canonicalModel(model);
  if (a && b && a !== b) return null;
  return snapshot.maxTokens;
}

/** A `/context` row carries the CLI's structured snapshot beside its text. */
export function contextFromRow(row: Record<string, unknown>, timestamp: string | null): ContextUsage | null {
  const raw = row.contextUsage;
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  const used = typeof value.total_tokens === 'number' ? value.total_tokens : 0;
  const max =
    typeof value.raw_max_tokens === 'number'
      ? value.raw_max_tokens
      : typeof value.max_tokens === 'number'
        ? value.max_tokens
        : 0;
  if (used <= 0 || max <= 0) return null;
  const categories = Array.isArray(value.categories)
    ? value.categories
        .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
        .map((item) => ({
          name: typeof item.name === 'string' ? item.name : '',
          tokens: typeof item.tokens === 'number' ? item.tokens : 0,
          kind: typeof item.kind === 'string' ? item.kind : 'used',
        }))
        .filter((item) => item.name)
    : [];
  const model = typeof value.model === 'string' ? value.model : undefined;
  return {
    usedTokens: used,
    maxTokens: max,
    percentage: Math.min(100, Math.round((used / max) * 1000) / 10),
    ...(categories.length > 0 ? { categories } : {}),
    source: 'context-command',
    estimated: false,
    ...(model ? { model } : {}),
    ...(timestamp ? { contextAt: timestamp } : {}),
  };
}

export function laterContext(a: ContextUsage | null, b: ContextUsage | null): ContextUsage | null {
  if (!a) return b;
  if (!b) return a;
  const at = a.contextAt ? Date.parse(a.contextAt) : 0;
  const bt = b.contextAt ? Date.parse(b.contextAt) : 0;
  return bt >= at ? b : a;
}

/** Text from a content block array (tool results, text blocks). */
export function contentToText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const b = block as Record<string, unknown>;
    if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
    else if (b.type === 'image') parts.push('[image]');
    else if (b.type === 'tool_result') parts.push(contentToText(b.content));
  }
  return parts.join('\n');
}

/**
 * A local command's output is wrapped in a stdout/stderr tag when the CLI
 * writes it to the transcript. Unwrap the envelope so the UI shows the text
 * the command printed (live events carry the same output).
 */
export function parseLocalCommandOutput(raw: string): { text: string; level: 'info' | 'error' } | null {
  const trimmed = raw.trim();
  for (const [tag, level] of [
    ['local-command-stdout', 'info'],
    ['local-command-stderr', 'error'],
  ] as const) {
    const open = `<${tag}>`;
    if (!trimmed.startsWith(open)) continue;
    let inner = trimmed.slice(open.length);
    const close = `</${tag}>`;
    if (inner.endsWith(close)) inner = inner.slice(0, -close.length);
    return { text: inner.trim(), level };
  }
  return null;
}

const PEER_ENVELOPE_START = /^<(cross-session-message|agent-message|teammate-message)(?=\s|>)/;
const PEER_PROSE_START = /^Another Claude session sent a message(?: while you were working)?:\s*/;

/**
 * Whether a prompt starts with a peer-message envelope, either raw or after
 * the CLI's prose prefix (and optionally a leading system-reminder wrapper).
 * The marker has to start the row; a user prompt that merely quotes one later
 * on stays a user prompt.
 */
export function looksLikePeerMessage(text: string): boolean {
  let rest = text.trimStart();
  if (!rest.startsWith('<') && !rest.startsWith('Another Claude session sent a message')) return false;
  if (rest.startsWith('<system-reminder>')) rest = rest.slice('<system-reminder>'.length).trimStart();
  if (rest.startsWith('Another Claude session sent a message')) {
    const prefix = PEER_PROSE_START.exec(rest);
    if (!prefix) return false;
    rest = rest.slice(prefix[0].length);
  }
  return PEER_ENVELOPE_START.test(rest);
}

export function looksLikeInjectedContext(text: string): boolean {
  const trimmed = text.trimStart();
  if (!trimmed) return true;
  if (trimmed.startsWith('<local-command-caveat>')) return true;
  if (trimmed.startsWith('<system-reminder>')) return true;
  if (trimmed.startsWith('<command-name>')) return false; // handled separately
  if (trimmed.startsWith('<command-message>')) return true;
  if (trimmed.startsWith('<local-command-stdout>')) return true;
  if (trimmed.startsWith('<local-command-stderr>')) return true;
  // A background task's wake-up row. It is addressed to the model, not typed
  // by the user, so it must not open a turn or render as a user bubble. The
  // marker has to start the row: a real prompt that merely pastes a transcript
  // containing one is still the reader's message.
  if (trimmed.startsWith('<task-notification>')) return true;
  // Peer messages have their own item kind; the generic injected-context path
  // must not drop them as a plain system reminder.
  if (looksLikePeerMessage(trimmed)) return true;
  return false;
}
