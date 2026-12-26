/**
 * Preparation of referenced-session context for one prompt.
 *
 * A user message may name other conversations with canonical
 * `@[label](hermit-session:…)` mentions. The prompt text is what the CLI
 * records, so the model receives those mentions as written; this module adds a
 * bounded, read-only snapshot of each named conversation as an independent
 * text block beside the user's message.
 */

import type { SessionDetail } from '@hermit/protocol';
import {
  MAX_SESSION_REFERENCES,
  parseSessionReferences,
  renderSessionReferenceContext,
  sessionReferencePlainText,
  type SessionReference,
} from '@hermit/protocol/session-reference';

export { MAX_SESSION_REFERENCES };

/** Per-source UTF-8 budget for the rendered JSON entry. */
export const MAX_SESSION_REFERENCE_BYTES = 65_536;

export interface SessionReferenceContextOptions {
  signal?: AbortSignal;
}

export interface SessionReferenceContextSummary {
  mentions: number;
  bytes: number;
  truncated: boolean;
  unavailable: number;
}

export interface SessionReferenceContextResult {
  text: string;
  summary: SessionReferenceContextSummary;
}

interface ReferencedMessage {
  role: 'user' | 'assistant';
  text: string;
}

interface ReferenceSnapshot {
  sessionId: string;
  label: string;
  unavailable?: 'missing' | 'self' | 'too-many';
  cwd?: string;
  capturedAt?: string;
  truncated?: boolean;
  omittedMessages?: number;
  omittedBytes?: number;
  conversation?: ReferencedMessage[];
}

function abortWith(signal: AbortSignal): never {
  throw signal.reason ?? new Error('reference context aborted');
}

function renderResult(references: SessionReference[], entries: ReferenceSnapshot[]): SessionReferenceContextResult {
  const payload = escapeTagSafe(JSON.stringify(entries, null, 1));
  const text = renderSessionReferenceContext(payload);
  return {
    text,
    summary: {
      mentions: references.length,
      bytes: byteLength(text),
      truncated: entries.some((entry) => entry.truncated === true),
      unavailable: entries.filter((entry) => entry.unavailable !== undefined).length,
    },
  };
}

/**
 * Build the additional context one prompt should receive.
 *
 * Reading is delegated so the agent layer stays independent of where a
 * harness keeps its transcripts. Missing or self references stay visible to
 * the model as unavailable entries instead of failing the turn.
 *
 * @param text - prompt text as submitted.
 * @param selfSessionId - session receiving the prompt; a self mention is not expanded.
 * @param read - exact session read; null means the session no longer exists.
 * @param options - cancellation signal for the read.
 * @returns prompt-ready context and summary, or null when the message references nothing.
 */
export function buildSessionReferenceContext(
  text: string,
  selfSessionId: string | null,
  read: (sessionId: string, signal?: AbortSignal) => SessionDetail | null,
  options?: SessionReferenceContextOptions,
): SessionReferenceContextResult | null {
  const references = parseSessionReferences(text);
  if (references.length === 0) return null;
  const signal = options?.signal;
  const entries = references.map((reference, index): ReferenceSnapshot => {
    if (signal?.aborted) abortWith(signal);
    if (index >= MAX_SESSION_REFERENCES) {
      return { sessionId: reference.sessionId, label: reference.label, unavailable: 'too-many' };
    }
    if (reference.sessionId === selfSessionId) {
      return { sessionId: reference.sessionId, label: reference.label, unavailable: 'self' };
    }
    let detail: SessionDetail | null = null;
    try {
      detail = read(reference.sessionId, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      // A transcript that cannot be parsed is unavailable, not a failed turn.
    }
    if (detail === null) return { sessionId: reference.sessionId, label: reference.label, unavailable: 'missing' };
    return snapshot(detail, reference);
  });
  return renderResult(references, entries);
}

/** Async variant for worker-backed exact reads (pool mode). */
export async function buildSessionReferenceContextAsync(
  text: string,
  selfSessionId: string | null,
  read: (sessionId: string, signal?: AbortSignal) => Promise<SessionDetail | null>,
  options?: SessionReferenceContextOptions,
): Promise<SessionReferenceContextResult | null> {
  const references = parseSessionReferences(text);
  if (references.length === 0) return null;
  const signal = options?.signal;
  const entries: ReferenceSnapshot[] = [];
  for (let index = 0; index < references.length; index += 1) {
    if (signal?.aborted) abortWith(signal);
    const reference = references[index]!;
    if (index >= MAX_SESSION_REFERENCES) {
      entries.push({ sessionId: reference.sessionId, label: reference.label, unavailable: 'too-many' });
      continue;
    }
    if (reference.sessionId === selfSessionId) {
      entries.push({ sessionId: reference.sessionId, label: reference.label, unavailable: 'self' });
      continue;
    }
    let detail: SessionDetail | null = null;
    try {
      detail = await read(reference.sessionId, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      // A transcript that cannot be parsed is unavailable, not a failed turn.
    }
    if (signal?.aborted) abortWith(signal);
    if (detail === null) {
      entries.push({ sessionId: reference.sessionId, label: reference.label, unavailable: 'missing' });
      continue;
    }
    entries.push(snapshot(detail, reference));
  }
  return renderResult(references, entries);
}

/** Project one session's visible conversation, excluding tools and reasoning. */
function projectConversation(detail: SessionDetail): ReferencedMessage[] {
  const messages: ReferencedMessage[] = [];
  for (const item of detail.items) {
    if (item.kind === 'user') {
      const text = sessionReferencePlainText(item.text).trim();
      if (text) messages.push({ role: 'user', text });
      continue;
    }
    if (item.kind !== 'assistant') continue;
    const text = item.blocks
      .flatMap((block) => (block.kind === 'text' && block.text ? [block.text] : []))
      .join('\n')
      .trim();
    if (text) messages.push({ role: 'assistant', text });
  }
  return messages;
}

function snapshot(detail: SessionDetail, reference: SessionReference): ReferenceSnapshot {
  const projected = projectConversation(detail);
  if (projected.length === 0) {
    return {
      sessionId: reference.sessionId,
      label: reference.label,
      cwd: detail.summary.projectPath,
      capturedAt: new Date().toISOString(),
      conversation: [],
    };
  }
  const retained = projected.map((message) => ({ ...message }));
  let omittedMessages = 0;
  let omittedBytes = 0;
  const size = (): number => byteLength(JSON.stringify(renderedSnapshot(detail, reference, retained)));
  // Keep the newest message: it is the one the user most likely asked about.
  while (size() > MAX_SESSION_REFERENCE_BYTES && retained.length > 1) {
    const removed = retained.shift();
    if (removed === undefined) break;
    omittedMessages += 1;
    omittedBytes += byteLength(removed.text);
  }
  while (size() > MAX_SESSION_REFERENCE_BYTES && retained.length > 0) {
    let longest = 0;
    for (let index = 1; index < retained.length; index += 1) {
      const current = retained[index];
      const best = retained[longest];
      if (current && best && byteLength(current.text) > byteLength(best.text)) longest = index;
    }
    const target = retained[longest];
    if (!target) break;
    const overflow = size() - MAX_SESSION_REFERENCE_BYTES;
    const shortened = truncateUtf8(target.text, Math.max(0, byteLength(target.text) - overflow));
    if (shortened.omitted === 0) break;
    retained[longest] = { role: target.role, text: shortened.text };
    omittedBytes += shortened.omitted;
  }
  return {
    sessionId: reference.sessionId,
    label: reference.label,
    cwd: detail.summary.projectPath,
    capturedAt: new Date().toISOString(),
    truncated: omittedMessages > 0 || omittedBytes > 0,
    omittedMessages,
    omittedBytes,
    conversation: retained,
  };
}

function renderedSnapshot(
  detail: SessionDetail,
  reference: SessionReference,
  conversation: ReferencedMessage[],
): ReferenceSnapshot {
  return {
    sessionId: reference.sessionId,
    label: reference.label,
    cwd: detail.summary.projectPath,
    capturedAt: new Date().toISOString(),
    truncated: true,
    // Worst-case widths keep the metadata from pushing a retained preview over
    // the cap only at the last byte.
    omittedMessages: 999_999,
    omittedBytes: 999_999_999,
    conversation,
  };
}

/** Keep a `</referenced-sessions>` sequence in captured text from closing our tag. */
function escapeTagSafe(json: string): string {
  return json.replace(/</gu, '\\u003c');
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

function truncateUtf8(text: string, maxBytes: number): { text: string; omitted: number } {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return { text, omitted: 0 };
  const half = Math.max(0, Math.floor(maxBytes / 2));
  const head = bytes.subarray(0, half).toString('utf8');
  const tail = bytes.subarray(bytes.length - half).toString('utf8');
  const omitted = bytes.length - half * 2;
  return { text: `${head}\n[… omitted ${omitted} UTF-8 bytes …]\n${tail}`, omitted };
}
