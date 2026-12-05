/**
 * Canonical `@[label](hermit-session:…)` mentions in prompt text.
 *
 * The same grammar runs in the browser (draft insertion, message rendering)
 * and on the server (preparing referenced-session context), so a message means
 * the same thing after a reload and after a round trip through the transcript.
 * The session id travels base64url-encoded so any id survives the text form.
 */

/** URI scheme reserved for Hermit session references. */
export const SESSION_REFERENCE_SCHEME = 'hermit-session:';

/** How many distinct conversations one message may reference. */
export const MAX_SESSION_REFERENCES = 3;

/**
 * First line of the bounded context Hermit attaches beside a prompt. Runtimes
 * with a hook inject it out of band; one without a hook sends it as a user
 * text block, and the read side uses this marker to keep it out of the bubble.
 */
export const SESSION_REFERENCE_CONTEXT_HEADER = '## Referenced sessions';

/** Whether a text block is Hermit's session-reference context, not the user's words. */
export function isSessionReferenceContext(text: string): boolean {
  return text.trimStart().startsWith(SESSION_REFERENCE_CONTEXT_HEADER);
}

/** One source session named by a mention. */
export interface SessionReference {
  sessionId: string;
  /** Display text captured when the mention was inserted. */
  label: string;
}

/** A message split into literal text and canonical session mentions. */
type SessionReferenceSegment =
  | { kind: 'text'; text: string }
  | { kind: 'reference'; raw: string; sessionId: string; label: string };

const MENTION_PATTERN = /@\[((?:\\.|[^\\\]])*)\]\((hermit-session:[A-Za-z0-9_-]+)\)/gu;

function encodeBase64Url(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
}

function decodeBase64Url(value: string): string | null {
  if (!/^[A-Za-z0-9_-]+$/u.test(value)) return null;
  const padded = value.replace(/-/gu, '+').replace(/_/gu, '/') + '='.repeat((4 - (value.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

function escapeLabel(label: string): string {
  return label.replace(/[\\\]]/gu, (match) => `\\${match}`);
}

function unescapeLabel(label: string): string {
  return label.replace(/\\(.)/gu, '$1');
}

/** Encode a session id as the URI payload used inside a mention. */
export function encodeSessionReferenceUri(sessionId: string): string {
  return `${SESSION_REFERENCE_SCHEME}${encodeBase64Url(sessionId)}`;
}

/**
 * Decode one canonical mention URI.
 * @param uri - complete `hermit-session:…` URI.
 * @returns the session id, or null when the payload is malformed or non-canonical.
 */
export function decodeSessionReferenceUri(uri: string): string | null {
  if (!uri.startsWith(SESSION_REFERENCE_SCHEME)) return null;
  const sessionId = decodeBase64Url(uri.slice(SESSION_REFERENCE_SCHEME.length));
  if (sessionId === null || sessionId === '') return null;
  return encodeSessionReferenceUri(sessionId) === uri ? sessionId : null;
}

/**
 * Render one session as prompt text.
 * @param reference - source session and the label to show.
 * @returns canonical `@[label](hermit-session:…)` mention.
 */
export function formatSessionReferenceMention(reference: SessionReference): string {
  const label = escapeLabel(reference.label.trim() || reference.sessionId);
  return `@[${label}](${encodeSessionReferenceUri(reference.sessionId)})`;
}

/**
 * Split text into literal runs and canonical session mentions.
 * @param text - any prompt or persisted message text.
 * @returns segments in source order; malformed tokens stay literal text.
 */
export function sessionReferenceSegments(text: string): SessionReferenceSegment[] {
  const segments: SessionReferenceSegment[] = [];
  let cursor = 0;
  MENTION_PATTERN.lastIndex = 0;
  for (let match = MENTION_PATTERN.exec(text); match !== null; match = MENTION_PATTERN.exec(text)) {
    const sessionId = decodeSessionReferenceUri(match[2] ?? '');
    if (sessionId === null) continue;
    if (match.index > cursor) segments.push({ kind: 'text', text: text.slice(cursor, match.index) });
    segments.push({
      kind: 'reference',
      raw: match[0],
      sessionId,
      label: unescapeLabel(match[1] ?? '') || sessionId,
    });
    cursor = match.index + match[0].length;
  }
  if (cursor < text.length) segments.push({ kind: 'text', text: text.slice(cursor) });
  return segments;
}

/**
 * Replace every canonical mention with its readable `@label` form.
 * @param text - text that may carry mentions.
 * @returns plain text with references rendered as labels.
 */
export function sessionReferencePlainText(text: string): string {
  return sessionReferenceSegments(text)
    .map((segment) => (segment.kind === 'text' ? segment.text : `@${segment.label}`))
    .join('');
}

/**
 * Extract the distinct sessions a message references, in first-appearance order.
 * @param text - text that may carry mentions.
 * @returns references without duplicates.
 */
export function parseSessionReferences(text: string): SessionReference[] {
  const seen = new Set<string>();
  const references: SessionReference[] = [];
  for (const segment of sessionReferenceSegments(text)) {
    if (segment.kind !== 'reference' || seen.has(segment.sessionId)) continue;
    seen.add(segment.sessionId);
    references.push({ sessionId: segment.sessionId, label: segment.label });
  }
  return references;
}
