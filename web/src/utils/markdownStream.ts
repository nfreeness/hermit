/**
 * Streaming Markdown pacing and chunking.
 *
 * A streamed answer arrives as one growing string. Re-parsing the whole string
 * on every delta costs O(n²) over the turn and blocks the main thread, which is
 * exactly when the user is trying to type. Two cheap measures keep that bounded:
 * render the growing text at a size-dependent interval, and parse only the
 * unfinished tail once a chunk is complete.
 */

/** A parsed chunk of a streamed document. Chunks concatenate back to the text. */
export interface MarkdownChunk {
  /** Absolute offset this chunk starts at; stable while the text only grows. */
  start: number;
  content: string;
}

/**
 * How long a streamed update may wait before it is shown. Short text parses
 * cheaply and benefits from immediacy; long text is where a full re-parse
 * hurts, so it waits longer. The tail is what re-parses, and chunking keeps it
 * below this size once the answer is long.
 */
export function streamingRenderInterval(length: number): number {
  if (length < 4_000) return 100;
  if (length < 16_000) return 200;
  if (length < 48_000) return 300;
  return 400;
}

/**
 * A chunk must be at least this large before the split is worth it: one parse
 * per paragraph would cost more than re-parsing a modest tail, and hundreds of
 * component instances are their own cost.
 */
const MIN_CHUNK_CHARS = 4_000;

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[\t ]*$/;

/**
 * These definitions apply to the document, not the block: a link reference
 * used in an early paragraph may be defined at the end. Splitting would make
 * each chunk a separate document and drop the reference, so such a text stays
 * one chunk.
 */
const REFERENCE_DEFINITION = /^ {0,3}\[(?:[^\]\\\r\n]|\\.)+\]:/;

/** Raw HTML blocks also run past blank lines, so they stay whole too. */
const HTML_BLOCK_START = /^ {0,3}<(?:!--|\?|!\[CDATA\[|![A-Za-z]|\/?[A-Za-z][A-Za-z0-9-]*(?:[\t />]|$))/;

/**
 * A list item, block quote or indented line continues a container. Splitting
 * before it would end the container early and change how the text renders, so
 * those never start a chunk. A zero-indent heading, fence, table or paragraph
 * is safe: it is a top-level block either way.
 */
function startsChunk(line: string): boolean {
  if (line.length === 0 || /^[ \t]/.test(line)) return false;
  if (/^(?:[-+*][\t ]|\d{1,9}[.)][\t ]|>)/.test(line)) return false;
  if (REFERENCE_DEFINITION.test(line) || HTML_BLOCK_START.test(line)) return false;
  return true;
}

/**
 * Split a Markdown document at top-level block boundaries so a transcript can
 * memoize the finished prefix. Only blank lines outside fenced code are
 * candidates, and only when the next line starts a self-contained block.
 * A document using reference definitions, raw HTML, or an indented fence (which
 * may belong to a list item) is returned whole.
 */
export function splitMarkdownChunks(text: string): MarkdownChunk[] {
  const splits: number[] = [];
  let fence: { marker: string; length: number } | null = null;
  let chunkStart = 0;
  let lineStart = 0;

  while (lineStart <= text.length) {
    const newline = text.indexOf('\n', lineStart);
    const lineEnd = newline === -1 ? text.length : newline;
    const line = text.slice(lineStart, lineEnd).replace(/\r$/, '');

    if (fence) {
      const close = FENCE_CLOSE.exec(line)?.[1];
      if (close && close[0] === fence.marker && close.length >= fence.length) fence = null;
    } else {
      const open = FENCE_OPEN.exec(line)?.[1];
      if (open) {
        // An indented fence can belong to a list item. Whether its closing line
        // is still inside that item depends on the content's indentation, which
        // a line scan cannot know; guessing wrong moves prose in or out of the
        // code block. Such a document stays whole.
        if (line.startsWith(' ')) return [{ start: 0, content: text }];
        fence = { marker: open[0] ?? '`', length: open.length };
      } else if (REFERENCE_DEFINITION.test(line) || HTML_BLOCK_START.test(line)) {
        return [{ start: 0, content: text }];
      } else if (line.trim() === '') {
        const nextStart = lineEnd + 1;
        if (nextStart - chunkStart >= MIN_CHUNK_CHARS && nextStart < text.length) {
          const nextEnd = text.indexOf('\n', nextStart);
          const next = text.slice(nextStart, nextEnd === -1 ? text.length : nextEnd).replace(/\r$/, '');
          if (startsChunk(next)) {
            splits.push(nextStart);
            chunkStart = nextStart;
          }
        }
      }
    }

    if (newline === -1) break;
    lineStart = newline + 1;
  }

  if (splits.length === 0) return [{ start: 0, content: text }];
  const chunks: MarkdownChunk[] = [];
  let start = 0;
  for (const split of splits) {
    chunks.push({ start, content: text.slice(start, split) });
    start = split;
  }
  chunks.push({ start, content: text.slice(start) });
  return chunks;
}
