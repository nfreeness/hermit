import type { ReactNode } from 'react';
import ReactMarkdown, { type Components, defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeHighlight from 'rehype-highlight';
import { SESSION_REFERENCE_SCHEME, decodeSessionReferenceUri } from '@hermit/protocol/session-reference';
import { remarkCjkSoftBreaks } from '@hermit/protocol/cjk-soft-breaks';
import { copy } from './generated/copy.js';
import { createTranslator } from './i18n.js';
import { MessageIcon } from './icons.js';
import type { AppLocale } from '@hermit/protocol';

const SESSION_PATH = /^\/session\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?$/iu;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

type SessionHref = { kind: 'mention'; sessionId: string } | { kind: 'route'; sessionId: string } | { kind: 'anchor' };

function sessionHrefTarget(href: string | null | undefined): SessionHref | null {
  if (!href) return null;
  if (href.startsWith('#')) return { kind: 'anchor' };
  if (href.startsWith(SESSION_REFERENCE_SCHEME)) {
    const sessionId = decodeSessionReferenceUri(href);
    return sessionId === null ? null : { kind: 'mention', sessionId };
  }
  const base = 'http://hermit.invalid';
  let url: URL;
  try {
    url = new URL(href, base);
  } catch {
    return null;
  }
  const absolute = href.startsWith('//') || url.origin !== base;
  if (absolute) {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (!LOOPBACK_HOSTS.has(url.hostname)) return null;
  }
  const match = SESSION_PATH.exec(url.pathname);
  const sessionId = match?.[1];
  return sessionId ? { kind: 'route', sessionId } : null;
}

interface MdNode {
  type: string;
  value?: string;
  url?: string;
  children?: MdNode[];
}

function remarkSessionReferenceMentions() {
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

function nodeText(children: ReactNode): string {
  if (typeof children === 'string') return children;
  if (typeof children === 'number') return String(children);
  if (Array.isArray(children)) return children.map((child) => nodeText(child)).join('');
  if (children && typeof children === 'object' && 'props' in children) {
    const props = (children as { props?: { children?: ReactNode } }).props;
    return nodeText(props?.children);
  }
  return '';
}

function SessionChip({ label, sessionId }: { label: string; sessionId: string }) {
  const title = label.replace(/^@\s*/u, '').trim() || label;
  return (
    <span className="ref message-session-ref" data-session-id={sessionId} title={title}>
      <MessageIcon className="ref-icon" />
      <span className="ref-label">{title}</span>
    </span>
  );
}

/**
 * A markdown destination that names a local file: `file://`, a relative or
 * absolute path, a Windows drive path, or one with a `:line` suffix. Mirrors
 * the app's link parser so the static export keeps the destination instead of
 * letting the default transform blank a non-web scheme.
 */
function isLocalFileDestination(href: string): boolean {
  let value = href.trim();
  if (!value) return false;
  if (value.includes('%')) {
    try {
      value = decodeURIComponent(value);
    } catch {
      // Keep the literal text when it is not valid percent-encoding.
    }
  }
  if (value.startsWith('file://')) {
    value = value.slice('file://'.length);
  } else if (/^[a-z][a-z0-9+.-]*:(?![0-9])/i.test(value) && !/^[a-z]:[\\/]/i.test(value)) {
    return false;
  } else if (value.startsWith('//') || value.startsWith('#')) {
    return false;
  }
  if (/^[^/\\:]+:\d+[/\\]/.test(value)) return false;
  const match = /^(.*?)(?::(\d+)(?:-(\d+))?)$/.exec(value);
  const path = (match ? match[1]! : value).trim();
  if (!path || path === '~') return false;
  if (!/[\\/]/.test(path) && !/\.[a-z0-9]+$/i.test(path)) return false;
  return true;
}

function urlTransform(url: string, key: string): string {
  if (key !== 'href') return defaultUrlTransform(url);
  // Our own mention URI is a destination the renderer consumes itself, not a
  // protocol the browser should ever see.
  if (url.startsWith(SESSION_REFERENCE_SCHEME)) return url;
  if (isLocalFileDestination(url)) return url;
  let decoded: string;
  try {
    decoded = decodeURIComponent(url);
  } catch {
    return defaultUrlTransform(url);
  }
  return isLocalFileDestination(decoded) ? decoded : defaultUrlTransform(url);
}

const components: Components = {
  a: ({ href, children }) => {
    const session = sessionHrefTarget(href);
    if (session?.kind === 'anchor') return <>{children}</>;
    if (session?.kind === 'mention') {
      const label = nodeText(children).trim().replace(/^@/u, '') || session.sessionId;
      return <SessionChip label={label} sessionId={session.sessionId} />;
    }
    if (session?.kind === 'route') return <>{children}</>;
    return (
      <a href={href} target="_blank" rel="noreferrer noopener">
        {children}
      </a>
    );
  },
};

/** Static transcript prose: same structure and highlight rules as the app, no contexts or effects. */
export function ExportMarkdown({ text, locale }: { text: string; locale: AppLocale }) {
  // Translator is created so missing-copy checks can cover markdown too; no
  // message ids are emitted by the renderer itself.
  void createTranslator(locale);
  void copy;
  return (
    <div className="markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkCjkSoftBreaks, remarkSessionReferenceMentions]}
        rehypePlugins={[[rehypeHighlight, { detect: false, ignoreMissing: true }]]}
        urlTransform={urlTransform}
        components={components}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}
