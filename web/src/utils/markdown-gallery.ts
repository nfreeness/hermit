import { classifyMarkdownImage } from './markdown-images';

/**
 * Minimal hast shapes for the grouping pass. The renderer hands this plugin a
 * unified tree; keeping our own structural types avoids a direct dependency on
 * hast's type package.
 */
interface HastText {
  type: 'text';
  value: string;
}

interface HastElement {
  type: 'element';
  tagName: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

interface HastOther {
  type: string;
  [key: string]: unknown;
}

type HastNode = HastText | HastElement | HastOther;

interface HastParent {
  children?: HastNode[];
}

const GALLERY_CLASS = 'md-image-gallery';

/** Elements whose children can contain paragraph blocks. */
const BLOCK_CONTAINERS = new Set([
  'blockquote',
  'li',
  'ul',
  'ol',
  'div',
  'section',
  'article',
  'aside',
  'details',
  'summary',
  'figure',
  'figcaption',
  'header',
  'footer',
  'main',
  'nav',
  'dl',
  'dt',
  'dd',
]);

function isElement(node: HastNode): node is HastElement {
  return node.type === 'element' && typeof (node as HastElement).tagName === 'string';
}

function isWhitespaceText(node: HastNode): node is HastText {
  return node.type === 'text' && /^\s*$/.test((node as HastText).value);
}

function imageSource(node: HastElement): string | undefined {
  const src = node.properties?.src;
  return typeof src === 'string' ? src : undefined;
}

/**
 * Images of a paragraph that contains nothing but renderable images (blank
 * text and `<br>` ignored). Anything else — links, mixed prose, a destination
 * the renderer drops — leaves the paragraph untouched.
 */
function paragraphImages(paragraph: HastElement): HastElement[] | null {
  if (paragraph.tagName !== 'p') return null;
  const children = paragraph.children ?? [];
  const images: HastElement[] = [];
  for (const child of children) {
    if (isWhitespaceText(child)) continue;
    if (isElement(child) && child.tagName === 'br') continue;
    if (!isElement(child) || child.tagName !== 'img') return null;
    if (classifyMarkdownImage(imageSource(child)).kind === 'none') return null;
    images.push(child);
  }
  return images.length > 0 ? images : null;
}

function groupChildren(children: HastNode[]): HastNode[] {
  const next: HastNode[] = [];
  let run: HastElement[] | null = null;

  const flush = () => {
    if (!run) return;
    next.push({
      type: 'element',
      tagName: 'div',
      properties: { className: [GALLERY_CLASS] },
      children: run,
    });
    run = null;
  };

  for (const child of children) {
    if (isWhitespaceText(child)) {
      // Newlines between blocks do not break a run of image paragraphs; keep
      // them only where they separate ordinary nodes.
      if (!run) next.push(child);
      continue;
    }
    if (isElement(child) && child.tagName === 'p') {
      const images = paragraphImages(child);
      if (images) {
        run ??= [];
        run.push(...images);
        continue;
      }
      flush();
      next.push(child);
      continue;
    }
    flush();
    if (isElement(child) && BLOCK_CONTAINERS.has(child.tagName) && Array.isArray(child.children)) {
      child.children = groupChildren(child.children);
    }
    next.push(child);
  }
  flush();
  return next;
}

/**
 * Wrap each run of adjacent image-only paragraphs in one `.md-image-gallery`
 * flex grid. Only the conversation surface enables this plugin; document
 * previews and the static export keep their plain paragraphs and images.
 */
export function groupMarkdownImages<T extends object>(tree: T): T {
  const parent = tree as HastParent;
  if (Array.isArray(parent.children)) parent.children = groupChildren(parent.children as HastNode[]);
  return tree;
}

/** rehype plugin wrapper: run `groupMarkdownImages` on the parsed tree. */
export function rehypeGroupMarkdownImages() {
  return (tree: object) => {
    groupMarkdownImages(tree);
  };
}
