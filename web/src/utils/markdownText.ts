import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import { remarkCjkSoftBreaks } from '@hermit/protocol/cjk-soft-breaks';
import { sessionHrefTarget, remarkSessionReferenceMentions } from './session-links';
import { WeightedCache } from './weightedCache';

/**
 * Plain text blocks of rendered Markdown, for data-indexed find.
 *
 * The transcript renders Markdown with react-markdown + GFM; find must search
 * what that render puts on the page (inline emphasis joined into words, no
 * source syntax), including in rows that are virtualized away and therefore
 * have no DOM to read. Walking the same mdast tree gives the same text blocks
 * as the rendered block elements (`p`, `li`, `pre`, `td`, `th`, headings).
 */

interface MdNode {
  type: string;
  value?: string;
  url?: string;
  children?: MdNode[];
}

// The same CJK soft-break and session-mention passes the Markdown renderer
// runs: wrapped Chinese prose joins without the space CommonMark would add,
// and the `@` marker before a canonical mention is dropped because the mention
// itself renders as a button chip that the DOM collector skips as chrome.
const processor = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkCjkSoftBreaks)
  .use(remarkSessionReferenceMentions);

const cache = new WeightedCache<string[]>({ entries: 512, weight: 2_000_000 });

function inlineText(node: MdNode): string {
  switch (node.type) {
    case 'text':
    case 'inlineCode':
    case 'html':
      return node.value ?? '';
    case 'image':
      // An `<img>` contributes no text node to the page.
      return '';
    case 'break':
      return '';
    case 'link':
      // A session mention renders as an interactive chip (a button), which the
      // DOM collector skips along with other controls.
      if (node.url && sessionHrefTarget(node.url)?.kind === 'mention') return '';
      return node.children ? node.children.map(inlineText).join('') : '';
    default:
      return node.children ? node.children.map(inlineText).join('') : '';
  }
}

function hasBlockChildren(node: MdNode): boolean {
  return (node.children ?? []).some((child) => child.type !== 'text' && child.type !== 'inlineCode');
}

function collectBlocks(node: MdNode, out: string[]): void {
  switch (node.type) {
    case 'root':
    case 'blockquote':
    case 'list':
      for (const child of node.children ?? []) collectBlocks(child, out);
      return;
    case 'paragraph':
    case 'heading':
    case 'tableCell':
    case 'tableRow':
    case 'table':
    case 'thead':
    case 'tbody': {
      if (node.type === 'table' || node.type === 'tableRow' || node.type === 'thead' || node.type === 'tbody') {
        for (const child of node.children ?? []) collectBlocks(child, out);
        return;
      }
      const text = inlineText(node);
      if (text) out.push(text);
      return;
    }
    case 'listItem': {
      // Loose list items wrap their prose in a paragraph (which becomes the
      // block element); tight items keep inline children under the `<li>`.
      if (
        (node.children ?? []).some(
          (child) =>
            child.type === 'paragraph' ||
            child.type === 'list' ||
            child.type === 'blockquote' ||
            child.type === 'code' ||
            child.type === 'heading',
        )
      ) {
        for (const child of node.children ?? []) collectBlocks(child, out);
      } else {
        const text = inlineText(node);
        if (text) out.push(text);
      }
      return;
    }
    case 'code': {
      const value = node.value ?? '';
      if (value) out.push(value);
      return;
    }
    case 'html': {
      const value = node.value ?? '';
      if (value) out.push(value);
      return;
    }
    default: {
      if (node.children && hasBlockChildren(node)) {
        for (const child of node.children) collectBlocks(child, out);
      }
      return;
    }
  }
}

export function markdownPlainBlocks(text: string): string[] {
  if (!text) return [];
  const cached = cache.get(text);
  if (cached) return cached;
  const parsed = processor.parse(text);
  const tree = processor.runSync(parsed) as unknown as MdNode;
  const out: string[] = [];
  collectBlocks(tree, out);
  if (text.length <= 512_000) cache.set(text, out, text.length);
  return out;
}
