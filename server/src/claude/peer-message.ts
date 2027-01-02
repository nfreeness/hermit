import { contentToText, detachText, looksLikePeerMessage } from './parser-context.js';

/**
 * Claude Code delivers messages from another agent session or subagent as a
 * peer envelope. Older transcripts only have the prompt text; current ones
 * stamp `origin: { kind: 'peer', ... }` on the attachment or meta user row and
 * carry the decoded body in `origin.body`. Both shapes are normalized here so
 * the parser can file them as one runtime-neutral item kind instead of a raw
 * XML user bubble.
 */

export type PeerMessageSource = 'session' | 'subagent';

export interface PeerMessageFields {
  text: string;
  /** Display name the sender reported; empty when the runtime had none. */
  fromName: string;
  source: PeerMessageSource;
  fromAddress?: string;
  fromMode?: string;
}

type PeerTag = 'cross-session-message' | 'agent-message' | 'teammate-message';

interface PeerEnvelope {
  tag: PeerTag;
  attrs: Record<string, string>;
  text: string;
}

interface PeerMessageInput {
  origin?: unknown;
  content?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function trimmed(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function isPeerOrigin(origin: unknown): origin is Record<string, unknown> {
  return isRecord(origin) && origin.kind === 'peer';
}

/**
 * Text of a user prompt for peer detection, without joining tool results:
 * tool_result rows are never peer messages and can be large.
 */
function promptText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const raw of content) {
    if (!isRecord(raw)) return '';
    if (raw.type === 'tool_result') return '';
    if (raw.type === 'text' && typeof raw.text === 'string') parts.push(raw.text);
    else if (raw.type !== 'image') return '';
  }
  return parts.join('\n');
}

function decodeAttribute(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

function parseAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const pattern = /([A-Za-z][\w:-]*)\s*=\s*"([^"]*)"/g;
  let match: RegExpExecArray | null = pattern.exec(raw);
  while (match) {
    attrs[match[1]!] = decodeAttribute(match[2]!);
    match = pattern.exec(raw);
  }
  return attrs;
}

function parseEnvelope(raw: string): PeerEnvelope | null {
  let rest = raw.trimStart();
  if (!looksLikePeerMessage(rest)) return null;
  if (rest.startsWith('<system-reminder>')) rest = rest.slice('<system-reminder>'.length).trimStart();
  if (rest.startsWith('Another Claude session sent a message')) {
    const prefix = /^Another Claude session sent a message(?: while you were working)?:\s*/.exec(rest);
    if (!prefix) return null;
    rest = rest.slice(prefix[0].length);
  }
  const open = /^<(cross-session-message|agent-message|teammate-message)/.exec(rest);
  if (!open) return null;
  const tag = open[1] as PeerTag;
  // Stay quote-aware so an attribute value can never truncate the tag early.
  let quote = false;
  let end = -1;
  for (let index = open[0].length; index < rest.length; index += 1) {
    const char = rest[index];
    if (char === '"') quote = !quote;
    else if (char === '>' && !quote) {
      end = index;
      break;
    }
  }
  if (end < 0) return null;
  const close = `</${tag}>`;
  const closeAt = rest.indexOf(close, end + 1);
  if (closeAt < 0) return null;
  const text = rest.slice(end + 1, closeAt).trim();
  if (!text) return null;
  return {
    tag,
    attrs: parseAttributes(rest.slice(open[0].length, end)),
    text: detachText(text),
  };
}

/** Claude Code frames a subagent report for the parent model, not for the reader. */
const HAND_BACK_FRAME = /^\[Subagent hand-back\] The text below is the final report of a subagent [^\n]*\n/;

function readerReport(text: string): string {
  const match = HAND_BACK_FRAME.exec(text);
  if (!match) return text;
  return text.slice(match[0].length).replace(/^ {2}/gm, '');
}

function peerBody(structured: Record<string, unknown> | null): string {
  if (!structured) return '';
  const report = trimmed(structured.handbackReportText);
  if (report) return report;
  return readerReport(trimmed(structured.body));
}

/** Normalize a structured peer origin or a legacy envelope into one item shape. */
export function readPeerMessage({ origin, content }: PeerMessageInput): PeerMessageFields | null {
  const structured = isPeerOrigin(origin) ? origin : null;
  const envelope = parseEnvelope(contentToText(content));
  const text = peerBody(structured) || readerReport(envelope?.text ?? '');
  if (!text) return null;
  const attrs = envelope?.attrs ?? {};
  const fromAddress = trimmed(structured?.from) || trimmed(attrs.from) || undefined;
  const fromName =
    trimmed(structured?.name) ||
    trimmed(attrs['from-name']) ||
    trimmed(attrs.name) ||
    trimmed(attrs.from) ||
    fromAddress ||
    '';
  const fromMode = trimmed(structured?.fromMode) || trimmed(attrs['from-mode']) || undefined;
  const senderTaskId = trimmed(structured?.senderTaskId);
  const source: PeerMessageSource =
    senderTaskId || envelope?.tag === 'agent-message' || envelope?.tag === 'teammate-message' ? 'subagent' : 'session';
  return {
    text: detachText(text),
    fromName,
    source,
    ...(fromAddress ? { fromAddress } : {}),
    ...(fromMode ? { fromMode } : {}),
  };
}

/**
 * A queued_command attachment carrying a peer message. Structured origins are
 * authoritative; otherwise only a prompt that starts with a peer envelope is
 * accepted, so a pasted transcript fragment stays a user prompt.
 */
export function readQueuedPeerMessage(attachment: Record<string, unknown>): PeerMessageFields | null {
  if (!isPeerOrigin(attachment.origin)) {
    if (!looksLikePeerMessage(promptText(attachment.prompt))) return null;
  }
  return readPeerMessage({ origin: attachment.origin, content: attachment.prompt });
}

/** An idle user row carrying a peer message (`isMeta`, origin kind `peer`). */
export function readPeerUserRow(row: Record<string, unknown>): PeerMessageFields | null {
  const structured = isPeerOrigin(row.origin) || row.turnOrigin === 'peer';
  const message = isRecord(row.message) ? row.message : null;
  if (!structured && !looksLikePeerMessage(promptText(message?.content))) return null;
  return readPeerMessage({ origin: row.origin, content: message?.content });
}

/** Fast predicate for prompt-row checks; avoids parsing the body. */
export function isPeerRow(row: Record<string, unknown>): boolean {
  if (isPeerOrigin(row.origin) || row.turnOrigin === 'peer') return true;
  const message = isRecord(row.message) ? row.message : null;
  return looksLikePeerMessage(promptText(message?.content));
}
