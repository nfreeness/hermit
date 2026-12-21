import { createContext, isValidElement, memo, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ComponentProps, ReactElement, ReactNode } from 'react';
import ReactMarkdown, { type Components, type Options, defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { SESSION_REFERENCE_SCHEME } from '@hermit/protocol/session-reference';
import { remarkCjkSoftBreaks } from '@hermit/protocol/cjk-soft-breaks';
import { copyTextToClipboard } from '../utils/clipboard';
import { parseFileLink, remarkLocalFileLinks } from '../utils/file-links';
import { localDestination } from '../utils/markdown-images';
import { rehypeGroupMarkdownImages } from '../utils/markdown-gallery';
import { sessionHrefTarget, remarkSessionReferenceMentions } from '../utils/session-links';
import { CheckIcon, CopyIcon } from './Icons';
import {
  MarkdownImage,
  MarkdownImageCwdContext,
  MarkdownImageOpenContext,
  MarkdownLinkContext,
  type ImageGalleryHandler,
} from './MarkdownImage';
import { SessionReferenceChip, type SessionOpenHandler } from './ui/SessionReference';
import { Tip } from './ui/Tooltip';
import { t } from '@lingui/core/macro';
import { useOptionalLocale } from '../i18n/LocaleProvider';
import { splitMarkdownChunks, streamingRenderInterval } from '../utils/markdownStream';
import { MARKDOWN_CHARS, MARKDOWN_ENTRIES, MARKDOWN_MAX_CHARS } from '../state/memoryBudget';
import { WeightedCache } from '../utils/weightedCache';

/**
 * Open a path Claude Code linked from prose (`config.ts:311`). The default is
 * the workbench preview, which keeps the conversation in place and can select
 * the linked line; `preferExternal` (a modifier-click) hands the file to the
 * host's default application instead.
 */
type FileLinkHandler = (path: string, line?: number, preferExternal?: boolean) => void;

/**
 * The context-menu counterpart of `FileLinkHandler`: a right-click opens a
 * small menu beside the pointer. Point is in viewport coordinates so the menu
 * can be portalled next to the cursor.
 */
type FileMenuHandler = (path: string, line: number | undefined, point: { x: number; y: number }) => void;

const FileLinkContext = createContext<FileLinkHandler | null>(null);

const FileMenuContext = createContext<FileMenuHandler | null>(null);

const SessionLinkContext = createContext<SessionOpenHandler | null>(null);

/**
 * Handlers for the links this app renders itself: a file path opens in the
 * editor or the host's default app, a conversation opens in the workbench.
 * One provider owns both so the transcript keeps a single wrapper; without it
 * (the static HTML export) those links render as plain text.
 */
export function ProseLinkProvider({
  onFile,
  onFileMenu,
  onSession,
  imageCwd,
  onOpenImages,
  children,
}: {
  onFile: FileLinkHandler;
  onFileMenu?: FileMenuHandler;
  onSession?: SessionOpenHandler;
  /** `undefined` means this surface does not offer local images; `null`/`''` is no project. */
  imageCwd?: string | null;
  onOpenImages?: ImageGalleryHandler;
  children: ReactNode;
}) {
  return (
    <FileLinkContext.Provider value={onFile}>
      <FileMenuContext.Provider value={onFileMenu ?? null}>
        <SessionLinkContext.Provider value={onSession ?? null}>
          <MarkdownImageCwdContext.Provider value={imageCwd === undefined ? undefined : imageCwd || null}>
            <MarkdownImageOpenContext.Provider value={onOpenImages}>{children}</MarkdownImageOpenContext.Provider>
          </MarkdownImageCwdContext.Provider>
        </SessionLinkContext.Provider>
      </FileMenuContext.Provider>
    </FileLinkContext.Provider>
  );
}

const SKIPPED_CELL_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);
const BLOCK_CELL_TAGS = new Set([
  'P',
  'DIV',
  'LI',
  'UL',
  'OL',
  'PRE',
  'BLOCKQUOTE',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'TABLE',
  'TR',
  'TD',
  'TH',
]);

/**
 * Visible text of a table cell, following `innerText`'s reading order and
 * whitespace collapsing. Image placeholders (and their retry buttons) are
 * skipped as a whole, hidden chrome is ignored, and generic buttons keep their
 * visible text so a session reference chip still copies its title.
 */
function visibleCellText(cell: HTMLElement): string {
  let out = '';
  const visit = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      out += node.nodeValue ?? '';
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const element = node as HTMLElement;
    if (element.hidden) return;
    if (element.getAttribute('aria-hidden') === 'true') return;
    if (element.classList.contains('md-image-state')) return;
    if (SKIPPED_CELL_TAGS.has(element.tagName)) return;
    if (element.tagName === 'BR') {
      out += '\n';
      return;
    }
    const block = BLOCK_CELL_TAGS.has(element.tagName);
    if (block) out += '\n';
    for (const child of element.childNodes) visit(child);
    if (block) out += '\n';
  };
  for (const child of cell.childNodes) visit(child);
  return out.replace(/\s+/g, ' ').trim();
}

/**
 * GFM table → TSV. Tab-separated rows are what spreadsheet apps expect from a
 * paste, and they keep the cell structure that plain text would lose. Cell
 * newlines collapse to spaces so one cell cannot break the row.
 */
function tableToTsv(table: HTMLTableElement): string {
  const rows = Array.from(table.querySelectorAll('tr'));
  if (rows.length === 0) return '';
  return rows
    .map((row) =>
      Array.from(row.querySelectorAll('th, td'))
        .map((cell) => visibleCellText(cell as HTMLElement))
        .join('\t'),
    )
    .join('\n');
}

/**
 * The copy affordance shared by code blocks and tables. It sits in the block's
 * top-right corner and only materialises on hover or keyboard focus, so the
 * reading surface stays clean. Touch screens have no hover, so it stays
 * visible there; the tooltip carries the action name.
 */
function BlockCopyButton({ getText, label }: { getText: () => string; label: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );

  const copy = () => {
    const text = getText();
    if (!text) return;
    void copyTextToClipboard(text).then((ok) => {
      if (!ok) return;
      setCopied(true);
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => {
        setCopied(false);
        timer.current = null;
      }, 1500);
    });
  };

  return (
    <Tip text={copied ? t`已复制` : label} side="top">
      <button
        type="button"
        className="btn-icon is-compact md-block-copy"
        aria-label={copied ? t`已复制` : label}
        onClick={copy}
      >
        {copied ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
      </button>
    </Tip>
  );
}

/**
 * A fenced code block keeps its own wrapper so the copy button can sit outside
 * the `<pre>` scroll container: inside it, the button would scroll with long
 * lines and get clipped by the overflow.
 */
function CopyablePre({ node: _node, children, ...props }: ComponentProps<'pre'> & { node?: unknown }) {
  const ref = useRef<HTMLPreElement>(null);
  return (
    <div className="md-block md-code-block">
      <pre ref={ref} {...props}>
        {children}
      </pre>
      <BlockCopyButton
        label={t`复制代码`}
        getText={() => {
          const node = ref.current;
          return node ? node.innerText || node.textContent || '' : '';
        }}
      />
    </div>
  );
}

/**
 * Tables get the same wrapper for the same reason: the toolbar must not scroll
 * with a wide table. The table stays full-width; long cells wrap because the
 * reading column already sets `overflow-wrap: anywhere`.
 */
function CopyableTable({ node: _node, children, ...props }: ComponentProps<'table'> & { node?: unknown }) {
  const ref = useRef<HTMLTableElement>(null);
  return (
    <div className="md-block md-table-block">
      <div className="md-table-scroll">
        <table ref={ref} {...props}>
          {children}
        </table>
      </div>
      <BlockCopyButton label={t`复制表格`} getText={() => (ref.current ? tableToTsv(ref.current) : '')} />
    </div>
  );
}

type RehypePlugins = NonNullable<Options['rehypePlugins']>;

/**
 * Syntax highlighting is ~54 KB gzipped and every message row would otherwise
 * wait for it before painting. Load it once on the first markdown render and
 * swap it in: code is readable immediately, highlighted a moment later. A
 * failed load leaves plain code, which is the same thing a missing language
 * does.
 */
let highlightPlugins: RehypePlugins | null = null;
let highlightLoading: Promise<void> | null = null;

function loadHighlightPlugins(): Promise<void> {
  if (!highlightLoading) {
    highlightLoading = import('rehype-highlight')
      .then((module) => {
        highlightPlugins = [[module.default, { detect: false, ignoreMissing: true }]];
      })
      .catch(() => {
        highlightPlugins = [];
      });
  }
  return highlightLoading;
}

function useHighlightPlugins(): RehypePlugins | undefined {
  const [plugins, setPlugins] = useState<RehypePlugins | undefined>(highlightPlugins ?? undefined);
  useEffect(() => {
    if (plugins) return;
    let cancelled = false;
    void loadHighlightPlugins().then(() => {
      if (!cancelled) setPlugins(highlightPlugins ?? undefined);
    });
    return () => {
      cancelled = true;
    };
  }, [plugins]);
  return plugins;
}

/**
 * Keep a local file destination intact. The default transform blanks any
 * destination whose scheme is not web-safe, which would erase `file://` and
 * Windows drive paths before the click handler could parse them. Markdown
 * percent-encodes backslashes (`C:%5CUsers%5Cme`), so a decoded second look
 * is what recognizes a Windows path; the decoded spelling is returned so the
 * click handler receives the path the server can resolve. Image sources follow
 * the same rule so the custom renderer can distinguish local paths.
 */
function urlTransform(url: string, key: string): string {
  if (key === 'src') return localDestination(url) ?? defaultUrlTransform(url);
  if (key !== 'href') return defaultUrlTransform(url);
  // Our own mention URI is a destination the transcript renders itself, not a
  // protocol the browser should ever see.
  if (url.startsWith(SESSION_REFERENCE_SCHEME)) return url;
  return localDestination(url) ?? defaultUrlTransform(url);
}

/** Link text, which names the conversation a mention points at. */
function nodeText(children: ReactNode): string {
  if (typeof children === 'string') return children;
  if (typeof children === 'number') return String(children);
  if (Array.isArray(children)) return children.map((child) => nodeText(child)).join('');
  if (isValidElement<{ children?: ReactNode }>(children)) return nodeText(children.props.children);
  return '';
}

type RemarkPlugins = NonNullable<Options['remarkPlugins']>;

/**
 * Show streamed text at a size-dependent pace. The whole text is what gets
 * parsed once the turn ends; while tokens arrive, a timer decides when the
 * latest snapshot is worth a parse. A rewrite (not an append) is shown at once:
 * the throttle is about growth, not about hiding corrections.
 */
function useStreamingText(text: string, streaming: boolean): string {
  const [shown, setShown] = useState(text);
  const latest = useRef(text);
  const timer = useRef<number | null>(null);

  const cancel = () => {
    if (timer.current === null) return;
    window.clearTimeout(timer.current);
    timer.current = null;
  };

  useEffect(() => {
    latest.current = text;
    if (!streaming || !text.startsWith(shown)) {
      cancel();
      if (shown !== text) setShown(text);
      return;
    }
    if (text === shown || timer.current !== null) return;
    timer.current = window.setTimeout(() => {
      timer.current = null;
      setShown(latest.current);
    }, streamingRenderInterval(text.length));
  }, [text, streaming, shown]);

  useEffect(() => cancel, []);

  return streaming ? shown : text;
}

/**
 * Parsed Markdown elements, bounded by source characters. Keying by the full
 * render context means an item version change (new text) misses once, while a
 * remount, a fold toggle, or a virtualized row returning to the viewport hits
 * without re-parsing. Handler identities and locale are part of the key so a
 * changed callback or language never reuses a tree that captured the old one.
 */
const parsedMarkdown = new WeightedCache<ReactElement>({
  entries: MARKDOWN_ENTRIES,
  weight: MARKDOWN_CHARS,
});
const contextIds = new WeakMap<object, number>();
let nextContextId = 1;
function contextId(value: object | undefined): number {
  if (!value) return 0;
  let id = contextIds.get(value);
  if (id === undefined) {
    id = nextContextId;
    nextContextId += 1;
    contextIds.set(value, id);
  }
  return id;
}

/**
 * One parsed chunk. A chunk that is no longer growing gets the same props on
 * every later delta, so memo keeps its parse out of the streaming work.
 */
const MarkdownBody = memo(function MarkdownBody({
  text,
  components,
  remarkPlugins,
  rehypePlugins,
  cacheContext,
}: {
  text: string;
  components: Components;
  remarkPlugins: RemarkPlugins;
  rehypePlugins: RehypePlugins | undefined;
  cacheContext: string;
}) {
  // The transcript re-renders on a language switch; the static HTML export
  // renders outside the provider and has no switch to follow.
  const locale = useOptionalLocale()?.locale ?? 'default';
  const key = `${locale}\u0000${cacheContext}\u0000${text}`;
  const cached = parsedMarkdown.get(key);
  if (cached) return cached;
  const element = (
    <ReactMarkdown
      remarkPlugins={remarkPlugins}
      rehypePlugins={rehypePlugins}
      urlTransform={urlTransform}
      components={components}
    >
      {text}
    </ReactMarkdown>
  );
  if (text.length <= MARKDOWN_MAX_CHARS) parsedMarkdown.set(key, element, text.length);
  return element;
});

/**
 * Parsing markdown is the expensive part of a transcript row, and the text is
 * the whole input: memo keeps an unchanged paragraph from being reparsed when
 * its turn re-renders (a sibling tool run finishing, a footer action).
 *
 * A streamed answer is split at top-level block boundaries: finished chunks are
 * memoized and only the growing tail is parsed again. `streaming` also paces
 * those parses so typing keeps the main thread.
 *
 * `copyBlocks` is opt-in: the transcript shows the hover copy buttons, while
 * static surfaces (the HTML export) and read-only previews keep the plain
 * rendering.
 */
export const Markdown = memo(function Markdown({
  text,
  copyBlocks = false,
  streaming = false,
}: {
  text: string;
  copyBlocks?: boolean;
  /** The text is still arriving: render it at stream pace. */
  streaming?: boolean;
}) {
  const highlightPlugins = useHighlightPlugins();
  const hasImageSurface = useContext(MarkdownImageCwdContext) !== undefined;
  const rehypePlugins = useMemo<RehypePlugins | undefined>(
    () => (hasImageSurface ? [rehypeGroupMarkdownImages, ...(highlightPlugins ?? [])] : highlightPlugins),
    [hasImageSurface, highlightPlugins],
  );
  const onFileLink = useContext(FileLinkContext);
  const onFileMenu = useContext(FileMenuContext);
  const onSessionLink = useContext(SessionLinkContext);
  const components = useMemo<Components>(() => {
    const next: Components = {
      a: ({ node: _node, href, onClick, children, ...props }) => {
        // Images inside a link render without their own button or lightbox:
        // the anchor owns the click, and <a> cannot contain a <button>.
        const linkedChildren = <MarkdownLinkContext.Provider value={true}>{children}</MarkdownLinkContext.Provider>;
        // A `/session/<id>` path also looks like an absolute file path, so the
        // conversation destinations are classified before file links.
        const session = sessionHrefTarget(href);
        if (session?.kind === 'anchor') {
          // A footnote back-link is inert chrome (the anchor is dropped above);
          // the marker keeps find's text walk from counting the arrow.
          if ((props as Record<string, unknown>)['data-footnote-backref'] !== undefined) {
            return <span className="footnote-backref">{children}</span>;
          }
          return <>{children}</>;
        }
        if (session?.kind === 'mention') {
          const label = nodeText(children).trim().replace(/^@/u, '') || session.sessionId;
          return (
            <SessionReferenceChip label={label} sessionId={session.sessionId} onOpen={onSessionLink ?? undefined} />
          );
        }
        if (session?.kind === 'route') {
          if (!onSessionLink) return <>{children}</>;
          const open = onSessionLink;
          return (
            <a
              {...props}
              href={href}
              onClick={(event) => {
                onClick?.(event);
                if (event.defaultPrevented) return;
                event.preventDefault();
                open(session.sessionId);
              }}
            >
              {linkedChildren}
            </a>
          );
        }
        const target = onFileLink ? parseFileLink(href) : null;
        if (target && onFileLink) {
          const open = onFileLink;
          const menu = onFileMenu;
          return (
            <a
              {...props}
              href={href}
              onClick={(event) => {
                onClick?.(event);
                if (event.defaultPrevented) return;
                event.preventDefault();
                open(target.path, target.line, event.metaKey || event.altKey || event.ctrlKey);
              }}
              // The menu carries actions a click cannot express (show in the file
              // manager, copy the resolved path); without a handler the link keeps
              // the browser's own menu, so text selection stays available.
              onContextMenu={
                menu
                  ? (event) => {
                      event.preventDefault();
                      menu(target.path, target.line, { x: event.clientX, y: event.clientY });
                    }
                  : undefined
              }
            >
              {linkedChildren}
            </a>
          );
        }
        return (
          <a {...props} href={href} target="_blank" rel="noreferrer noopener">
            {linkedChildren}
          </a>
        );
      },
      img: MarkdownImage,
    };
    if (copyBlocks) {
      next.pre = CopyablePre;
      next.table = CopyableTable;
    }
    return next;
  }, [copyBlocks, onFileLink, onFileMenu, onSessionLink]);
  const remarkPlugins = useMemo<RemarkPlugins>(
    () =>
      onFileLink
        ? [remarkGfm, remarkCjkSoftBreaks, remarkLocalFileLinks, remarkSessionReferenceMentions]
        : [remarkGfm, remarkCjkSoftBreaks, remarkSessionReferenceMentions],
    [onFileLink],
  );
  const shown = useStreamingText(text, streaming);
  const chunks = useMemo(() => splitMarkdownChunks(shown), [shown]);
  // Stable across remounts as long as the handlers and plugin set are the
  // same; object identities of the memoized components/plugins are per mount.
  const cacheContext = [
    copyBlocks ? 'copy' : 'plain',
    onFileLink ? contextId(onFileLink) : 0,
    onFileMenu ? contextId(onFileMenu) : 0,
    onSessionLink ? contextId(onSessionLink) : 0,
    highlightPlugins ? 'highlight' : 'nohighlight',
    hasImageSurface ? 'gallery' : 'nogallery',
  ].join(':');
  return (
    <div className="markdown">
      {chunks.map((chunk) => (
        <MarkdownBody
          key={chunk.start}
          text={chunk.content}
          components={components}
          remarkPlugins={remarkPlugins}
          rehypePlugins={rehypePlugins}
          cacheContext={cacheContext}
        />
      ))}
    </div>
  );
});
