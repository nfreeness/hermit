/**
 * Recognize links in prose that name a Hermit conversation.
 *
 * Two spellings are addressable here: our canonical `hermit-session:…` URI
 * (also tolerating a plain UUID payload, which a model or reader naturally
 * writes) and a `/session/<uuid>` path — relative, or absolute on a loopback
 * host, which is how a local client writes its own session URL. Everything
 * else stays a plain link; a fragment-only anchor names state inside a
 * different app, so it is reported as an anchor and surfaced as text rather
 * than opened externally.
 */

import { SESSION_REFERENCE_SCHEME, decodeSessionReferenceUri } from '@hermit/protocol/session-reference';
import type { MdNode } from './file-links';

/** Session ids are UUIDs; anything else is not a Hermit conversation. */
const UUID_PATTERN = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const SESSION_PATH = new RegExp(`^/session/(${UUID_PATTERN})/?$`, 'iu');
const RAW_SESSION_ID = new RegExp(`^${UUID_PATTERN}$`, 'iu');

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** What a link in prose points at, as far as the transcript is concerned. */
type SessionHref = { kind: 'mention'; sessionId: string } | { kind: 'route'; sessionId: string } | { kind: 'anchor' };

/**
 * Classify a markdown link destination.
 * @param href - destination as react-markdown hands it over.
 * @returns the target, or null when the link is not a conversation address.
 */
export function sessionHrefTarget(href: string | null | undefined): SessionHref | null {
  if (!href) return null;
  if (href.startsWith('#')) return { kind: 'anchor' };
  if (href.startsWith(SESSION_REFERENCE_SCHEME)) {
    const payload = href.slice(SESSION_REFERENCE_SCHEME.length);
    const sessionId = decodeSessionReferenceUri(href);
    if (sessionId !== null) return { kind: 'mention', sessionId };
    return RAW_SESSION_ID.test(payload) ? { kind: 'mention', sessionId: payload } : null;
  }
  const base = 'http://hermit.invalid';
  let url: URL;
  try {
    url = new URL(href, base);
  } catch {
    return null;
  }
  // `new URL` resolves protocol-relative destinations against the base host,
  // so the explicit check keeps `//host/...` from passing as a relative path.
  const absolute = href.startsWith('//') || url.origin !== base;
  if (absolute) {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (!LOOPBACK_HOSTS.has(url.hostname)) return null;
  }
  const match = SESSION_PATH.exec(url.pathname);
  const sessionId = match?.[1];
  return sessionId ? { kind: 'route', sessionId } : null;
}

/**
 * Drop the `@` markdown leaves outside a canonical mention.
 *
 * `@[label](hermit-session:…)` parses as a literal `@` text node followed by a
 * link, while the chip draws its own `@`; without this the reply would read
 * `@@label`. Only an immediately adjacent pair is touched, so ordinary text
 * and code blocks keep their characters.
 */
export function remarkSessionReferenceMentions() {
  return (tree: unknown) => {
    stripMentionMarker(tree as MdNode);
  };
}

function stripMentionMarker(node: MdNode): void {
  if (!node.children) return;
  for (let index = 0; index < node.children.length - 1; index += 1) {
    const text = node.children[index];
    const link = node.children[index + 1];
    if (
      text?.type === 'text' &&
      text.value?.endsWith('@') === true &&
      link?.type === 'link' &&
      sessionHrefTarget(link.url)?.kind === 'mention'
    ) {
      text.value = text.value.slice(0, -1);
    }
  }
  for (const child of node.children) {
    if (child.type !== 'code') stripMentionMarker(child);
  }
}
