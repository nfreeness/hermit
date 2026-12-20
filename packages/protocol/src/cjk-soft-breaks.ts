/**
 * Chinese prose wrapped across source lines.
 *
 * CommonMark turns a single newline inside a paragraph into a space. Chinese
 * text is often hard-wrapped at a column, so that space lands between two
 * characters that should touch (`和\n子代理`). Drop the newline when both sides
 * are Chinese characters or full-width punctuation; every other soft break
 * keeps the space CommonMark gives it. The newline is part of one text node
 * for plain prose, but sits at a node edge when the wrap lands beside inline
 * formatting (`**重点**\n说明`), so the inline flow is inspected as a whole.
 */

interface MdNode {
  type: string;
  value?: string;
  children?: MdNode[];
}

// Han ideographs, CJK symbols and full-width forms, em dash, curly quotes and ellipsis.
const CJK_EDGE = String.raw`\p{Script=Han}、-〿！-｠—‘-‟…`;
const CJK_EDGE_CHAR = new RegExp(`^[${CJK_EDGE}]$`, 'u');
const SOFT_BREAK = /\r?\n/g;

interface Leaf {
  node: MdNode;
  value: string;
  editable: boolean;
}

function isCjkEdge(char: string | null): boolean {
  return char !== null && CJK_EDGE_CHAR.test(char);
}

/** Remove the soft breaks in one text value given its neighboring characters. */
function joinValue(value: string, before: string | null, after: string | null): string {
  if (!value.includes('\n')) return value;
  let out = '';
  let last = 0;
  SOFT_BREAK.lastIndex = 0;
  for (let match = SOFT_BREAK.exec(value); match; match = SOFT_BREAK.exec(value)) {
    const index = match.index;
    const end = index + match[0].length;
    const left = index > 0 ? value.charAt(index - 1) : before;
    const right = end < value.length ? value.charAt(end) : after;
    if (isCjkEdge(left) && isCjkEdge(right)) {
      out += value.slice(last, index);
      last = end;
    }
  }
  return last === 0 ? value : out + value.slice(last);
}

/** Remove soft breaks that sit between two CJK characters or full-width punctuation. */
export function joinCjkSoftBreaks(value: string): string {
  return joinValue(value, null, null);
}

function collectLeaves(node: MdNode, leaves: Leaf[]): void {
  switch (node.type) {
    case 'text':
      leaves.push({ node, value: node.value ?? '', editable: true });
      return;
    case 'inlineCode':
      leaves.push({ node, value: node.value ?? '', editable: false });
      return;
    case 'break':
    case 'image':
    case 'imageReference':
    case 'footnoteReference':
    case 'html':
      // A break or non-text element separates the characters on either side.
      leaves.push({ node, value: '', editable: false });
      return;
    default:
      if (node.children) {
        for (const child of node.children) collectLeaves(child, leaves);
      } else if (node.value !== undefined) {
        leaves.push({ node, value: node.value, editable: false });
      }
  }
}

function processInline(children: MdNode[]): void {
  const leaves: Leaf[] = [];
  for (const child of children) collectLeaves(child, leaves);
  for (let index = 0; index < leaves.length; index += 1) {
    const leaf = leaves[index];
    if (!leaf?.editable || leaf.node.value === undefined) continue;
    const previous = leaves[index - 1];
    const next = leaves[index + 1];
    const before = previous?.value ? previous.value.charAt(previous.value.length - 1) : null;
    const after = next?.value ? next.value.charAt(0) : null;
    leaf.node.value = joinValue(leaf.node.value, before, after);
  }
}

const BLOCK_CONTAINERS = new Set(['root', 'blockquote', 'list', 'listItem', 'table', 'tableRow', 'footnoteDefinition']);

function visit(node: MdNode): void {
  if (BLOCK_CONTAINERS.has(node.type)) {
    if (node.children) {
      for (const child of node.children) visit(child);
    }
    return;
  }
  if (node.children) processInline(node.children);
}

/** Remark plugin: keep hard-wrapped Chinese prose rendered without inserted spaces. */
export function remarkCjkSoftBreaks() {
  return (tree: unknown): void => {
    visit(tree as MdNode);
  };
}
